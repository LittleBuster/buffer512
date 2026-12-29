'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {setTimeout:pause}=require('node:timers/promises');
const {createClient,createGuest}=require('../../dist/mcp/mcp-link.cjs');
const {tools,validate}=require('../../dist/mcp/mcp-tools.cjs');

const timing={poll:2,tick:3,retry:60,handshake:1500,watchdog:1000,wait:2000,finish:180,
  invite:1000,invitePoll:15,total:5000,review:2000};
function fixture(t,query,custom={},map=x=>x){
  const frames=[],ctl=new AbortController();
  const clip={text:'обычный текст'};
  const board=host=>({backend:'test',read:async()=>clip.text,write:async line=>{
    frames.push({line,host});
    const mapped=map(line,host);
    if(mapped!==null)clip.text=mapped;
  }});
  const config={timing:{...timing,...custom},query};
  const guest=createGuest(board(false),config),client=createClient(board(true),config);
  let seq=0;
  async function send(action='mcpState',text){
    const reply=await guest.handle({seq:++seq,action,text});
    assert.equal(reply.seq,seq);
    return reply.mcp;
  }
  async function wait(phase){
    const deadline=Date.now()+3200;
    while(Date.now()<deadline){
      const s=await send();
      if(s.phase===phase)return s;
      if(s.phase==='error')throw Error(s.message);
      await pause(5);
    }
    throw Error('timeout '+phase+' / '+(await send()).phase);
  }
  function call(name='list_files',args={}){
    const task=client(name,args,ctl.signal);
    task.catch(()=>{});
    return task;
  }
  const listen=()=>send('mcpListen','/project');
  t.after(async()=>{ctl.abort();await send('mcpCancel')});
  return {frames,clip,ctl,guest,call,send,listen,wait};
}

test('Tool schemas and request validation exclude command execution and unsafe path input',()=>{
  assert.deepEqual(tools.map(t=>t.name),['list_files','read_file','grep','find_symbol']);
  for(const [name,args] of [['grep',{query:'test\nsecret'}],['grep',{query:'a',command:'x'}],
    ['exec',{}],['list_files',{path:'/etc'}],['read_file',{path:'../test.c'}],
    ['read_file',{path:'src/.git/test.c'}],['read_file',{path:'a.c',end_line:301}],
    ['read_file',{path:'x.c',start_line:10,end_line:1}],['grep',{query:'x',limit:-1}],
    ['find_symbol',{symbol:'**'}],['list_files',JSON.parse('{"__proto__":{}}')]])
    assert.throws(()=>validate(name,args));
  assert.match(validate('find_symbol',{symbol:'$var'}),/\$var/);
  assert.match(validate('read_file',{path:'src/a.c',start_line:21}),/21–120/);
});

test('No write or project read without invitation. One authorization sends exactly one frozen preview',async t=>{
  let reads=0;
  const text='Фрагмент\n'+randomBytes(3900).toString('hex');
  let dropped=false;
  const f=fixture(t,async(root,name,args)=>{
    assert.equal(root,'/project');assert.equal(name,'grep');assert.equal(args.query,'init');
    reads++;return text;
  },{},line=>{
    if(!dropped && line.startsWith('P512 A ')){dropped=true;return null}
    return line;
  });
  const result=f.call('grep',{query:'init'});
  await pause(30);
  assert.equal(f.frames.length,0);
  await f.listen();
  assert.match((await f.wait('request')).request,/init/);
  await f.send('mcpApprove');
  assert.equal(reads,0);
  await f.send('mcpPreview');
  assert.equal((await f.wait('preview')).preview,text);
  await f.send('mcpPreview');
  assert.equal(reads,1);
  assert.ok(!f.frames.some(m=>m.line.startsWith('P512 ')));
  await f.send('mcpApprove');
  assert.equal(await result,text);
  assert.equal((await f.wait('done')).preview,'');
  assert.ok(!f.guest.busy());
  assert.ok(dropped);
  assert.ok(f.frames.filter(m=>m.line.startsWith('P512 D ')).length>5);
  assert.ok(f.frames.every(m=>Buffer.byteLength(m.line)<=512));
  assert.equal(f.frames.filter(m=>m.line.startsWith('B512 READY ')).length,1);
});

test('Declining never touches the project or sends preview text',async t=>{
  let count=0;
  const f=fixture(t,async()=>{count++;return 'hello'});
  await f.listen();
  const result=f.call();
  await f.wait('request');
  await f.send('mcpDecline');
  await assert.rejects(result,/отклонил/);
  await f.wait('done');
  assert.equal(count,0);
  await f.listen();
  const second=f.call();
  await f.wait('request');
  await f.send('mcpPreview');
  await f.wait('preview');
  await f.send('mcpDecline');
  await assert.rejects(second,/отклонил/);
  await f.wait('done');
  assert.equal(count,1);
});

test('Ordinary transfers and stale invitations never become project requests',async t=>{
  const f=fixture(t,()=>assert.fail('disk read'));
  await f.listen();
  const invite=f.clip.text;
  f.clip.text='C512 S abcdefghijkl 1 4 '+'a'.repeat(43);
  await pause(35);
  assert.equal(f.frames.length,1);
  f.clip.text='Q512 S abcdefghijkl 1 4 '+'a'.repeat(43)+' abcdefghijklmnop';
  await pause(30);
  assert.equal(f.frames.length,1);
  f.clip.text='clipboard changed by user';
  await f.send('mcpCancel');
  assert.equal(f.clip.text,'clipboard changed by user');
  await f.listen();
  assert.notEqual(f.clip.text,invite);
  await f.send('mcpCancel');
  assert.doesNotMatch(f.clip.text,/READY/);
});

test('Cancelling the Ubuntu dialog while reviewing unblocks the Mac without payload',async t=>{
  const f=fixture(t,async()=>'preview');
  await f.listen();
  const result=f.call();
  await f.wait('request');
  await f.send('mcpCancel');
  await assert.rejects(result,/отменён/);
  assert.equal((await f.send('mcpApprove')).phase,'idle');
  assert.ok(!f.frames.some(m=>m.line.startsWith('P512 D ')));
});

test('Validation errors, missing invitation and Mac cancellation leave the clipboard alone',async t=>{
  const f=fixture(t,()=>assert.fail(),{invite:30});
  await assert.rejects(f.call('grep',{query:''}));
  await assert.rejects(f.call(),/Принять запрос/);
  const pending=f.call();
  f.ctl.abort();
  await assert.rejects(pending,/отменён/);
  assert.equal(f.frames.length,0);
});

test('Preview expiry discards the snapshot, including delayed actions',async t=>{
  const f=fixture(t,async()=>'expired',{review:80});
  await f.listen();
  f.call();
  await f.wait('request');
  await f.send('mcpPreview');
  await f.wait('preview');
  await pause(120);
  const s=await f.send('mcpApprove');
  assert.equal(s.phase,'error');
  assert.equal(s.preview,'');
  assert.ok(!f.frames.some(m=>m.line.startsWith('P512 ')));
});
