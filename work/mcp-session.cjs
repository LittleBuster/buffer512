'use strict';
const {randomBytes}=require('node:crypto');
const {setTimeout:pause}=require('node:timers/promises');
const {createGuest,createClient,exchange,stop,decode,mcpTimeout}=require('./mcp-link.cjs');
const {validate,sessionTools,sessionChanges}=require('./mcp-tools.cjs');
const {hasResult}=require('./dev-tools.cjs');
const {maxMessageBytes}=require('./text-capacity.cjs');
const {prepareSnapshot,validateSnapshot,querySnapshot}=require('./project.cjs');
const {createActivity,describe}=require('./mcp-activity.cjs');
const {createChangeGuest,sendChange,isChange}=require('./mcp-change.cjs');
const {createEditGuest,createEditClient}=require('./mcp-edits.cjs');

const token=()=>randomBytes(12).toString('base64url');
const validNonce=s=>typeof s==='string'&&/^[-_A-Za-z0-9]{16}$/.test(s);
const validVersion=s=>typeof s==='string'&&/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(s);
const mismatch=()=>Error('Ответ не соответствует приглашению. Начни обмен заново.');
const invitation=(op,id)=>'B512 '+(op==='check'?'CHECK':'SHARE')+' '+id;
const starts=['mcpPrepare','mcpPrepareSaved','mcpProbe'];
const base=(phase,message)=>({phase,message,request:'',preview:'',saved:false,progress:0});

// Local editor actions are the only way to prepare files and to publish a preview.
// A challenge cannot choose paths, change persistence, or request another read.
function createSessionGuest(board,options){
  const {version,store,timing={},prepare=prepareSnapshot,activity=createActivity()}=options;
  const single=createGuest(board,{...options,activity});
  const changes=createChangeGuest(board,{...options,activity});
  const edits=createEditGuest(board,{...options,activity});
  let current,state,mode='single';
  function finish(ctx,phase,message,saved=false){
    if(current!==ctx)return;
    clearTimeout(ctx.timer);
    ctx.event?.finish(phase==='done'?'done':phase==='idle'?'cancelled':'error');
    current=null;
    state={...base(phase,message),saved,progress:phase==='done'?1:0};
  }
  function launch(ctx,work){
    ctx.task=work().catch(async e=>{
      if(current!==ctx||ctx.signal.aborted)return;
      if(ctx.invitation&&!ctx.received)await stop(ctx);
      finish(ctx,'error',e.message);
    });
  }
  function invite(ctx){
    clearTimeout(ctx.timer);
    const check=ctx.op==='check';
    ctx.event=activity.begin(check?'Проверка связи с Mac':'Передача снимка на Mac');
    state=check?base('probing','Вызови check_connection в Codex на Mac.'):
      base('inviting','На Mac вызови open_project в Codex. Не меняй буфер до завершения.');
    ctx.id=token();
    ctx.invitation=invitation(ctx.op,ctx.id);
    launch(ctx,async()=>{
      await board.write(ctx.invitation);
      const hello=decode(await exchange(ctx,'H512'),['op','nonce'],512);
      if(hello.op!==ctx.op||!validNonce(hello.nonce))throw mismatch();
      ctx.connected=true;
      const {nonce}=hello;
      const payload={v:1,op:ctx.op,nonce,version};
      if(!check)Object.assign(payload,{files:ctx.files,saved:ctx.saved});
      if(!check)state=base('sending','Передаю проверенный снимок на Mac…');
      ctx.progress=p=>{if(current===ctx)state.progress=p};
      await exchange(ctx,'J512',JSON.stringify(payload));
      ctx.progress=null;
      if(current!==ctx)return;
      state.message='Ожидаю подтверждение от Mac…';
      const ack=decode(await exchange(ctx,'K512'),['nonce','ok','stored'],512);
      ctx.received=true;
      if(ack.nonce!==nonce||typeof ack.ok!=='boolean'||typeof ack.stored!=='boolean')throw mismatch();
      if(!ack.ok)throw Error('Mac не принял снимок. Проверь сообщение в Codex.');
      if(ack.stored!==ctx.saved)throw mismatch();
      finish(ctx,'done',check?'Buffer512 на Mac ответил. Связь работает в обе стороны.':
        ctx.saved?'Зашифрованный снимок сохранён на Mac.':'Снимок открыт в памяти MCP на Mac до закрытия проекта или выхода из MCP.',ctx.saved);
    });
  }
  function start(action,root){
    mode='project';
    const controller=new AbortController();
    const ctx=current={board,store,platform:'linux',timing,controller,signal:controller.signal,
      saved:action==='mcpPrepareSaved',op:action==='mcpProbe'?'check':'share'};
    if(ctx.op==='check')return invite(ctx);
    state=base('loading','Собираю исходники для просмотра…');
    ctx.event=activity.begin('Подготовка снимка проекта');
    launch(ctx,async()=>{
      const files=await prepare(root);
      if(current!==ctx)return;
      validateSnapshot(files);
      ctx.files=files;
      const bytes=Buffer.byteLength(JSON.stringify(files));
      const preview=files.map(([path,text])=>'──── '+path+' ────\n'+text).join('\n\n');
      state={...base('review','Проверь список и содержимое. Отправляй только разрешённый код.'),
        preview,saved:ctx.saved,request:files.length+' файл(ов) · '+bytes.toLocaleString('ru-RU')+' Б'};
      ctx.event.finish();
      ctx.event=activity.begin('Просмотр снимка · файлов '+files.length);
      ctx.timer=setTimeout(()=>finish(ctx,'error','Время просмотра истекло. Подготовь снимок заново.'),
        timing.snapshotReview??600000);
      ctx.timer.unref?.();
    });
  }
  async function handle(msg){
    const {action,seq,text}=msg;
    if(action==='mcpClearLog')activity.clear();
    if(!current&&!single.busy()&&!changes.busy()&&!edits.busy()){
      if(starts.includes(action))start(action,text);
      if(action==='mcpListen')mode='single';
      if(action==='mcpListenChange')mode='change';
      if(action==='mcpStartEdits')mode='edits';
    }
    if(mode==='edits')return {seq,mcp:{...await edits.handle(msg),log:activity.list()}};
    if(mode==='change')return {seq,mcp:{...await changes.handle(msg),log:activity.list()}};
    if(mode==='single'){
      const reply=await single.handle(msg);
      return {seq,mcp:{...reply.mcp,log:activity.list()}};
    }
    const ctx=current;
    if(action==='mcpCancel'){
      if(ctx){
        ctx.controller.abort();
        finish(ctx,'idle','Сессия закрыта.');
        await ctx.task;
        if(ctx.invitation)await stop(ctx);
      }else state=base('idle','Выбери папку проекта.');
    }else if(ctx&&action==='mcpShare'&&state.phase==='review'){
      ctx.event.finish();
      invite(ctx);
    }
    return {seq,mcp:{...state,log:activity.list()}};
  }
  return {handle,busy:()=>!!current||single.busy()||changes.busy()||edits.busy()};
}

