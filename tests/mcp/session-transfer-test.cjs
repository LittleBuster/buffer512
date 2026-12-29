'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {setTimeout:pause}=require('node:timers/promises');
const {createHash}=require('node:crypto');
const {cacheKey,makeCache,encodeResult,decodeResult,createMeter,runBatch}=require('../../dist/mcp/session-transfer.cjs');
const {summaryFor,allowed,allTools}=require('../../dist/mcp/dev-tools.cjs');
const {createOperations}=require('../../dist/mcp/session-operations.cjs');
const {createActivity}=require('../../dist/mcp/mcp-activity.cjs');
const {operationHistory}=require('../../dist/mcp/operation-status.cjs');
const {deflateRawSync}=require('node:zlib');
const sample=Array.from({length:220},(_,i)=>'// '+createHash('sha256').update('line'+i).digest('hex')+' Пример').join('\n');
const first={revision:1,path:'main.c',text:sample};
const key=cacheKey('get_function',{symbol:'probe',path:'main.c'});

test('receipts remain bounded, scoped to the guest grant and never include request bodies',()=>{
  const history=operationHistory(),session=history('root','both',true);
  const id='abcdefghijklmnop';
  session.save(id,'edit_file','applied');
  session.save('abcdefghijklmnox','unknown','not_received');
  assert.equal(session.get().operation,'edit_file');
  assert.deepEqual(Object.keys(session.get()).sort(),['at','code','operation','operation_id','status']);
  assert.equal(session.get('abcdefghijklmnox').status,'not_received');
  for(const other of [history('other','both',true),history('root','index',true),history('root','both',false)]){
    assert.equal(other.get(id).status,'unknown');
  }
  const same=history('root','both',true);
  assert.equal(same.get().status,'unknown');
  assert.equal(same.get(id).status,'applied');
  for(let i=0;i<128;i++)same.save(String(i).padStart(16,'0'),'git_diff','ok');
  assert.equal(same.get(id).status,'unknown');
  assert.throws(()=>summaryFor('operation_status',{operation_id:'invalid'}));
  assert.throws(()=>summaryFor('operation_status',{operation_id:id,other:1}));
  assert.throws(()=>summaryFor('batch_query',{requests:[{name:'operation_status'}]}));
  assert.equal(allowed({mode:'edits',git:false},'operation_status',{}),true);
  for(const name of ['replace_all','semantic_rename']){
    assert.equal(allowed({mode:'index',git:true},name,{}),false);
    assert.equal(allowed({mode:'edits',git:true},name,{}),false);
    assert.equal(allowed({mode:'both',git:false},name,{}),true);
  }
});

test('same source, noncontiguous edits and stale dictionaries round-trip without sending full bodies',()=>{
  const cache=makeCache();
  assert.equal(cacheKey('get_function',{path:'main.c',symbol:'probe'}),key);
  assert.notEqual(cacheKey('get_function',{path:'other.c',symbol:'probe'}),key);
  assert.equal(cacheKey('memory_get',{}),undefined);
  assert.equal(cacheKey('batch_query',{requests:[{name:'get_function'},{name:'git_tags'}]}),undefined);
  cache.put(key,first);
  const old=cache.get(key);
  const same=encodeResult(old,old.digest,first);
  assert.deepEqual(same,{_b512:'same'});
  assert.deepEqual(decodeResult(old,same),first);
  assert.throws(()=>decodeResult(null,same));
  const next={...first,revision:2,text:'💡\n'+sample.slice(0,311)+'A'+sample.slice(316,-400)+'Б'+sample.slice(-397)};
  const patch=encodeResult(old,old.digest,next);
  assert.equal(patch._b512,'delta');
  assert.ok(patch.data.length<1500);
  assert.deepEqual(decodeResult(old,patch),next);
  assert.equal(encodeResult(old,'stale',next),next);
  assert.throws(()=>decodeResult(old,{...patch,digest:'wrong'}));
  assert.throws(()=>decodeResult(old,{...patch,data:deflateRawSync(Buffer.alloc(35000)).toString('base64url')}));
  cache.put(key,next);
  assert.throws(()=>decodeResult(cache.get(key),patch));
  for(let i=0;i<180;i++)cache.put('key'+i,first);
  assert.equal(cache.get(key),undefined);
  assert.ok(cache.info().cacheBytes<=1024*1024&&cache.info().cacheEntries<=96);
  const meter=createMeter();
  meter.write('ABC');
  meter.record({name:'get_function',base:old.digest},{result:same},first);
  meter.record({name:'get_function',base:old.digest},{result:patch},next);
  const totals=meter.snapshot();
  assert.equal(totals.frames,1);
  assert.equal(totals.bytes,3);
  assert.equal(totals.cacheHits,1);
  assert.equal(totals.deltas,1);
  assert.ok(totals.estimatedPayloadBytesSaved>20000);
});

