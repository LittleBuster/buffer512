'use strict';
// In-memory only. Run after compiling the application.
const test = require('node:test');
const assert = require('node:assert/strict');
const {setTimeout: delay} = require('node:timers/promises');
const {createHash} = require('node:crypto');
const {createApp, encode, decode, LIMIT} = require('../../dist/transport/protocol.cjs');
const {makeNativeClipboard} = require('../../dist/transport/native.cjs');

const timings = {poll:2,retry:25,handshake:500,watchdog:200,wait:900,finish:80};
const hash = data => createHash('sha256').update(data).digest('base64url');
const text = Array.from({length:100},(_,i) =>
  '\t// Русский текст 👨‍💻 e\u0301 / 日本語\r\n\tvalue['+i+'] = "'+hash(String(i))+'";  \n'
).join('') + '\t\r\n\n';
const typeOf = line => line.split(' ')[1];

test('native clipboard only reports a boolean for conditional writes',async()=>{
  const board=makeNativeClipboard(({id,expected})=>{
    board.respond({id,clipboard:'reply',ok:true,written:expected==='current'});
  },'test');
  assert.equal(await board.write('text'),undefined);
  assert.equal(await board.writeIfCurrent('current','text'),true);
  assert.equal(await board.writeIfCurrent('stale','text'),false);
});

function link(t, {shared=false, transform=line=>[line], options={}}={}) {
  const values = ['irrelevant old clipboard text', 'x'.repeat(800)];
  const frames = [];
  const timers = new Set();
  const apps = [0,1].map(side=>createApp({
    backend:'memory',
    async read() { return values[shared?0:side] },
    async write(line) {
      frames.push({side,line});
      if(shared) { values[0]=line; return }
      values[side]=line;
      const copies = transform(line,side);
      copies.forEach((value,i)=>{
        const id=setTimeout(()=>{ timers.delete(id); values[1-side]=value },3+9*i);
        timers.add(id);
      });
    }
  }, {...timings,...options}));
  t.after(async()=>{
    await Promise.all(apps.map(app=>app({action:'cancel'})));
    for(const id of timers) clearTimeout(id);
    for(const {line} of frames){
      assert.ok(Buffer.byteLength(line)<=512, 'exceeded 512 bytes');
      assert.match(line,/^C512 [SRDAF] [\x20-\x7e]+$/);
    }
  });
  return {apps,frames};
}

async function settled(app) {
  const deadline=Date.now()+5000;
  while(Date.now()<deadline) {
    const s=await app({action:'state'});
    if(!['receiving','sending'].includes(s.phase)) return app({action:'result'});
    await delay(3);
  }
  assert.fail('transport hung');
}
async function transfer([send,recv],source,reverseStart=false) {
  const go=()=>send({action:'send',text:source});
  const listen=()=>recv({action:'receive'});
  const first=await (reverseStart?go():listen());
  assert.ifError(first.error);
  const second=await (reverseStart?listen():go());
  assert.ifError(second.error);
  return Promise.all([settled(send),settled(recv)]);
}
function verified([sent,received],source) {
  for(const s of [sent,received]){
    assert.equal(s.phase,'done',s.message);
    assert.ok(s.total>0);
    assert.equal(s.current,s.total);
    assert.equal(s.progress,1);
  }
  assert.equal(received.text,source);
  assert.equal(received.resultId,1);
}

for(const shared of [true,false]){
  test('fragmented bidirectional UTF-8 transfer via '+(shared?'shared':'mirrored asynchronous')+' clipboard',async t=>{
    const {apps,frames}=link(t,{shared});
    assert.ok(encode(text).chunks.length>2);
    verified(await transfer(apps,text),text);
    const reply='\r\n🚀\t'+text+'   ';
    verified(await transfer([...apps].reverse(),reply,true),reply);
    assert.ok(frames.some(({line})=>Buffer.byteLength(line)>448));
    const cleared=await apps[0]({action:'clear'});
    assert.equal(cleared.phase,'idle');
    assert.equal((await apps[0]({action:'result'})).text,'');
  });
}

for(const type of ['S','R','D','A','F']) {
  test('lost '+type+' frame, including final ACK or finish',async t=>{
    let dropped;
    const {apps,frames}=link(t,{transform:line=>{
      if(!dropped && typeOf(line)===type){dropped=line;return []}
      return [line];
    }});
    const message='\tOne part, full verification ✓\r\n';
    verified(await transfer(apps,message),message);
    assert.ok(dropped);
    if(type!=='F')assert.ok(frames.filter(f=>f.line===dropped).length>=2);
  });
}

test('bad packet tag is retried and a delayed duplicate does not append twice',async t=>{
  let damaged='',duplicated='';
  const {apps,frames}=link(t,{transform:line=>{
    if(typeOf(line)==='D'){
      if(!damaged){
        damaged=line;
        return [line.slice(0,-1)+(line.endsWith('z')?'x':'z')];
      }
      if(!duplicated && line!==damaged){duplicated=line;return [line,line]}
    }
    return [line];
  }});
  verified(await transfer(apps,text),text);
  assert.ok(damaged && duplicated);
  assert.ok(frames.filter(f=>f.line===damaged).length>=2);
});

