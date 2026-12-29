import {randomBytes} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {createGuest,createClient,exchange,stop,decode,mcpTimeout} from './mcp-link.cjs';
import {validate,sessionTools,sessionChanges} from './mcp-tools.cjs';
import {hasResult} from './dev-tools.cjs';
import {maxMessageBytes} from '../shared/text-capacity.cjs';
import {prepareSnapshot,validateSnapshot,querySnapshot} from '../project/project.cjs';
import {createActivity,describe} from './mcp-activity.cjs';
import {createChangeGuest,sendChange,isChange} from './mcp-change.cjs';
import {createEditGuest,createEditClient} from './mcp-edits.cjs';
import type {Board} from '../transport/transport.cjs';
import type {Snapshot} from '../project/project.cjs';
import type {Args,ClientOptions,Connection,GuestConnection,GuestMessage,GuestOptions,Panel,Phase,Report} from './mcp-types.cjs';

type SnapshotOp='share'|'check';
interface SnapshotContext extends GuestConnection {
  op:SnapshotOp;
  saved:boolean;
  files?:Snapshot;
  received?:boolean;
}
interface LiveSnapshot {
  files:Snapshot;
  created:number;
}

const token=()=>randomBytes(12).toString('base64url');
// Legacy guests require exactly {v,op,nonce} and a 16-character base64url
// nonce. Only a SHARE hello uses this marker. Its 12 random characters
// (72 bits) still correlate replies. This is not authentication. A legacy
// random nonce can match the marker with probability 1 in 2^24, in which
// case that host will reject a snapshot containing .cts or .mts as before.
const moduleSupportPrefix='TS1_';
const modulePath=/\.[cm]ts$/i;
const validNonce=(s:unknown):s is string=>typeof s==='string'&&/^[-_A-Za-z0-9]{16}$/.test(s);
const validVersion=(s:unknown):s is string=>typeof s==='string'&&/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(s);
const mismatch=()=>Error('Ответ не соответствует приглашению. Начни обмен заново.');
const invitation=(op:SnapshotOp,id:string)=>'B512 '+(op==='check'?'CHECK':'SHARE')+' '+id;
const starts=['mcpPrepare','mcpPrepareSaved','mcpProbe'];
const base=(phase:Phase,message:string):Panel=>({phase,message,request:'',preview:'',saved:false,progress:0});

// Local editor actions are the only way to prepare files and to publish a preview.
// A challenge cannot choose paths, change persistence, or request another read.
function createSessionGuest(board:Board,options:GuestOptions){
  const {version,store,timing={},prepare=prepareSnapshot,activity=createActivity()}=options;
  const single=createGuest(board,{...options,activity});
  const changes=createChangeGuest(board,{...options,activity});
  const edits=createEditGuest(board,{...options,activity});
  let current:SnapshotContext|null=null,state:Panel,mode:'single'|'change'|'edits'|'project'='single';
  function finish(ctx:SnapshotContext,phase:Phase,message:string,saved=false){
    if(current!==ctx)return;
    clearTimeout(ctx.timer);
    ctx.event?.finish(phase==='done'?'done':phase==='idle'?'cancelled':'error',message);
    current=null;
    state={...base(phase,message),saved,progress:phase==='done'?1:0};
  }
  function launch(ctx:SnapshotContext,work:()=>Promise<void>){
    ctx.task=work().catch(async (e:unknown)=>{
      if(current!==ctx||ctx.signal.aborted)return;
      if(ctx.invitation&&!ctx.received)await stop(ctx);
      finish(ctx,'error',e instanceof Error?e.message:String(e));
    });
  }
  function invite(ctx:SnapshotContext){
    clearTimeout(ctx.timer);
    const check=ctx.op==='check';
    ctx.event=activity.begin(check?'Проверка связи с Mac':'Передача снимка на Mac');
    state=check?base('probing','Вызови check_connection в Codex на Mac.'):
      base('inviting','На Mac вызови open_project в Codex. Не меняй буфер до завершения.');
    ctx.id=token();
    const frame=ctx.invitation=invitation(ctx.op,ctx.id);
    launch(ctx,async()=>{
      await board.write(frame);
      const hello=decode(await exchange(ctx,'H512'),['op','nonce'],512);
      if(hello.op!==ctx.op||!validNonce(hello.nonce))throw mismatch();
      ctx.connected=true;
      const {nonce}=hello;
      let files=ctx.files,warning='';
      if(!check){
        if(!files)throw mismatch();
        if(!nonce.startsWith(moduleSupportPrefix)&&files.some(([path])=>modulePath.test(path))){
          // Filter only the approved rows. Never read a file again after review.
          const compatible=files.filter(([path])=>!modulePath.test(path));
          const skipped=files.length-compatible.length;
          warning='Пропущено файлов .cts и .mts — '+skipped+'. Для их передачи обнови Buffer512 на принимающем компьютере.';
          if(!compatible.length)throw Error('Снимок не отправлен. Совместимых файлов нет. '+warning);
          files=compatible;
          ctx.event?.rename('Передача снимка · пропущено файлов .cts и .mts — '+skipped);
        }
        state=base('sending',warning?'Передаю совместимые файлы… '+warning:'Передаю проверенный снимок на Mac…');
      }
      const payload={v:1,op:ctx.op,nonce,version,...!check&&{files,saved:ctx.saved}};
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
      const message=check?'Buffer512 на Mac ответил. Связь работает в обе стороны.':
        ctx.saved?'Зашифрованный снимок сохранён на Mac.':'Снимок открыт в памяти MCP на Mac до закрытия проекта или выхода из MCP.';
      finish(ctx,'done',warning?warning+'\n'+message:message,ctx.saved);
    });
  }
  function start(action:string,root?:string){
    mode='project';
    const controller=new AbortController();
    const ctx:SnapshotContext={id:'',board,store,platform:'linux',timing,controller,signal:controller.signal,
      saved:action==='mcpPrepareSaved',op:action==='mcpProbe'?'check':'share'};
    current=ctx;
    if(ctx.op==='check')return invite(ctx);
    state=base('loading','Собираю исходники для просмотра…');
    ctx.event=activity.begin('Подготовка снимка проекта');
    launch(ctx,async()=>{
      if(typeof root!=='string')throw Error('Выбери папку проекта на Ubuntu.');
      const files=await prepare(root);
      if(current!==ctx)return;
      validateSnapshot(files);
      ctx.files=files;
      const bytes=Buffer.byteLength(JSON.stringify(files));
      const preview=files.map(([path,text])=>'──── '+path+' ────\n'+text).join('\n\n');
      const note=files.some(([path])=>modulePath.test(path))?' Старая версия Buffer512 пропустит файлы .cts и .mts.':'';
      state={...base('review','Проверь список и содержимое. Отправляй только разрешённый код.'+note),
        preview,saved:ctx.saved,request:files.length+' файл(ов) · '+bytes.toLocaleString('ru-RU')+' Б'};
      ctx.event?.finish();
      ctx.event=activity.begin('Просмотр снимка · файлов '+files.length);
      ctx.timer=setTimeout(()=>finish(ctx,'error','Время просмотра истекло. Подготовь снимок заново.'),
        timing.snapshotReview??600000);
      ctx.timer.unref?.();
    });
  }
  async function handle(msg:GuestMessage){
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
      ctx.event?.finish();
      invite(ctx);
    }
    return {seq,mcp:{...state,log:activity.list()}};
  }
  return {handle,busy:()=>!!current||single.busy()||changes.busy()||edits.busy()};
}

