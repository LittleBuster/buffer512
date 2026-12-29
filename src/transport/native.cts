import type {ActivityEvent} from '../mcp/mcp-activity.cjs';
import type {Board,DelayNotice} from './transport.cjs';
import {transferTimeout} from './protocol.cjs';

type Read = {clipboard:'read';limit:number};
type Write = {clipboard:'write';text:string;expected?:string};
export type ClipboardRequest = {id:number} & (Read | Write);
export interface ClipboardReply {id:number;clipboard:'reply';ok:boolean;text?:string;written?:boolean}
// Electron owns the system clipboard. Reads occur only during explicit operations.
function makeNativeClipboard(emit:(message:ClipboardRequest)=>void,backend:string,timeout=3000):
    Required<Board>&{respond(message:ClipboardReply):void} {
  let index=0;
  const requests=new Map<number,(reply:ClipboardReply)=>void>(),reads=new Set<number>();
  // An in-flight clipboard read has no cancel handle. Count even abandoned
  // requests until their callback arrives, without retaining their promises.
  const maxReads=3;
  function operation(options:Read,signal?:AbortSignal,onDelay?:DelayNotice,limit?:number):Promise<string>;
  function operation(options:Write & {expected:string},signal?:AbortSignal,onDelay?:DelayNotice,limit?:number):Promise<boolean>;
  function operation(options:Write,signal?:AbortSignal,onDelay?:DelayNotice,limit?:number):Promise<void>;
  function operation(options:Read|Write,
      signal?:AbortSignal,onDelay?:DelayNotice,limit=timeout*3):Promise<string|boolean|void>{
    const read=options.clipboard==='read';
    return new Promise((resolve,reject)=>{
      signal?.throwIfAborted();
      if(read&&reads.size>=maxReads)
        return reject(transferTimeout('Буфер обмена не ответил на предыдущие запросы чтения. Проверь окно Ubuntu.'));
      // Only a live MCP transfer supplies a signal. Other clipboard users
      // (including the last STOP check before a write) keep a single attempt.
      const budget=signal?limit:timeout;
      // Retry reads early, then give the last callback the remaining budget.
      // A longer deadline must not create more outstanding clipboard requests.
      let id:number,timer:NodeJS.Timeout,elapsed=0,delayEvent:ActivityEvent|undefined;
      function finish(error:unknown,value?:string|boolean){
        clearTimeout(timer);
        requests.delete(id);
        signal?.removeEventListener('abort',cancel);
        delayEvent?.finish(error?signal?.aborted?'cancelled':'error':'done',error);
        if(error)reject(error);
        else resolve(value);
      }
      function cancel(){finish(signal?.reason)}
      function receive(msg:ClipboardReply){
        if(!msg.ok)return finish(Error('Нет доступа к буферу обмена.'));
        if(!read)return finish(null,options.expected===undefined?undefined:msg.written===true);
        finish(null,typeof msg.text==='string'&&Buffer.byteLength(msg.text)<=options.limit?msg.text:'');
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
        try{emit({id,...options})}
        catch(error){reads.delete(id);finish(error)}
      }
      function expire(wait:number){
        elapsed+=wait;
        if(elapsed>=budget){
          const action=read?'чтении':'записи';
          return finish(transferTimeout('Буфер обмена не ответил при '+action+' за '+budget/1000+' с.'));
        }
        if(elapsed===timeout)delayEvent=onDelay?.(options.clipboard);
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
  return {backend,read:(limit,signal,onDelay,budget)=>operation({clipboard:'read',limit},signal,onDelay,budget),
    write:(text,signal,onDelay,budget)=>operation({clipboard:'write',text},signal,onDelay,budget),
    writeIfCurrent:(expected,text,signal,onDelay,budget)=>operation({clipboard:'write',expected,text},signal,onDelay,budget),
    respond(msg){
      reads.delete(msg.id);
      requests.get(msg.id)?.(msg);
    }};
}
export {makeNativeClipboard};