test('tampered start digest fails closed without final ACK or output',async t=>{
  const {apps,frames}=link(t,{transform:line=>[typeOf(line)==='S'
    ? line.slice(0,-1)+(line.endsWith('A')?'B':'A') : line]});
  const [send,recv]=await transfer(apps,'one packet');
  assert.equal(send.phase,'error');
  assert.equal(recv.phase,'error');
  assert.match(recv.message,/SHA-256/);
  assert.equal(recv.resultId,0);
  assert.equal(recv.text,'');
  assert.ok(!frames.some(f=>['A','F'].includes(typeOf(f.line))));
});

test('invalid input refused before any writes',async t=>{
  const {apps:[app],frames}=link(t);
  for(const bad of ['',null,'broken\uD800','\0']){
    const res=await app({action:'send',text:bad});
    assert.ok(res.error);
    assert.equal(res.phase,'idle');
  }
  assert.equal(frames.length,0);
});

test('input and clipboard failures are logged once per command without the editor text',async()=>{
  const errors=[],failure=Error('clipboard unavailable');
  const app=createApp({backend:'memory',async write(){throw failure}},{onError:e=>errors.push(e)});
  const text='private editor text';
  assert.ok((await app({action:'send',text:''})).error);
  assert.equal((await app({action:'copy',text})).error,failure.message);
  for(const action of ['state','result','state','cancel'])await app({action});
  assert.deepEqual(errors.map(e=>e.action),['send','copy']);
  assert.equal(errors[1].cause,failure);
  assert.ok(!JSON.stringify(errors).includes(text));
  for(const entry of errors){
    assert.equal(entry.source,'transfer');
    assert.ok(entry.elapsedMs>=0);
    assert.ok(!('current' in entry)&&!('total' in entry));
  }
});

test('cancel during transfer, reject simultaneous operation and ignore further writes',async t=>{
  const errors=[];
  const {apps:[send,recv],frames}=link(t,{transform:line=>typeOf(line)==='A'?[]:[line],options:{onError:e=>errors.push(e)}});
  await recv({action:'receive'});
  await send({action:'send',text});
  const deadline=Date.now()+600;
  while(!frames.some(f=>typeOf(f.line)==='A') && Date.now()<deadline)await delay(2);
  assert.ok(frames.some(f=>typeOf(f.line)==='A'));
  assert.ok((await send({action:'receive'})).error);
  assert.ok((await recv({action:'clear'})).error);
  for(const app of [send,recv])assert.equal((await app({action:'cancel'})).phase,'idle');
  const count=frames.length;
  await delay(40);
  assert.equal(frames.length,count);
  assert.equal((await recv({action:'result'})).text,'');
  assert.deepEqual(errors.map(e=>e.action),['receive','clear']);
});

test('peer unavailable, independent send and receive timeouts',async t=>{
  const {apps:[send,recv]}=link(t,{transform:()=>[],options:{handshake:65,wait:80}});
  const states=await transfer([send,recv],text);
  for(const state of states){
    assert.equal(state.phase,'error');
    assert.equal(state.resultId,0);
    assert.equal(state.text,'');
  }
});

test('interrupted second fragment never exposes a partial message',async t=>{
  const errors=[];
  const {apps}=link(t,{transform:line=>typeOf(line)==='D'&&line.split(' ')[3]==='2'?[]:[line],
    options:{onError:e=>errors.push(e)}});
  const [send,recv]=await transfer(apps,text);
  assert.equal(send.phase,'error');
  assert.equal(recv.phase,'error');
  assert.equal(recv.current,1);
  assert.equal(recv.resultId,0);
  assert.equal(recv.text,'');
  assert.deepEqual(errors.map(e=>e.action).sort(),['receive','send']);
  for(const entry of errors){
    assert.equal(entry.source,'transfer');
    assert.equal(entry.cause.code,'ETIMEDOUT');
    assert.ok(entry.elapsedMs>0);
    assert.equal(entry.current,1);
    assert.equal(entry.total,recv.total);
  }
});

test('multi-megabyte UTF-8 round-trips, malformed lengths and digest changes rejected',()=>{
  const bytes=2*1024*1024;
  const data='🚀'.repeat(bytes/4);
  const {chunks}=encode(data);
  assert.equal(decode(chunks,bytes,hash(data)),data);
  assert.throws(()=>decode(chunks,bytes-1,hash(data)));
  assert.throws(()=>decode(chunks,bytes,hash('other')));
});

test('an oversized inflation length is ignored without allocating the advertised amount',async t=>{
  const data='проба';
  const {apps}=link(t,{shared:true,transform:line=>[line]});
  const m=encode(data);
  assert.throws(()=>decode(m.chunks,LIMIT+1,hash(data)));
  verified(await transfer(apps,'🎯'.repeat(260000)),'🎯'.repeat(260000));
});
