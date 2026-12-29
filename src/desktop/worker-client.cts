import type {Board} from '../transport/transport.cjs';
import type {ClipboardReply,ClipboardRequest} from '../transport/native.cjs';
import type {GuestRequest,ProjectReply} from './guest.cjs';
import {Worker} from 'node:worker_threads';
import {join} from 'node:path';

export interface GuestConfig {home:string;config?:string;version:string;logRoot?:string}
export type GuestMessage=ClipboardRequest|{id:number;clipboard?:never}&(
  {failed:true;result?:never}|{failed?:never;result:ProjectReply|null});
type Command={shutdown:true;request:null}|{shutdown:false;request:GuestRequest};
export type WorkerMessage=ClipboardReply|{id:number;clipboard?:never}&Command;

function createWorker(board:Required<Board>,workerData:GuestConfig,onFailure:(error:unknown)=>void){
  const worker=new Worker(join(__dirname,'worker.cjs'),{workerData});
  const calls=new Map<number,{resolve:(value:ProjectReply|null)=>void;reject:(error:unknown)=>void}>();
  let serial=0,closing=false,failed=false;
  function failure(error:unknown){
    if(failed)return;
    failed=true;
    for(const call of calls.values())call.reject(error);
    calls.clear();
    if(!closing)onFailure(error);
  }
  worker.on('error',failure);
  worker.on('exit',()=>failure(Error('Процесс проекта завершён.')));
  worker.on('message',async (msg:GuestMessage)=>{
    const {id,clipboard}=msg;
    if(clipboard){
      const answer:ClipboardReply={id,clipboard:'reply',ok:false};
      try{
        if(clipboard==='read')answer.text=await board.read(msg.limit);
        else if(clipboard==='write'&&msg.expected!==undefined)
          answer.written=await board.writeIfCurrent(msg.expected,msg.text);
        else if(clipboard==='write')await board.write(msg.text);
        else throw Error('Unknown clipboard operation');
        answer.ok=true;
      }catch{/* Return a generic failure, never clipboard contents or OS error details. */}
      worker.postMessage(answer satisfies WorkerMessage);
      return;
    }
    const call=calls.get(id);
    if(!call)return;
    calls.delete(id);
    if(msg.failed)call.reject(Error('Ошибка обработки запроса.'));
    else call.resolve(msg.result);
  });
  function send(command:Command){
    return new Promise<ProjectReply|null>((resolve,reject)=>{
      if(failed||closing&&!command.shutdown)throw Error('Процесс проекта закрыт.');
      const id=++serial;
      worker.postMessage({id,...command} satisfies WorkerMessage);
      calls.set(id,{resolve,reject});
    });
  }
  async function handle(request:GuestRequest):Promise<ProjectReply>{
    if(!request)throw Error('Нужен запрос проекта.');
    const reply=await send({shutdown:false,request});
    if(!reply||reply.seq!==request.seq)throw Error('Не совпал номер ответа проекта.');
    return reply;
  }
  async function close(){
    if(closing)return;
    closing=true;
    let timer:NodeJS.Timeout|undefined;
    try{
      await Promise.race([send({shutdown:true,request:null}),new Promise(resolve=>{timer=setTimeout(resolve,5000)})]);
    }finally{
      clearTimeout(timer);
      await worker.terminate();
    }
  }
  return {handle,close};
}
export {createWorker};
