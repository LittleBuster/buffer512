'use strict';
const {transferTimeout}=require('./protocol.cjs');
// Electron owns the system clipboard. Reads occur only during explicit operations.
function makeNativeClipboard(emit,backend,timeout=3000) {
  let index=0;
  const requests=new Map(),reads=new Set();
  // An in-flight clipboard read has no cancel handle. Count even abandoned
  // requests until their callback arrives, without retaining their promises.
  const maxReads=3;
  function operation(clipboard,options,signal,onDelay,limit=timeout*3){
    const read=clipboard==='read';
    return new Promise((resolve,reject)=>{
      signal?.throwIfAborted();
      if(read&&reads.size>=maxReads)
        return reject(transferTimeout('Буфер обмена не ответил на предыдущие запросы чтения. Проверь окно Ubuntu.'));
      // Only a live MCP transfer supplies a signal. Other clipboard users
      // (including the last STOP check before a write) keep a single attempt.
      const budget=signal?limit:timeout;
      // Retry reads early, then give the last callback the remaining budget.
      // A longer deadline must not create more outstanding clipboard requests.
      let id,timer,elapsed=0,delayEvent;
      function finish(error,value){
        clearTimeout(timer);
        requests.delete(id);
        signal?.removeEventListener('abort',cancel);
        delayEvent?.finish(error?signal?.aborted?'cancelled':'error':'done');
        if(error)reject(error);
        else resolve(value);
      }
      function cancel(){finish(signal.reason)}
      function receive(msg){
        if(!msg.ok)return finish(Error('Нет доступа к буферу обмена.'));
        if(options.expected!==undefined)return finish(null,msg.written===true);
        finish(null,read&&typeof msg.text==='string'&&Buffer.byteLength(msg.text)<=options.limit?msg.text:'');
      }
      function arm(){
        const remaining=budget-elapsed;
        const wait=elapsed>=2*timeout?remaining:Math.min(timeout,remaining);
        timer=setTimeout(()=>expire(wait),wait);
      }
      function request(){
        id=++index;
        if(read)reads.add(id);
        requests.set(id,receive);
        arm();
        try{emit({id,clipboard,...options})}
        catch(error){reads.delete(id);finish(error)}
      }
      function expire(wait){
        elapsed+=wait;
        if(elapsed>=budget){
          const action=read?'чтении':'записи';
          return finish(transferTimeout('Буфер обмена не ответил при '+action+' за '+budget/1000+' с.'));
        }
        if(elapsed===timeout)delayEvent=onDelay?.(clipboard);
        if(read&&reads.size<maxReads){
          requests.delete(id);
          request();
        }else{
          // A write may already be visible to the peer. Keep waiting for
          // this ID: reissuing it could overwrite the next protocol frame.
          arm();
        }
      }
      signal?.addEventListener('abort',cancel,{once:true});
      request();
    });
  }
  return {backend,read:(limit,signal,onDelay,budget)=>operation('read',{limit},signal,onDelay,budget),
    write:(text,signal,onDelay,budget)=>operation('write',{text},signal,onDelay,budget),
    writeIfCurrent:(expected,text,signal,onDelay,budget)=>operation('write',{expected,text},signal,onDelay,budget),
    respond(msg){
      reads.delete(msg.id);
      requests.get(msg.id)?.(msg);
    }};
}
module.exports={makeNativeClipboard};
