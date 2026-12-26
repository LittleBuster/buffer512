'use strict';
// GTK owns the system clipboard. Reads occur only during explicit operations.
function makeNativeClipboard(emit,backend,timeout=3000) {
  let index=0;
  const requests=new Map(),reads=new Set();
  // gtk_clipboard_request_text has no cancel handle. Count even abandoned
  // requests until their callback arrives, without retaining their promises.
  const maxReads=3;
  function operation(clipboard,options,signal,onDelay){
    const read=clipboard==='read';
    return new Promise((resolve,reject)=>{
      signal?.throwIfAborted();
      if(read&&reads.size>=maxReads)
        return reject(Error('Буфер обмена не ответил на предыдущие запросы чтения. Проверь окно Ubuntu.'));
      // Only a live MCP transfer supplies a signal. Other clipboard users
      // (including the last STOP check before a write) keep a single attempt.
      const periods=signal?3:1;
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
        finish(null,read&&typeof msg.text==='string'&&Buffer.byteLength(msg.text)<=options.limit?msg.text:'');
      }
      function request(){
        id=++index;
        if(read)reads.add(id);
        requests.set(id,receive);
        timer=setTimeout(expire,timeout);
        try{emit({id,clipboard,...options})}
        catch(error){reads.delete(id);finish(error)}
      }
      function expire(){
        if(++elapsed>=periods){
          const action=read?'чтении':'записи';
          return finish(Error('Буфер обмена не ответил при '+action+' за '+timeout*periods/1000+' с.'));
        }
        if(elapsed===1)delayEvent=onDelay?.(clipboard);
        if(read&&reads.size<maxReads){
          requests.delete(id);
          request();
        }else{
          // A write may already be visible to the peer. Keep waiting for
          // this ID: reissuing it could overwrite the next protocol frame.
          timer=setTimeout(expire,timeout);
        }
      }
      signal?.addEventListener('abort',cancel,{once:true});
      request();
    });
  }
  return {backend,read:(limit,signal,onDelay)=>operation('read',{limit},signal,onDelay),
    write:(text,signal,onDelay)=>operation('write',{text},signal,onDelay),
    respond(msg){
      reads.delete(msg.id);
      requests.get(msg.id)?.(msg);
    }};
}
module.exports={makeNativeClipboard};
