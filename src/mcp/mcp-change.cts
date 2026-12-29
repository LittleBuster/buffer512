// A separate one-shot invitation is required even if a snapshot is open.
// The return channel carries one fixed status and a correlation nonce, never
// file contents, a preview, local error strings or the selected directory.
import {randomBytes} from 'node:crypto';
import {maxMessageBytes as LIMIT} from '../shared/text-capacity.cjs';
import {setTimeout as pause} from 'node:timers/promises';
import {validateChange,changeTools} from './mcp-tools.cjs';
import {exchange,stop,decode} from './mcp-link.cjs';
import type {Board} from '../transport/transport.cjs';
import type {ActivityEvent} from './mcp-activity.cjs';
import type {ActiveGuestOptions,Args,Connection,GuestConnection,GuestMessage,Panel,Phase,Report,SessionOptions} from './mcp-types.cjs';

type Plan=Awaited<ReturnType<ActiveGuestOptions['prepareChange']>>;
interface ChangeContext extends GuestConnection {
  event:ActivityEvent;
  invitation:string;
  nonce?:string;
  plan?:Plan;
  summary?:string;
  committing?:boolean;
}
const token=()=>randomBytes(12).toString('base64url');
const isChange=(name:string)=>changeTools.some(t=>t.name===name);
const isArgs=(value:unknown):value is Args=>!!value&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype;
const statuses={
  applied:'Изменение применено на Ubuntu. Для чтения изменений обнови снимок проекта.',
  declined:'Пользователь отклонил изменение на Ubuntu.',
  rejected:'Изменение не удалось подготовить. Проверь путь и содержимое на Ubuntu.',
  failed:'Ubuntu не смогла завершить изменение. Проверь проект перед повтором.',
  expired:'Время подтверждения истекло. Изменение не применено.'
};
type Status=keyof typeof statuses;
const isStatus=(value:unknown):value is Status=>typeof value==='string'&&Object.hasOwn(statuses,value);
const uncertain='Подтверждение не получено. Проверь состояние файла на Ubuntu перед повтором.';
async function sendChange(board:Board,{store,timing={}}:SessionOptions,name:string,args:Args,
  abort:AbortSignal,report:Report,event:ActivityEvent){
  if(!isChange(name))throw Error('Операция недоступна в разовом режиме.');
  const summary=validateChange(name,args);
  event.rename(summary);
  const nonce=token();
  const data=JSON.stringify({v:1,nonce,name,args});
  if(Buffer.byteLength(data)>LIMIT)throw Error('Недостаточно памяти для передачи запроса. Раздели изменения на части.');
  if(board.backend==='missing')throw Error('Нет доступа к буферу обмена.');
  const signal=timing.total===undefined?abort:AbortSignal.any([abort,AbortSignal.timeout(timing.total)]);
  const ctx:Connection={id:'',board,store,timing,signal,platform:'darwin',op:'change'};
  const hint='На Ubuntu открой MCP, выбери папку и нажми «Принять правку».';
  report(hint);
  const until=Date.now()+(timing.invite??45000);
  try{
    do{
      signal.throwIfAborted();
      const m=/^B512 CHANGE ([-_A-Za-z0-9]{16})$/.exec((await board.read(512)).trim());
      if(m){ctx.id=m[1];break}
      await pause(timing.invitePoll??180,undefined,{signal});
    }while(Date.now()<until);
    if(!ctx.id)throw Error(hint);
    ctx.connected=true;
    await exchange(ctx,'W512',data);
    report('Сверь правку на Ubuntu и нажми «Применить» или «Отклонить».');
    let receipt;
    try{receipt=decode(await exchange(ctx,'R512'),['nonce','status'],512)}
    catch{throw Error(uncertain)}
    const {status}=receipt;
    if(receipt.nonce!==nonce||!isStatus(status))throw Error(uncertain);
    if(status!=='applied')throw Error(statuses[status]);
    return statuses.applied;
  }catch(e){
    if(signal.aborted){
      await stop(ctx);
      throw Error(ctx.connected?uncertain:'Запрос отменён.');
    }
    throw e;
  }
}

