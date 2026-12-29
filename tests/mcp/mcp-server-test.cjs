'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PassThrough}=require('node:stream');
const {setImmediate:nextTick}=require('node:timers/promises');
const {serveMcp}=require('../../dist/mcp/mcp-server.cjs');

const tools=[{name:'read_file',inputSchema:{type:'object',properties:{path:{type:'string'}}}}];
const request=(id,method,params)=>({jsonrpc:'2.0',id,method,params});
const init=(protocolVersion='2025-11-25')=>request(0,'initialize',{
  protocolVersion,capabilities:{},clientInfo:{name:'fixture',version:'1'}
});
const initialized=request(undefined,'notifications/initialized');
const read=(id,token)=>request(id,'tools/call',{
  name:'read_file',arguments:{path:'исходник.c'},_meta:{progressToken:token}
});
function session(t,call=()=>{throw Error('unexpected tool call')}){
  const input=new PassThrough(),output=new PassThrough(),messages=[];
  output.on('data',data=>{
    const text=data.toString('utf8');
    assert.equal(text.match(/\n/g)?.length,1);
    const msg=JSON.parse(text);
    assert.equal(msg.jsonrpc,'2.0');
    messages.push(msg);
  });
  const done=serveMcp({version:'1.3.0',tools,call,input,output});
  t.after(()=>{input.end();return done});
  function write(...batch){input.write(batch.map(m=>JSON.stringify(m)+'\n').join(''))}
  function start(){write(init(),initialized);messages.length=0}
  return {input,output,messages,write,start,done};
}

test('MCP negotiates each supported version, waits for initialized and lists only supplied tools',t=>{
  for(const version of ['2024-11-05','2025-03-26','2025-06-18','2025-11-25','2099-01-01']){
    const {write,messages}=session(t);
    write(request('a','tools/list'),request('b','initialize',{}),init(version),
      request(1,'tools/list'),initialized,request('c','tools/list'),init(),
      request(2,'resources/list'),request(undefined,'notifications/other'));
    assert.equal(messages.length,7);
    assert.equal(messages[0].error.code,-32002);
    assert.equal(messages[1].error.code,-32602);
    assert.deepEqual(messages[2].result,{
      protocolVersion:version==='2099-01-01'?'2025-11-25':version,
      capabilities:{tools:{listChanged:false}},serverInfo:{name:'buffer512',version:'1.3.0'}
    });
    assert.equal(messages[3].error.code,-32002);
    assert.deepEqual(messages[4],{jsonrpc:'2.0',id:'c',result:{tools}});
    assert.equal(messages[5].error.code,-32600);
    assert.equal(messages[6].error.code,-32601);
  }
});

test('MCP handles split UTF-8 frames, CRLF and tool errors as text without exposing a stack',async t=>{
  const seen=[];
  const {start,input,messages,write}=session(t,async(name,args)=>{
    seen.push([name,args]);
    if(seen.length>1)throw Error('Отклонено');
    return 'Первая\nВторая 👋';
  });
  start();
  for(const byte of Buffer.from(JSON.stringify(read('чтение'))+'\r\n'))input.write(Buffer.of(byte));
  await nextTick();
  assert.deepEqual(seen,[['read_file',{path:'исходник.c'}]]);
  assert.deepEqual(messages,[{jsonrpc:'2.0',id:'чтение',result:{
    content:[{type:'text',text:'Первая\nВторая 👋'}],isError:false}}]);
  write(request(2,'tools/call',{name:'read_file'}));
  await nextTick();
  assert.deepEqual(messages[1].result,{content:[{type:'text',text:'Отклонено'}],isError:true});
  assert.deepEqual(seen[1],['read_file',{}]);
});

test('MCP rejects unknown tools, invalid requests and notifications without invoking the transport',t=>{
  let calls=0;
  const {start,write,messages}=session(t,()=>{calls++});
  start();
  write(read(undefined),read(false),read(null),read(4,{}),read(5,1.5),
    request(6,'tools/call',{name:'read_file',arguments:[]}),
    request(7,'tools/call',{name:'read_file',_meta:null}),
    request(8,'tools/call',{name:'no-such-tool'}),
    request(9,'tools/call',{name:'read_file',task:{}}),
    request(10,'tools/list',{cursor:'invalid'}));
  assert.equal(calls,0);
  assert.deepEqual(messages.map(x=>x.error.code),[-32600,-32600,...Array(7).fill(-32602)]);
});

test('MCP rejects malformed and non-UTF8 frames and resumes across the former 64 KiB boundary',t=>{
  const {start,input,write,messages}=session(t);
  start();
  input.write('{\n');
  input.write(Buffer.of(34,255,34,10));
  input.write(Buffer.alloc(65536,32));
  write(request(3,'ping'),request(4,'ping'));
  assert.deepEqual(messages.map(m=>m.error?.code??m.id),[-32700,-32700,3,4]);
  assert.deepEqual(messages[3].result,{});
});

test('MCP reports progress only for the active token, permits ping, cancels and drops late data',async t=>{
  const pending=Promise.withResolvers();
  let signal,report,calls=0;
  const {start,write,messages}=session(t,(_name,_args,s,r)=>{
    calls++;signal=s;report=r;
    return calls===1?pending.promise:'OK';
  });
  start();
  write(read('1',0),read('2'),request('3','ping'),request(undefined,'notifications/cancelled',{requestId:1}));
  assert.equal(calls,1);
  assert.equal(signal.aborted,false);
  assert.equal(messages[0].method,'notifications/progress');
  assert.equal(messages[0].params.progressToken,0);
  assert.equal(messages[1].result.isError,true);
  assert.deepEqual(messages[2].result,{});
  write(request(undefined,'notifications/cancelled',{requestId:'1'}));
  assert.equal(signal.aborted,true);
  pending.resolve('must not appear');
  await nextTick();
  report('late');
  write(read(4));
  await nextTick();
  assert.equal(messages.length,4);
  assert.equal(messages[3].result.content[0].text,'OK');
});

test('MCP aborts an in-flight call on EOF and on a closed output stream',async t=>{
  for(const side of ['input','output']){
    let signal;
    const channel=session(t,(_name,_args,s)=>{
      signal=s;
      return new Promise((_,reject)=>s.addEventListener('abort',()=>reject(Error('closed'))));
    });
    channel.start();
    channel.write(read(2));
    if(side==='input')channel.input.end();
    else channel.output.destroy();
    await channel.done;
    await nextTick();
    assert.equal(signal.aborted,true);
    assert.deepEqual(channel.messages,[]);
  }
});

test('MCP grows the stdio frame across chunks and UTF-8 boundaries without losing subsequent messages',async t=>{
  const content='🚀'.repeat(70000);
  const {start,input,write,messages}=session(t,(_name,args)=>String(args.path===content));
  start();
  const frame=Buffer.from(JSON.stringify(request(12,'tools/call',{name:'read_file',arguments:{path:content}}))+'\n');
  for(let i=0;i<frame.length;i+=4351)input.write(frame.subarray(i,i+4351));
  await nextTick();
  write(request(13,'ping'));
  assert.equal(messages[0].result.content[0].text,'true');
  assert.equal(messages[1].id,13);
});
