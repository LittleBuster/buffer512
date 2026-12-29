'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {generateKeyPairSync,sign,randomBytes}=require('node:crypto');
const {makeBoard}=require('../../dist/desktop/clipboard.cjs');
const {makeNativeClipboard}=require('../../dist/transport/native.cjs');
const {encode}=require('../../dist/transport/protocol.cjs');
const {exchange,stop}=require('../../dist/mcp/mcp-link.cjs');
const {patterned}=require('../../dist/transport/calibrate.cjs');
const {answerSpeed,speedLimit}=require('../../dist/transport/speed-probe.cjs');

function fixture(){
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const id=randomBytes(12).toString('base64url'),controller=new AbortController();
  const clip={text:''},writes=[],meter=[];
  const board=makeBoard({readText:()=>clip.text,writeText:text=>{writes.push(text);clip.text=text}},'linux');
  const ctx={id,publicKey,board,signal:controller.signal,platform:'linux',connected:true,
    meter:{write:text=>meter.push(text)},timing:{poll:1,tick:2,wait:1000,handshake:1000}};
  function signed(line){
    return line+' '+sign(null,Buffer.from(line),privateKey).toString('base64url');
  }
  function probe(number,n=0,pad='-',nonce='abcdefghijklmnop'){
    return signed(['B512 SPEED?',id,number,nonce,n,pad].join(' '));
  }
  return {ctx,clip,writes,meter,controller,probe,signed};
}

test('only canonical, signed and increasing speed probes open a temporary window',async()=>{
  const {ctx,clip,writes,meter,probe,signed}=fixture();
  const send=line=>answerSpeed(ctx,clip.text=line);
  const valid=probe(1),body=valid.slice(0,valid.lastIndexOf(' '));
  for(const line of [probe(0),probe('01'),probe('1000000000000000'),probe(1,191),probe(1,65537),
    probe(1,'0192'),probe(1,192,'A'),probe(1,0,''),probe(1,0,'+'),probe(1,0,'-','bad'),
    signed(body.replace(ctx.id,'A'.repeat(16))),signed(body.replace(' 1 ','  1 ')),
    signed(' '+body),valid+'\n',valid.replace(' 1 ',' 2 '),probe(1,0,'A'.repeat(512))]){
    await send(line);
  }
  assert.equal(speedLimit(ctx),512);
  assert.equal(ctx.speedNumber,undefined);
  assert.deepEqual(writes,[]);
  await send(valid);
  assert.deepEqual(writes,['B512 SPEED abcdefghijklmnop']);
  assert.equal(speedLimit(ctx),65536);
  await send(probe(1,192));
  await send(probe(3,192));
  await send(probe(2));
  await send(probe(4,0,'A'.repeat(65537-probe(4,0,'').length)));
  assert.equal(ctx.speedNumber,3);
  assert.equal(writes.length,2);
  assert.equal(writes[1],patterned('B512 SPEED abcdefghijklmnop ',192));
  assert.deepEqual(meter,writes);
  ctx.speedUntil=0;
  assert.equal(speedLimit(ctx),512);
  await send(probe(4,0,'A'.repeat(512)));
  assert.equal(ctx.speedNumber,3);
});

test('a late probe cannot overwrite another frame or outlive the session',async()=>{
  for(const change of [f=>{f.clip.text='copied text'},f=>f.controller.abort(),
    f=>{f.ctx.id='new session'},f=>{f.ctx.publicKey=generateKeyPairSync('ed25519').publicKey}]){
    const f=fixture(),{ctx,clip,writes,probe,meter}=f;
    const line=clip.text=probe(1,65536);
    const pending=answerSpeed(ctx,line).catch(error=>{assert.equal(error.name,'AbortError')});
    change(f);
    await pending;
    assert.deepEqual(writes,[]);
    assert.deepEqual(meter,[]);
    assert.equal(ctx.speedNumber,1);
  }
});

test('Linux worker handles 64 KiB both ways only while W512 waits for its first packet',async()=>{
  const {ctx,probe,clip,writes,meter}=fixture();
  const up=probe(2,0,'A'.repeat(65536-probe(2,0,'').length));
  const hello=probe(1),down=probe(3,65536,'-','0123456789ABCDEF');
  const start='W512 '+encode('payload').start.slice(5)+' '+ctx.id;
  const input=[up,hello,hello,up,up,up,down,down,start,probe(4),'B512 STOP '+ctx.id];
  const board=ctx.board,limits=[];
  const native=makeNativeClipboard(async msg=>{
    let text,written;
    if(msg.clipboard==='read'){
      limits.push(msg.limit);
      clip.text=input.shift()??clip.text;
      text=await board.read(msg.limit);
    }else if(msg.expected!==undefined)written=await board.writeIfCurrent(msg.expected,msg.text);
    else await board.write(msg.text);
    native.respond({id:msg.id,ok:true,text,written});
  },'linux');
  ctx.board=native;
  await assert.rejects(exchange(ctx,'W512'),/отменён на другом компьютере/);
  assert.equal(ctx.speedNumber,3);
  assert.equal(ctx.probeNumber,undefined);
  assert.equal(writes.length,4);
  assert.equal(writes[0],'B512 SPEED abcdefghijklmnop');
  assert.equal(writes[1],writes[0]);
  assert.equal(writes[2],patterned('B512 SPEED 0123456789ABCDEF ',65536));
  assert.match(writes[3],/^W512 R /);
  assert.deepEqual(meter,writes);
  assert.deepEqual(limits.slice(0,2),[512,512]);
  assert.deepEqual(limits.slice(-2),[512,512]);
  assert.equal(ctx.probeFrame,writes[2]);
  ctx.op='change';
  clip.text='W512 '+'x'.repeat(512);
  await stop(ctx);
  assert.equal(clip.text,'W512 '+'x'.repeat(512));
  clip.text=ctx.probeFrame;
  await stop(ctx);
  assert.equal(clip.text,'B512 STOP '+ctx.id);
});
