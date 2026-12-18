'use strict';
// In-memory codec and receiving tests. No system clipboard access.
const test=require('node:test');
const assert=require('node:assert/strict');
const {setTimeout:delay}=require('node:timers/promises');
const {createHash}=require('node:crypto');
const {createApp,encode,decode,LIMIT}=require('./protocol.cjs');
const digest=text=>createHash('sha256').update(text).digest('base64url');
const sample='\t// Тест 👨‍💻 漢字\r\n'+Array.from({length:300},(_,i)=>digest('abc'+i)).join('\n');

function check(text,packet,width) {
  const {start,chunks,id}=encode(text,packet);
  assert.equal(start,['C512 S',id,chunks.length,Buffer.byteLength(text),digest(text)].join(' '));
  assert.ok(chunks.length>1&&chunks.length<10000);
  assert.ok(Buffer.byteLength(start)<=(packet??512));
  for(let i=0;i<chunks.length;i++){
    const chunk=chunks[i];
    if(i<chunks.length-1)assert.equal(chunk.length,width);
    assert.ok(chunk.length>0&&chunk.length<=width);
    const frame=['C512 D',id,i+1,chunk,'z'.repeat(12)].join(' ');
    assert.ok(Buffer.byteLength(frame)<=(packet??512));
  }
  assert.equal(decode(chunks,Buffer.byteLength(text),digest(text)),text);
  return chunks.length;
}

test('uncalibrated mode preserves the legacy width, explicit packet limits reserve 38 bytes',()=>{
  assert.equal(encode(sample).chunks[0].length,432);
  check(sample,undefined,432);
  for(const [packet,width] of [[112,72],[113,72],[114,76],[127,88],[256,216],[470,432],[511,472],[512,472],[514,476],[1024,984],[2048,2008],[4095,4056],[4096,4056]]){
    check(sample,packet,width);
  }
  for(const value of [0,111,113.5,4097,Infinity,NaN,null,'512',true]){
    assert.throws(()=>encode(sample,value));
  }
});

test('UTF-8 byte limit produces valid four-digit sequences even at the smallest packet size',()=>{
  const text=Array.from({length:6500},(_,i)=>digest(String(i))).join('').slice(0,LIMIT);
  assert.equal(text.length,LIMIT);
  assert.ok(check(text,112,72)>1000);
  check(text,4096,4056);
  assert.throws(()=>encode(text+'!',112));
  for(const packet of [112,512,4096]){
    const tiny=encode('я',packet);
    assert.equal(tiny.chunks.length,1);
    assert.equal(decode(tiny.chunks,2,digest('я')),'я');
  }
});

test('invalid width, inconsistent parts, excessive output, noncanonical or trailing bytes fail closed',()=>{
  const bytes=Buffer.byteLength(sample),sha=digest(sample);
  const {chunks}=encode(sample,112);
  const raw=chunks.join('');
  for(const width of [68,73,4057])assert.throws(()=>decode(raw.match(new RegExp('.{1,'+width+'}','g')),bytes,sha));
  const split=[chunks[0],chunks[1].slice(0,-4),chunks[1].slice(-4)+chunks[2],...chunks.slice(3)];
  assert.equal(split.join(''),raw);
  assert.throws(()=>decode(split,bytes,sha));
  assert.throws(()=>decode([chunks[0],...chunks.slice(1,-2),chunks.slice(-2).join('')],bytes,sha));
  assert.throws(()=>decode(new Array(9999).fill('X'.repeat(72)),LIMIT,sha));
  for(const n of [0,-1,NaN,1.5,bytes-1,LIMIT+1])assert.throws(()=>decode(chunks,n,sha));
  const small=encode('a').chunks[0];
  for(const extra of ['=', 'AAAA', '!'])assert.throws(()=>decode([small+extra],1,digest('a')));
  const wrong=Buffer.concat([Buffer.from(small,'base64url'),Buffer.from([1,2,3])]).toString('base64url');
  assert.throws(()=>decode([wrong],1,digest('a')));
});

test('receiver infers a new width, ignores bad starts and inconsistent payload lengths without ACK',async t=>{
  const text=sample.slice(0,1250);
  const {start,chunks,id}=encode(text,112);
  assert.ok(chunks.length>3);
  const queue=['C512 S '+id+' 9999 1 '+digest('x'),'C512 S '+id+' 2 262145 '+digest('x'),start];
  const ack=[];
  let ready=0;
  const receiver=createApp({backend:'memory',
    async read(){return queue.shift()||''},
    async write(line){
      if(line.startsWith('C512 R ')){
        ready++;
        const sid=line.split(' ')[3];
        function packet(index,part) {
          const prefix=['C512 D',sid,index,part].join(' ');
          return prefix+' '+digest(prefix).slice(0,12);
        }
        queue.push(packet(1,'x'.repeat(70)));
        for(let i=0;i<chunks.length;i++){
          if(i===1||i===chunks.length-1)queue.push(packet(i+1,'x'.repeat(76)));
          queue.push(packet(i+1,chunks[i]));
        }
        queue.push('C512 F '+sid);
      }else if(line.startsWith('C512 A '))ack.push(Number(line.split(' ')[3]));
    }
  },{poll:1,handshake:500,watchdog:250,wait:700,finish:50});
  t.after(()=>receiver({action:'cancel'}));
  await receiver({action:'receive'});
  const stop=Date.now()+1500;
  while(Date.now()<stop&&(await receiver({action:'state'})).phase==='receiving')await delay(4);
  const result=await receiver({action:'result'});
  assert.equal(result.phase,'done',result.message);
  assert.equal(result.text,text);
  assert.equal(ready,1);
  assert.deepEqual(ack,chunks.map((_,i)=>i+1));
});