test('batch uses at most three workers, keeps order, isolates failures and bounds final JSON',async()=>{
  let count=0,max=0;
  const signal=new AbortController().signal;
  const requests=Array.from({length:8},(_,n)=>({name:'get_function',arguments:{symbol:'f'+n}}));
  const ctx={mode:'index',index:{async query(name,{symbol}){
    max=Math.max(max,++count);
    await pause(symbol==='f0'?35:10);
    --count;
    if(symbol==='f1')throw Error('sensitive failure');
    return {text:symbol==='f2'||symbol==='f3'?sample:symbol};
  }},signal};
  const activity=createActivity();
  const result=await createOperations({activity})(ctx,'batch_query',{requests});
  assert.equal(max,3);
  assert.equal(result.results.length,8);
  assert.equal(result.results[0].result.text,'f0');
  assert.equal(result.results[1].ok,false);
  assert.equal(result.results[3].retrySeparately,true);
  assert.equal(result.results[7].result.text,'f7');
  const meter=createMeter();
  meter.record({name:'batch_query',args:{requests}},{status:'ok'},result);
  assert.equal(meter.snapshot().roundTripsSaved,6);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<=32000);
  assert.doesNotMatch(JSON.stringify([activity.list(),result]),/sensitive failure/);
  assert.equal(activity.list().length,8);
  await assert.rejects(runBatch(requests,()=>assert.fail('cancelled worker started'),AbortSignal.abort()));
});

test('batch rejects nested calls, unknown keys and every write, honours each guest permission',()=>{
  const q=(...requests)=>({requests});
  const read={name:'project_context'},git={name:'git_tags'};
  const index={mode:'index',index:{},git:false};
  for(const name of allTools.filter(tool=>!tool.annotations?.readOnlyHint).map(t=>t.name))
    assert.throws(()=>summaryFor('batch_query',q({name})));
  for(const args of [q(),q({name:'batch_query'}),q({name:'get_function'}),q({name:'git_tags',path:'x'}),
      q({name:'git_tags',arguments:null}),q(...Array(9).fill(read)),q({name:'transfer_stats'})])
    assert.throws(()=>summaryFor('batch_query',args));
  assert.doesNotThrow(()=>summaryFor('batch_query',q(read,git)));
  assert.throws(()=>summaryFor('batch_query',q({name:'get_changes'})),/since/);
  assert.doesNotThrow(()=>summaryFor('batch_query',q({name:'get_changes',arguments:{since:0}})));
  assert.equal(allowed(index,'batch_query',q(read,git)),false);
  assert.equal(allowed({...index,git:true},'batch_query',q(read,git)),true);
  assert.equal(allowed(index,'checkpoint',{}),false);
  assert.equal(allowed(index,'memory_save',{}),false);
  assert.equal(allowed({mode:'edits'},'memory_save',{}),false);
  assert.equal(allowed({mode:'edits'},'rename_symbol',{}),false);
  assert.equal(allowed({mode:'both',index:{}},'memory_save',{}),true);
});