function createSessionClient(board,options={}){
  const {timing={},store,vault,viewer=async()=>'unknown',activity=createActivity()}=options;
  const single=createClient(board,options);
  const edits=createEditClient(board,options);
  // Keep hadSaved set if another client removes the saved snapshot. A read
  // must not silently switch to the clipboard after that external deletion.
  let live,lastContact,hadSaved=false;
  async function snapshot(){
    if(live)return live;
    const saved=await vault?.load();
    if(!saved)return;
    if(saved.v!==1||!Number.isSafeInteger(saved.created)||saved.created<1)throw mismatch();
    validateSnapshot(saved.files);
    hadSaved=true;
    return saved;
  }
  function contact(version){
    lastContact='Buffer512 '+version+' · '+new Date().toISOString();
  }
  async function recognize(ctx,report){
    if(board.backend==='missing')throw Error('На Mac нет доступа к буферу обмена.');
    const check=ctx.op==='check';
    const pattern=check?/^B512 CHECK ([-_A-Za-z0-9]{16})$/:/^B512 SHARE ([-_A-Za-z0-9]{16})$/;
    const hint=check?'На Ubuntu нажми «MCP → Проверить связь».':
      'На Ubuntu выбери «Сессия проекта» и нажми «Поделиться снимком».';
    report(hint);
    const until=Date.now()+(timing.invite??(check?mcpTimeout:45000));
    do{
      ctx.signal.throwIfAborted();
      const m=pattern.exec((await board.read(512)).trim());
      if(m){ctx.id=m[1];return}
      await pause(timing.invitePoll??150,undefined,{signal:ctx.signal});
    }while(Date.now()<until);
    throw Error('Приглашение не получено. '+hint+' Проверь синхронизацию буфера.');
  }
  async function accept(op,abort,report){
    // Leave time for the handshake and final receipt after a late invitation.
    const timeout=timing.total??(op==='check'?mcpTimeout+35000:null);
    const signal=timeout===null?abort:AbortSignal.any([abort,AbortSignal.timeout(timeout)]);
    const ctx={board,store,platform:'darwin',timing,op,signal};
    const nonce=token();
    const receipt=(ok,stored=false)=>exchange(ctx,'K512',JSON.stringify({v:1,nonce,ok,stored}));
    try{
      await recognize(ctx,report);
      ctx.connected=true;
      await exchange(ctx,'H512',JSON.stringify({v:1,op,nonce}));
      const check=op==='check';
      report(check?'Ожидаю ответ приложения Ubuntu…':'Принимаю снимок проекта…');
      const fields=['op','nonce','version'];
      if(!check)fields.push('saved','files');
      const reply=decode(await exchange(ctx,'J512'),fields,check?512:maxMessageBytes);
      if(reply.op!==op||reply.nonce!==nonce||!validVersion(reply.version))throw mismatch();
      contact(reply.version);
      if(check){
        await receipt(true);
        return 'Ubuntu ответила · '+lastContact+'. Связь через общий буфер подтверждена.';
      }
      const {files,saved}=reply;
      try{
        if(typeof saved!=='boolean')throw mismatch();
        validateSnapshot(files);
        const created=Date.now();
        signal.throwIfAborted();
        if(saved){
          if(!vault)throw Error('Для сохранения запусти MCP из приложения на Mac.');
          await vault.save({v:1,created,files},signal);
          live=undefined;
        }else{
          if(await vault?.load())throw Error('Сначала закрой сохранённый проект командой close_project или включи «Запомнить проект» на Ubuntu.');
          signal.throwIfAborted();
          live={files,created};
        }
        hadSaved=saved;
      }catch(e){
        // A completed negative receipt is terminal. STOP would overwrite its
        // final frame before the other side can display the actual reason.
        if(!signal.aborted)await receipt(false).then(()=>{ctx.connected=false}).catch(()=>{});
        throw e;
      }
      let warning='';
      try{await receipt(true,saved)}
      catch{warning=' Ubuntu могла не получить подтверждение. Проверь состояние сессии.'}
      return 'Снимок принят · файлов '+files.length+(saved?' · сохранён на Mac.':' · в памяти до закрытия проекта или выхода из MCP.')+
        ' Чтение и поиск локальные. Для изменений повтори передачу.'+warning;
    }catch(e){
      if(signal.aborted){
        await stop(ctx);
        throw Error(abort.aborted?'Запрос отменён.':'Время обмена истекло.');
      }
      if(ctx.id)await stop(ctx);
      throw e;
    }
  }

  return async function call(name,args,abort,report=()=>{}){
    const event=activity.begin(describe(name));
    try{
      const probe=edits.suspend();
      if(probe)await probe;
      if(abort.aborted)throw Error('Запрос отменён.');
      const sessionTool=sessionTools.some(t=>t.name===name);
      let result;
      if(name==='start_edit_session'||name==='end_edit_session'||hasResult(name)||sessionChanges.some(t=>t.name===name)||
          (isChange(name)&&(edits.active()||options.sessionEditsOnly))){
        result=await edits.call(name,args,abort,report,event);
      }else if(isChange(name)){
        result=await sendChange(board,options,name,args,abort,report,event);
      }else if(sessionTool){
        if(!args||Object.getPrototypeOf(args)!==Object.prototype||Object.keys(args).length)
          throw Error('Команда не принимает параметры.');
        if(name==='project_status'){
          const status=await viewer();
          const local=status==='detected'?'обнаружен':status==='not_seen'?'не обнаружен':'не удалось проверить';
          const current=await snapshot();
          const details=current?('Снимок · файлов '+current.files.length+' · '+new Date(current.created).toISOString()+
            (current===live?' · в памяти MCP':' · сохранён на Mac')):'Активного снимка нет.';
          result='Remote Viewer на Mac · '+local+'. Последний ответ Ubuntu в этом процессе · '+
            (lastContact||'пока нет')+'. Для проверки сейчас используй check_connection.\n'+details+'\n'+edits.status();
        }else if(name==='close_project'){
          if(vault)await vault.forget();
          hadSaved=false;
          live=undefined;
          result='Снимок закрыт. Сохранённая копия на Mac удалена. Исходники на Ubuntu не изменены.';
        }else result=await accept(name==='check_connection'?'check':'share',abort,report);
      }else{
        validate(name,args);
        const current=await snapshot();
        abort.throwIfAborted();
        if(!current&&options.snapshotOnly)throw Error('Включён режим «Только снимок». Открой проект через open_project.');
        if(!current&&hadSaved)throw Error('Снимок закрыт. Прими новый через open_project или перейди к разовым запросам через close_project.');
        event.rename((current?'Снимок · ':'Ubuntu · ')+describe(name,args));
        result=current?querySnapshot(current.files,name,args):await single(name,args,abort,report);
      }
      event.finish();
      return result;
    }catch(e){
      event.finish(abort.aborted||/отменён|отклонил/.test(e.message)?'cancelled':'error');
      throw e;
    }finally{edits.resume()}
  };
}
module.exports={createSessionGuest,createSessionClient};
