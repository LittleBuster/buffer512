'use strict';
const {createHash}=require('node:crypto');
const {deflateRawSync,inflateRawSync}=require('node:zlib');
const hash=value=>createHash('sha256').update(value).digest('base64url');
const packed=value=>deflateRawSync(JSON.stringify(value)).toString('base64url').length;
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const limit=32000;
const sourceNames=new Set(['get_function','get_struct','read_source']);
const invalid=()=>Error('Не совпала версия кэша. Запроси код заново.');
const order=(_,value)=>value&&Object.getPrototypeOf(value)===Object.prototype?
  Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])):value;
// Keys are scoped to a single pairing. A cached reply is never shown without
// a fresh, authorized query on the guest, including an on-disk source check.
function cacheKey(name,args){
  if(sourceNames.has(name)||(name==='batch_query'&&args.requests.every(r=>sourceNames.has(r.name))))
    return hash(JSON.stringify([name,args],order));
}
function cacheable(value){
  if(!value||value.building||value.error)return false;
  return typeof value.text==='string'||(Array.isArray(value.results)&&value.results.every(r=>r.ok&&typeof r.result?.text==='string'));
}
function makeCache(){
  const entries=new Map();
  let used=0;
  function put(key,value){
    if(!key||!cacheable(value))return;
    const raw=Buffer.from(JSON.stringify(value));
    if(raw.length>limit)return;
    const prev=entries.get(key);
    if(prev)used-=prev.raw.length;
    entries.delete(key);
    entries.set(key,{raw,digest:hash(raw)});
    used+=raw.length;
    while(used>1024*1024||entries.size>96){
      const oldest=entries.keys().next().value;
      used-=entries.get(oldest).raw.length;
      entries.delete(oldest);
    }
  }
  return {put,get:key=>entries.get(key),info:()=>({cacheEntries:entries.size,cacheBytes:used})};
}
// A preset DEFLATE dictionary can reference multiple unchanged byte ranges,
// including after insertions. The final JSON is bounded and checked before use.
function encodeResult(previous,base,result){
  if(!base||!previous||base!==previous.digest||!cacheable(result))return result;
  const raw=Buffer.from(JSON.stringify(result)),digest=hash(raw);
  if(digest===base)return {_b512:'same'};
  const delta={_b512:'delta',digest,data:deflateRawSync(raw,{dictionary:previous.raw}).toString('base64url')};
  if(bytes(delta)>limit||packed(delta)>=packed(result))return result;
  return delta;
}
function decodeResult(previous,result){
  if(!result||!Object.hasOwn(result,'_b512'))return result;
  if(!previous)throw invalid();
  if(result._b512==='same')return JSON.parse(previous.raw.toString('utf8'));
  if(result._b512!=='delta'||typeof result.data!=='string')throw invalid();
  try{
    const raw=inflateRawSync(Buffer.from(result.data,'base64url'),{dictionary:previous.raw,maxOutputLength:limit});
    if(hash(raw)!==result.digest)throw invalid();
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
    if(!cacheable(value))throw invalid();
    return value;
  }catch{throw invalid()}
}
function createMeter(){
  const stats={frames:0,bytes:0,queries:0,batches:0,roundTripsSaved:0,cacheHits:0,deltas:0,
    jsonBytesSaved:0,estimatedPayloadBytesSaved:0};
  return {
    write(line){stats.frames++;stats.bytes+=Buffer.byteLength(line)},
    snapshot(){return {...stats}},
    record(q,receipt,result){
      if(q.name==='transfer_stats')return;
      stats.queries++;
      if(q.name==='batch_query'&&receipt.status==='ok'){
        stats.batches++;
        const delivered=result.results.filter(row=>!row.retrySeparately).length;
        stats.roundTripsSaved+=Math.max(0,delivered-1);
      }
      if(!q.base)return;
      const {base,...plain}=q;
      const encoded=receipt.result?._b512;
      if(encoded==='same')stats.cacheHits++;
      if(encoded==='delta')stats.deltas++;
      const full=encoded?{...receipt,result}:receipt;
      stats.jsonBytesSaved+=bytes(full)-bytes(receipt);
      stats.estimatedPayloadBytesSaved+=packed(full)-packed(receipt)-(packed(q)-packed(plain));
    }
  };
}
async function runBatch(requests,run,signal){
  let next=0;
  const results=new Array(requests.length);
  async function worker(){
    while(next<requests.length){
      signal.throwIfAborted();
      const i=next++,entry=requests[i];
      results[i]=await run(entry.name,entry.arguments??{});
    }
  }
  await Promise.all(Array.from({length:Math.min(3,requests.length)},worker));
  // Leave room for explicit truncation notices for the remaining items.
  let room=29000;
  for(const [i,row] of results.entries()){
    const n=bytes(row)+1;
    if(n<=room){room-=n;continue}
    results[i]={name:requests[i].name,ok:false,retrySeparately:true,error:'Слишком большой ответ для пакета. Запроси отдельно.'};
  }
  return {results};
}
module.exports={cacheKey,makeCache,encodeResult,decodeResult,createMeter,runBatch};
