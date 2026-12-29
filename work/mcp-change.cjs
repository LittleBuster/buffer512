'use strict';
// A separate one-shot invitation is required even if a snapshot is open.
// The return channel carries one fixed status and a correlation nonce, never
// file contents, a preview, local error strings or the selected directory.
const {randomBytes}=require('node:crypto');
const {maxMessageBytes:LIMIT}=require('./text-capacity.cjs');
const {setTimeout:pause}=require('node:timers/promises');
const {validateChange,changeTools}=require('./mcp-tools.cjs');
const {exchange,stop,decode}=require('./mcp-link.cjs');
const token=()=>randomBytes(12).toString('base64url');
const isChange=name=>changeTools.some(t=>t.name===name);
const statuses={
  applied:'Изменение применено на Ubuntu. Для чтения изменений обнови снимок проекта.',
  declined:'Пользователь отклонил изменение на Ubuntu.',
  rejected:'Изменение не удалось подготовить. Проверь путь и содержимое на Ubuntu.',
  failed:'Ubuntu не смогла завершить изменение. Проверь проект перед повтором.',
  expired:'Время подтверждения истекло. Изменение не применено.'
};
const uncertain='Подтверждение не получено. Проверь состояние файла на Ubuntu перед повтором.';
async function sendChange(board,{store,timing={}},name,args,abort,report,event){
  if(!isChange(name))throw Error('Операция недоступна в разовом режиме.');
  const summary=validateChange(name,args);
  event.rename(summary);
  const nonce=token();
  const data=JSON.stringify({v:1,nonce,name,args});
  if(Buffer.byteLength(data)>LIMIT)throw Error('Недостаточно памяти для передачи запроса. Раздели изменения на части.');
  if(board.backend==='missing')throw Error('Нет доступа к буферу обмена.');
  const signal=timing.total===undefined?abort:AbortSignal.any([abort,AbortSignal.timeout(timing.total)]);
  const ctx={board,store,timing,signal,platform:'darwin',op:'change'};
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
    if(receipt.nonce!==nonce||typeof status!=='string'||!Object.hasOwn(statuses,status))throw Error(uncertain);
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

function createChangeGuest(board,{store,timing={},prepareChange,activity}){
  let active,state;
  const set=(phase,message,extra={})=>{state={phase,message,preview:'',request:'',progress:0,...extra}};
  function finish(ctx,phase,message){
    if(active!==ctx)return;
    clearTimeout(ctx.timer);
    ctx.event.finish(phase==='done'?'done':phase==='idle'?'cancelled':'error');
    active=undefined;
    set(phase,message);
  }
  async function answer(ctx,status,message){
    if(active!==ctx)return;
    clearTimeout(ctx.timer);
    ctx.plan=undefined;
    ctx.event.finish(status==='applied'?'done':status==='declined'?'cancelled':'error');
    ctx.event=activity.begin('Отправка статуса правки');
    set('sending',status==='applied'?'Правка на диске. Передаю статус…':'Передаю статус без содержимого файлов…');
    try{
      await exchange(ctx,'R512',JSON.stringify({v:1,nonce:ctx.nonce,status}));
      finish(ctx,['applied','declined'].includes(status)?'done':'error',message);
    }catch{finish(ctx,'error',message+' Статус не доставлен.')}
  }
  async function listen(ctx,root){
    try{
      await board.write(ctx.invitation);
      const {nonce,name,args}=decode(await exchange(ctx,'W512'),['nonce','name','args'],LIMIT);
      if(typeof nonce!=='string'||!/^[-_A-Za-z0-9]{16}$/.test(nonce))throw Error('Неверный номер запроса.');
      ctx.nonce=nonce;
      ctx.connected=true;
      if(!isChange(name))throw Error('Операция недоступна в разовом режиме.');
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
      if(ctx.nonce)return answer(ctx,'rejected',e.message);
      await stop(ctx);
      finish(ctx,'error',e.message);
    }
  }
  async function apply(ctx){
    clearTimeout(ctx.timer);
    ctx.event.finish();
    ctx.event=activity.begin(ctx.summary);
    set('loading','Применяю согласованное изменение…');
    const plan=ctx.plan;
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
    catch(e){return answer(ctx,'failed',e.message)}
    return answer(ctx,'applied','Изменение применено на Ubuntu. Обнови снимок для чтения новой версии.');
  }
  async function handle({action,text}){
    const ctx=active;
    if(action==='mcpListenChange'&&!ctx){
      if(typeof text!=='string'||!text.startsWith('/')||!prepareChange){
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
      if(action==='mcpApplyChange')ctx.task=apply(ctx);
      if(action==='mcpDecline')ctx.task=answer(ctx,'declined',statuses.declined);
    }
    return state;
  }
  return {handle,busy:()=>!!active};
}
module.exports={isChange,createChangeGuest,sendChange};
