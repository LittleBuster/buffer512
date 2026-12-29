'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {join} = require('node:path');
const {makeStore,validate} = require('../../dist/transport/profile.cjs');
const {createApp} = require('../../dist/transport/protocol.cjs');
const good = {
  up:{bytes:128,packet:112,atLeast:false},down:{bytes:65536,packet:4096,atLeast:true},
  rtt:10000,p95:1,interval:3000,retry:100,rate:10000000,samples:100,measuredAt:Date.now()
};
test('reset preserves the active profile when the store is read-only',async()=>{
  const errors=[];
  const app=createApp({backend:'memory'},{store:{load:()=>good},onError:e=>errors.push(e)});
  const reset=await app({action:'reset'});
  assert.match(reset.error,/Не удалось удалить настройки теста/);
  assert.deepEqual((await app({action:'state'})).profile,good);
  assert.deepEqual(errors.map(e=>e.action),['reset']);
});
test('profile load and reset report the original errors once without exposing them in replies',async()=>{
  const errors=[],load=Error('read failed'),clear=Error('delete failed');
  const store={load(){throw load},clear(){throw clear}};
  const app=createApp({backend:'memory'},{store,onError:e=>errors.push(e)});
  assert.match((await app({action:'state'})).message,/Не удалось прочитать профиль/);
  assert.match((await app({action:'reset'})).error,/Не удалось удалить настройки теста/);
  assert.equal((await app({action:'state'})).persisted,false);
  assert.deepEqual(errors.map(e=>e.action),['load','reset']);
  assert.equal(errors[0].cause,load);
  assert.equal(errors[1].cause,clear);
  for(const entry of errors){
    assert.equal(entry.source,'transfer');
    assert.ok(entry.elapsedMs>=0);
    assert.ok(!('current' in entry)&&!('total' in entry));
  }
});
test('Strict types, exact schema, bounds, per-direction packet limit',()=>{
  assert.equal(validate(good),true);
  const fields={rtt:[1,10000],p95:[1,10000],interval:[1,3000],retry:[100,10000],rate:[1,1e7],samples:[1,100],measuredAt:[1,Number.MAX_SAFE_INTEGER]};
  for(const [key,[min,max]] of Object.entries(fields)){
    for(const val of [min,max]) assert.equal(validate({...good,[key]:val}),true);
    for(const val of [min-1,max+1,undefined,NaN,Infinity,'25',1.5,true])
      assert.equal(validate({...good,[key]:val}),false);
  }
  for(const key of ['up','down']) {
    for(const mod of [{packet:129,bytes:128},{bytes:127},{bytes:65537},{atLeast:1},{packet:111},{packet:4097},{text:'no'}])
      assert.equal(validate({...good,[key]:{...good[key],...mod}}),false);
  }
  for(const val of [null,12,'',[],{},Object.create(good),{...good,text:'no'}, {...good,get rtt(){throw Error()}}])
    assert.equal(validate(val),false);
});
for (const [platform,rel] of [['darwin','Library/Application Support/Clip512'],['linux','.config/clip512']]) {
  test(platform+' private atomic preferences, malformed files, clear',t=>{
    const home=fs.mkdtempSync(join(__dirname,'profile-test-'));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    const store=makeStore(platform,home),dir=join(home,rel),file=join(dir,'profile.json');
    assert.equal(store.load(),null);
    store.clear();
    assert.equal(fs.existsSync(dir),false);
    store.save(good);
    assert.deepEqual(store.load(),good);
    assert.equal(fs.statSync(dir).mode&0o077,0);
    assert.equal(fs.statSync(file).mode&0o077,0);
    const ino=fs.statSync(file).ino;
    assert.throws(()=>store.save({...good,text:'no'}));
    assert.deepEqual(store.load(),good);
    const next={...good,rtt:234};
    store.save(next);
    assert.notEqual(fs.statSync(file).ino,ino);
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{version:1,profile:next});
    assert.deepEqual(fs.readdirSync(dir),['profile.json']);
    for(const bad of ['{','a'.repeat(4100),JSON.stringify({version:2,profile:good}),JSON.stringify({version:1,profile:good,clipboard:'no'}),JSON.stringify({version:1,profile:{...good,rate:0}})]) {
      fs.writeFileSync(file,bad);
      assert.throws(()=>store.load());
    }
    store.clear();
    store.clear();
    assert.equal(store.load(),null);
    fs.symlinkSync('missing',file);
    assert.throws(()=>store.load());
    store.clear();
    fs.mkdirSync(file);
    assert.throws(()=>store.save(good));
    assert.deepEqual(fs.readdirSync(dir),['profile.json']);
    assert.throws(()=>store.load());
    assert.throws(()=>store.clear());
  });
}