function createChangeGuest(board:Board,{store,timing={},prepareChange,activity}:ActiveGuestOptions){
  let active:ChangeContext|undefined,state:Panel;
  const set=(phase:Phase,message:string,extra:Partial<Panel>={})=>{state={phase,message,preview:'',request:'',progress:0,...extra}};
  function finish(ctx:ChangeContext,phase:Phase,message:string){
    if(active!==ctx)return;
    clearTimeout(ctx.timer);
    ctx.event.finish(phase==='done'?'done':phase==='idle'?'cancelled':'error',message);
    active=undefined;
    set(phase,message);
  }
  async function answer(ctx:ChangeContext,status:Status,message:string){
    if(active!==ctx)return;
    clearTimeout(ctx.timer);
    ctx.plan=undefined;
    ctx.event.finish(status==='applied'?'done':status==='declined'?'cancelled':'error',message);
    ctx.event=activity.begin('Отправка статуса правки');
    set('sending',status==='applied'?'Правка на диске. Передаю статус…':'Передаю статус без содержимого файлов…');
    try{
      await exchange(ctx,'R512',JSON.stringify({v:1,nonce:ctx.nonce,status}));
      finish(ctx,['applied','declined'].includes(status)?'done':'error',message);
    }catch{finish(ctx,'error',message+' Статус не доставлен.')}
  }
  async function listen(ctx:ChangeContext,root:string){
    try{
      await board.write(ctx.invitation);
      const {nonce,name,args}=decode(await exchange(ctx,'W512'),['nonce','name','args'],LIMIT);
      if(typeof nonce!=='string'||!/^[-_A-Za-z0-9]{16}$/.test(nonce))throw Error('Неверный номер запроса.');
      ctx.nonce=nonce;
      ctx.connected=true;
      if(typeof name!=='string'||!isChange(name))throw Error('Операция недоступна в разовом режиме.');
      if(!isArgs(args))throw Error('Некорректные параметры правки.');
      const request=validateChange(name,args);
      ctx.event.finish();
      ctx.event=activity.begin('Просмотр · '+request);
      set('loading','Проверяю путь и готовлю предпросмотр…');
      const plan=await prepareChange(root,name,args);
      if(ctx!==active)return;
      if(!plan?.preview||typeof plan.apply!=='function')throw Error('Нет предпросмотра правки.');
      ctx.plan=plan;
      ctx.summary=request;
      set('reviewChange','Сравни изменение с исходным файлом перед применением.',{request,preview:plan.preview});
      ctx.timer=setTimeout(()=>{
        if(ctx===active&&state.phase==='reviewChange')
          ctx.task=answer(ctx,'expired',statuses.expired);
      },timing.review??120000);
      ctx.timer.unref?.();
    }catch(e){
      if(ctx!==active||ctx.signal.aborted)return;
      const message=e instanceof Error?e.message:String(e);
      if(ctx.nonce)return answer(ctx,'rejected',message);
      await stop(ctx);
      finish(ctx,'error',message);
    }
  }
  async function apply(ctx:ChangeContext,plan:Plan,summary:string){
    clearTimeout(ctx.timer);
    ctx.event.finish();
    ctx.event=activity.begin(summary);
    set('loading','Применяю согласованное изменение…');
    ctx.plan=undefined;
    ctx.committing=true;
    let frame;
    try{frame=(await board.read(512)).trim()}catch{}
    if(frame==='B512 STOP '+ctx.id){
      finish(ctx,'idle','Правка отменена на другом компьютере.');
      return;
    }
    if(!ctx.lastAck||(frame!==ctx.lastAck&&frame!=='W512 F '+ctx.lastAck.split(' ')[2])){
      finish(ctx,'error','Буфер изменился. Правка не применена. Запроси её заново.');
      return;
    }
    try{await plan.apply()}
    catch(e){return answer(ctx,'failed',e instanceof Error?e.message:String(e))}
    return answer(ctx,'applied','Изменение применено на Ubuntu. Обнови снимок для чтения новой версии.');
  }
  async function handle({action,text}:GuestMessage){
    const ctx=active;
    if(action==='mcpListenChange'&&!ctx){
      if(typeof text!=='string'||!text.startsWith('/')||!prepareChange){
        activity.begin('Ожидание одной правки').finish('error','Выбери папку проекта на Ubuntu.');
        set('error','Выбери папку проекта на Ubuntu.');return state;
      }
      const controller=new AbortController(),id=token();
      active={id,board,store,timing,platform:'linux',op:'change',controller,signal:controller.signal,
        invitation:'B512 CHANGE '+id,event:activity.begin('Ожидание одной правки')};
      set('waiting','Ожидаю одну правку. Сначала покажу её для проверки.');
      active.task=listen(active,text);
    }else if(action==='mcpCancel'){
      if(ctx?.committing)await ctx.task;
      else if(ctx){
        finish(ctx,'idle','Правка отменена.');
        ctx.controller.abort();
        await ctx.task;
        await stop(ctx);
      }else set('idle','Выбери папку проекта.');
    }else if(ctx&&state.phase==='reviewChange'){
      if(action==='mcpApplyChange'&&ctx.plan&&ctx.summary)ctx.task=apply(ctx,ctx.plan,ctx.summary);
      if(action==='mcpDecline')ctx.task=answer(ctx,'declined',statuses.declined);
    }
    return state;
  }
  return {handle,busy:()=>!!active};
}
export {isChange,createChangeGuest,sendChange};