function createSessionClient(board:Board,options:ClientOptions={}){
  const {timing={},store,vault,viewer=async()=>'unknown',activity=createActivity()}=options;
  const single=createClient(board,options);
  const edits=createEditClient(board,options);
  // Keep hadSaved set if another client removes the saved snapshot. A read
  // must not silently switch to the clipboard after that external deletion.
  let live:LiveSnapshot|undefined,lastContact:string|undefined,hadSaved=false;
  async function snapshot():Promise<LiveSnapshot|undefined>{
    if(live)return live;
    const saved=await vault?.load();
    if(!saved)return;
    if(saved.v!==1||!Number.isSafeInteger(saved.created)||saved.created<1)throw mismatch();
    validateSnapshot(saved.files);
    hadSaved=true;
    return saved;
  }
  function contact(version:string){
    lastContact='Buffer512 '+version+' · '+new Date().toISOString();
  }
  async function recognize(ctx:Connection,report:Report){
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
  async function accept(op:SnapshotOp,abort:AbortSignal,report:Report){
    // Leave time for the handshake and final receipt after a late invitation.
    const timeout=timing.total??(op==='check'?mcpTimeout+35000:null);
    const signal=timeout===null?abort:AbortSignal.any([abort,AbortSignal.timeout(timeout)]);
    const ctx:Connection={id:'',board,store,platform:'darwin',timing,op,signal};
    const nonce=op==='share'?moduleSupportPrefix+randomBytes(9).toString('base64url'):token();
    const receipt=(ok:boolean,stored=false)=>exchange(ctx,'K512',JSON.stringify({v:1,nonce,ok,stored}));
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
        if(typeof saved!=='boolean'||!validateSnapshot(files))throw mismatch();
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

  return async function call(name:string,args:Args,abort:AbortSignal,report:Report=()=>{}):Promise<string>{
    const event=activity.begin(describe(name));
    try{
      const probe=edits.suspend();
      if(probe)await probe;
      if(abort.aborted)throw Error('Запрос отменён.');
      const sessionTool=sessionTools.some(t=>t.name===name);
      let result:string;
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
      const cancelled=abort.aborted?abort.reason?.name!=='TimeoutError':e instanceof Error&&/отменён|отклонил/.test(e.message);
      event.finish(cancelled?'cancelled':'error',e);
      throw e;
    }finally{edits.resume()}
  };
}
export {createSessionGuest,createSessionClient};
