'use strict';
// In-memory calibration and subsequent code transfers. No access to OS clipboards.
const test = require('node:test');
const assert = require('node:assert/strict');
const {setTimeout: delay} = require('node:timers/promises');
const {createHash} = require('node:crypto');
const {createApp} = require('../../dist/transport/protocol.cjs');

const CAP = 65536;
const timing = {poll:2,timeout:65,hello:1000,idle:2000,finish:80,rounds:8};
// The hash literals keep the compressed message larger than even the largest data frame.
const code = Array.from({length:132}, (_,i) =>
  '\t// Кириллица, строка '+i+' 🧪\r\n\tтаблица['+i+'] = "'+
  createHash('sha256').update(String(i)).digest('base64url')+'";  \n').join('')+'\r\n';

function mirror(t, {up, down, drop=false, skip=()=>false, store=null, onError}) {
  const values = ['local text', 'другой буфер'];
  const writes = [];
  const timers = new Set();
  const [ubuntu,mac] = ['linux','darwin'].map((platform,i) => {
    const cap = i===0 ? up : down;
    return createApp({
      backend:'memory',
      async read(){ return values[i] },
      async write(text){
        values[i] = text;
        const bytes = Buffer.byteLength(text);
        writes.push({dir:i===0?'up':'down',bytes});
        if(skip(text,i) || (bytes>cap && drop)) return;
        const delivered = bytes<=cap ? text : Buffer.from(text).subarray(0,cap).toString();
        const timer = setTimeout(()=>{
          timers.delete(timer);
          values[1-i] = delivered;
        },3);
        timers.add(timer);
      }
    }, {platform, store, onError, poll:2, retry:50, testTiming:{...timing}});
  });
  t.after(async()=>{
    await Promise.all([ubuntu,mac].map(app=>app({action:'cancel'})));
    for(const timer of timers) clearTimeout(timer);
  });
  return {ubuntu, mac, writes};
}

async function start(app,action,text){
  const state = await app({action,text});
  assert.ifError(state.error);
  return state;
}
async function settled(app){
  const end = Date.now()+18000;
  let state;
  while(Date.now()<end){
    state = await app({action:'state'});
    if(['done','idle','error'].includes(state.phase)) return state;
    await delay(5);
  }
  assert.fail('Deadline exceeded in '+state.phase+' / '+state.message);
}
function profileOK(state,caps){
  assert.equal(state.phase,'done',state.message);
  assert.ok(state.profile);
  const p = state.profile;
  for(const dir of ['up','down']){
    const d = p[dir];
    assert.equal(d.bytes,Math.min(CAP,caps[dir]),dir+' byte limit');
    assert.equal(d.atLeast,caps[dir]>=CAP,dir+' bound');
    assert.ok(Number.isInteger(d.packet) && d.packet>=112 &&
      d.packet<=Math.min(d.bytes,4096),dir+' packet size '+d.packet);
  }
  for(const k of ['rtt','p95','interval','retry','rate','samples','measuredAt']){
    assert.ok(Number.isInteger(p[k]) && p[k]>=(k==='interval'?0:1),k+' = '+p[k]);
  }
}
async function transfer(sender,receiver,text,writes,caps){
  writes.length=0;
  await start(receiver,'receive');
  await start(sender,'send',text);
  const [sent, received] = await Promise.all([sender,receiver].map(settled));
  for(const state of [sent,received]){
    profileOK(state,caps);
    assert.ok(state.total>1,'expected a fragmented transfer');
    assert.equal(state.current,state.total);
  }
  assert.equal((await receiver({action:'result'})).text,text);
  for(const {dir,bytes} of writes){
    assert.ok(bytes<=Math.min(caps[dir],sent.profile[dir].packet),dir+' frame of '+bytes+' bytes exceeds link budget');
  }
  assert.ok(writes.some(w=>w.dir==='up') && writes.some(w=>w.dir==='down'));
}

for(const caps of [
  {up:500,down:Infinity},
  {up:512,down:480},
  {up:1300,down:128},
  {up:437,down:512,drop:true}
]){
  test('calibrate Ubuntu → Mac '+caps.up+', Mac → Ubuntu '+caps.down+
    (caps.drop?' (silent drop)':' (truncation)')+' and exchange UTF-8 both ways',async t=>{
    const {mac,ubuntu,writes} = mirror(t,caps);
    for(const app of [mac,ubuntu]){
      const state = await start(app,'test');
      assert.equal(state.phase,'testing',state.message);
    }
    const states = await Promise.all([ubuntu,mac].map(settled));
    for(const state of states) profileOK(state,caps);
    assert.deepEqual(states[0].profile,states[1].profile);
    assert.ok(writes.every(w=>w.bytes<=CAP),'probe above ceiling');
    for(const dir of ['up','down']){
      assert.ok(writes.some(w=>w.dir===dir && w.bytes===Math.min(caps[dir],CAP)),
        dir+' boundary was not probed');
    }
    await transfer(ubuntu,mac,code,writes,caps);
    await transfer(mac,ubuntu,'// Ответ\n'+code+'\t',writes,caps);
    for(const app of [ubuntu,mac]){
      await start(app,'reset');
      assert.ok(!(await app({action:'state'})).profile,'profile survived reset');
    }
  });
}

