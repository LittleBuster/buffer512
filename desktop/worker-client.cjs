'use strict';
const {Worker}=require('node:worker_threads');
const {join}=require('node:path');
function createWorker(board,workerData,onFailure){
  const worker=new Worker(join(__dirname,'worker.cjs'),{workerData});
  const calls=new Map();
  let serial=0,closing=false,failed=false;
  function failure(error){
    if(failed)return;
    failed=true;
    for(const call of calls.values())call.reject(error);
    calls.clear();
    if(!closing)onFailure(error);
  }
  worker.on('error',failure);
  worker.on('exit',()=>failure(Error('Процесс проекта завершён.')));
  worker.on('message',async msg=>{
    const {id,clipboard}=msg;
    if(clipboard){
      const answer={id,clipboard:'reply',ok:false};
      try{
        if(clipboard==='read')answer.text=await board.read(msg.limit);
        else if(clipboard==='write'&&msg.expected!==undefined)
          answer.written=await board.writeIfCurrent(msg.expected,msg.text);
        else if(clipboard==='write')await board.write(msg.text);
        else throw Error('Unknown clipboard operation');
        answer.ok=true;
      }catch{/* Return a generic failure, never clipboard contents or OS error details. */}
      worker.postMessage(answer);
      return;
    }
    const call=calls.get(id);
    if(!call)return;
    calls.delete(id);
    if(msg.failed)call.reject(Error('Ошибка обработки запроса.'));
    else call.resolve(msg.result);
  });
  function send(request,shutdown=false){
    return new Promise((resolve,reject)=>{
      if(failed||closing&&!shutdown)throw Error('Процесс проекта закрыт.');
      const id=++serial;
      worker.postMessage({id,request,shutdown});
      calls.set(id,{resolve,reject});
    });
  }
  return {handle:send,async close(){
    if(closing)return;
    closing=true;
    let timer;
    try{
      await Promise.race([send(null,true),new Promise(resolve=>{timer=setTimeout(resolve,5000)})]);
    }finally{
      clearTimeout(timer);
      await worker.terminate();
    }
  }};
}
module.exports={createWorker};