test('disconnected endpoints time out without publishing a profile or payload',async t=>{
  const errors=[];
  const {mac,ubuntu} = mirror(t,{up:0,down:0,drop:true,onError:e=>errors.push(e)});
  await start(mac,'test');
  await start(ubuntu,'test');
  for(const state of await Promise.all([mac,ubuntu].map(settled))){
    assert.equal(state.phase,'error',state.message);
    assert.ok(!state.profile);
    assert.equal(state.resultId,0);
  }
  assert.equal(errors.length,2);
  assert.deepEqual(errors.map(e=>e.current).sort(),[0,1]);
  for(const entry of errors){
    assert.equal(entry.source,'transfer');
    assert.equal(entry.action,'test');
    assert.equal(entry.total,100);
    assert.ok(entry.elapsedMs>0);
    assert.ok(entry.cause instanceof Error);
  }
});

test('a failed profile save is logged once per side and leaves calibration active in memory',async t=>{
  const errors=[],failure=Error('write failed');
  const store={load:()=>null,save(){throw failure}};
  const caps={up:512,down:480};
  const {mac,ubuntu}=mirror(t,{...caps,store,onError:e=>errors.push(e)});
  await start(mac,'test');
  await start(ubuntu,'test');
  for(const state of await Promise.all([mac,ubuntu].map(settled))){
    profileOK(state,caps);
    assert.equal(state.persisted,false);
  }
  assert.equal(errors.length,2);
  for(const entry of errors){
    assert.equal(entry.action,'save');
    assert.equal(entry.cause,failure);
    assert.equal(entry.current,100);
    assert.equal(entry.total,100);
    assert.ok(entry.elapsedMs>=0);
  }
});

test('cancellation stops calibration on both endpoints and leaves no partial profile',async t=>{
  const errors=[];
  const {mac,ubuntu,writes} = mirror(t,{up:500,down:480,onError:e=>errors.push(e)});
  await start(mac,'test');
  await start(ubuntu,'test');
  await delay(30);
  for(const app of [ubuntu,mac]){
    const state = await start(app,'cancel');
    assert.equal(state.phase,'idle',state.message);
    assert.ok(!state.profile);
  }
  const count = writes.length;
  assert.ok(count>0);
  await delay(timing.timeout+10);
  assert.equal(writes.length,count,'cancelled probe continued writing');
  assert.deepEqual(errors,[]);
});

for(const platform of ['darwin','linux']){
  test(platform+' treats a peer cancellation as idle without logging a failure',async()=>{
    const errors=[];
    let frame='T51 H 0123456789abcdef';
    const board={
      backend:'memory',
      async read(){return frame},
      async write(line){
        const [,kind,id,sid]=line.split(' ');
        if(kind==='H')frame='T51 R '+id+' abcdef0123456789';
        else frame='T51 '+(kind==='R'?sid:kind)+' X';
      }
    };
    const app=createApp(board,{platform,testTiming:timing,onError:e=>errors.push(e)});
    await start(app,'test');
    const state=await settled(app);
    assert.equal(state.phase,'idle',state.message);
    assert.match(state.message,/Тест остановлен на/);
    assert.deepEqual(errors,[]);
  });
}

test('first hello may be lost, interrupted retest keeps the last successful profile',async t=>{
  let hellos=0, disconnected=false, retesting=false;
  const caps={up:701,down:256};
  const {mac,ubuntu} = mirror(t,{...caps,skip:(text,side)=>{
    if(side===0 && text.startsWith('T51 H ') && ++hellos===1) return true;
    if(retesting && /^T51 [\da-f]{16} Q /.test(text)) disconnected=true;
    return disconnected;
  }});
  const apps=[mac,ubuntu];
  for(const app of apps) await start(app,'test');
  const first = await Promise.all(apps.map(settled));
  assert.ok(hellos>=2,'first hello was not retried');
  for(const state of first) profileOK(state,caps);
  const old = structuredClone(first[0].profile);
  assert.deepEqual(first[1].profile,old);
  retesting=true;
  for(const app of apps) await start(app,'test');
  const failed = await Promise.all(apps.map(settled));
  assert.equal(disconnected,true,'retest should reach the downlink probes');
  for(const state of failed){
    assert.equal(state.phase,'error',state.message);
    assert.deepEqual(state.profile,old,'failed retest overwrote prior profile');
  }
});

test('lost final calibration frame leaves both peers with the same verified profile',async t=>{
  let dropped=false;
  const caps={up:500,down:480};
  const {mac,ubuntu} = mirror(t,{...caps,skip:(text,side)=>{
    if(!dropped && side===0 && /^T51 [\da-f]{16} F /.test(text)){
      dropped=true;
      return true;
    }
    return false;
  }});
  await start(mac,'test');
  await start(ubuntu,'test');
  const states = await Promise.all([mac,ubuntu].map(settled));
  assert.equal(dropped,true,'expected to drop the first final frame');
  for(const state of states) profileOK(state,caps);
  assert.deepEqual(states[0].profile,states[1].profile);
});
