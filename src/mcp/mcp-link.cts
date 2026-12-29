import type {Board,DelayNotice} from '../transport/transport.cjs';
import type {Args,Tag,Connection,GuestConnection,Report,ClientOptions,ActiveGuestOptions,
  Panel,Phase,GuestMessage} from './mcp-types.cjs';
import {randomBytes} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {record} from '../shared/tool-input.cjs';
import {createApp,transferTimeout,LIMIT} from '../transport/protocol.cjs';
import {validate} from './mcp-tools.cjs';
import {answerIndex} from './index-monitor.cjs';
import {answerSpeed,speedLimit} from '../transport/speed-probe.cjs';
import {describe} from './mcp-activity.cjs';

interface QueryContext extends GuestConnection {
  root:string;
  request?:{name:string;args:Args};
  status?:'ok'|'error';
}

const ready=/^B512 READY ([-_A-Za-z0-9]{16})$/;
const maxText=32768;
const maxRequest=4096;
// Both peers must allow the clipboard time to recover before abandoning a frame.
const mcpTimeout=20_000;
const invalid=()=>Error('Некорректное сообщение MCP. Начни новый запрос.');
const active=['waiting','request','loading','preview','sending'];
function decode(text:string,fields:readonly string[],max:number,optional:readonly string[]=[]):Args{
  if(typeof text!=='string'||Buffer.byteLength(text)>max)throw invalid();
  let obj:unknown;
  try {obj=JSON.parse(text)}catch{throw invalid()}
  if(!record(obj)||obj.v!==1||
    Object.keys(obj).some(k=>k!=='v'&&!fields.includes(k)&&!optional.includes(k))||
    !fields.every(f=>Object.hasOwn(obj,f)))throw invalid();
  return obj;
}

// Q512 and P512 have the same header width as C512. Only the short start
// frame carries the invitation ID. This is correlation, not authentication.
function channel(board:Board,tag:Tag,id:string,signal:AbortSignal,ctx:Connection):Board{
  const prefix=tag+' ';
  const onDelay:DelayNotice=op=>ctx.onDelay?.(tag,op);
  let waiting=(tag==='W512'||tag==='E512')&&ctx.platform==='linux';
  return {
    backend:board.backend,
    async read(){
      const probing=waiting&&tag==='W512'&&ctx.publicKey;
      const raw=await board.read(probing?speedLimit(ctx):512,signal,onDelay,mcpTimeout);
      signal.throwIfAborted();
      if(probing&&raw.startsWith('B512 SPEED? ')){
        await answerSpeed(ctx,raw,onDelay,mcpTimeout).catch(()=>{});
        return '';
      }
      if(Buffer.byteLength(raw)>512)return '';
      const line=raw.trim();
      if(line==='B512 STOP '+id)throw Error('Запрос отменён на другом компьютере.');
      // Do not overwrite a new invitation while trying to recover an old reply.
      if(ctx.platform!=='linux'&&(tag==='R512'||tag==='I512')&&
        line!=='B512 EDIT '+id&&/^B512 EDIT [-_A-Za-z0-9]{16}$/.test(line))
        throw Error('Сессия на Ubuntu сменилась до получения ответа.');
      // Only a locally armed auto listener handles discovery. Never interrupt
      // a packet, an operation, or delivery of its receipt to replace a peer.
      if(waiting&&ctx.onFind&&/^B512 FIND [-_A-Za-z0-9]{16}$/.test(line)){
        await ctx.onFind(tag);
        return '';
      }
      if(waiting&&tag==='W512'&&line.startsWith('B512 INDEX? ')){
        await answerIndex(ctx,line).catch(()=>{});
        return '';
      }
      if(!line.startsWith(prefix)||Buffer.byteLength(line)>512)return '';
      let frame='C512 '+line.slice(5);
      if(frame.startsWith('C512 S ')){
        if(!frame.endsWith(' '+id))return '';
        frame=frame.slice(0,-17);
      }
      return frame;
    },
    async write(frame){
      signal.throwIfAborted();
      const line=prefix+frame.slice(5)+(frame.startsWith('C512 S ')?' '+id:'');
      if(Buffer.byteLength(line)>512)throw invalid();
      if(frame.startsWith('C512 R '))waiting=false;
      if(tag==='W512'&&frame.startsWith('C512 A '))ctx.lastAck=line;
      if(frame.startsWith('C512 F '))ctx.idleFrame=line;
      if(frame.startsWith('C512 A '))ctx.idleFrame=prefix+'F '+frame.split(' ')[2];
      await board.write(line,signal,onDelay,mcpTimeout);
      ctx.meter?.write(line);
    }
  };
}

const waitForTag:Partial<Record<Tag,number>>={Q512:120000,H512:120000,J512:mcpTimeout,K512:60000,W512:120000};
function exchange(ctx:Connection,tag:Tag):Promise<string>;
function exchange(ctx:Connection,tag:Tag,sendText:string):Promise<void>;
async function exchange(ctx:Connection,tag:Tag,sendText?:string):Promise<string|void>{
  const {board,platform,signal,id,store,timing={},progress}=ctx;
  const sending=sendText!==undefined;
  const transfer=createApp(channel(board,tag,id,signal,ctx),{
    wait:waitForTag[tag]??150000,
    handshake:mcpTimeout,watchdog:mcpTimeout,...timing,platform,
    store:store && {load(){
      const profile=structuredClone(store.load());
      if(profile)for(const d of [profile.up,profile.down])d.packet=Math.min(512,d.packet);
      return profile;
    }},
    receiveLimit:tag==='Q512'?maxRequest:tag==='W512'||(tag==='J512'&&ctx.op==='share')?LIMIT:tag==='I512'?32768:['E512','R512'].includes(tag)?512:
      (tag==='H512'||tag==='K512'||(tag==='J512'&&ctx.op==='check'))?512:200000
  });
  signal.throwIfAborted();
  try{
    let s=await transfer({action:sending?'send':'receive',text:sendText});
    while(!s.error && ['sending','receiving'].includes(s.phase)){
      progress?.(s.progress,s.current,s.total);
      await pause(timing.tick??40,undefined,{signal});
      s=await transfer({action:'state'});
    }
    signal.throwIfAborted();
    if(s.timedOut)throw transferTimeout(s.message);
    if(s.error||s.phase!=='done')throw Error(s.error||s.message);
    if(!sending)return (await transfer({action:'result'})).text!;
  }finally{
    await transfer({action:'cancel'});
  }
}

// Never restore unrelated or old clipboard data. Only stop a live exchange.
async function stop(ctx:Connection){
  if(ctx?.id && (ctx.connected||ctx.platform==='linux')){
    try{
      const current=await ctx.board.read(Math.max(512,ctx.probeFrame?.length??0));
      if(Buffer.byteLength(current)>512&&current!==ctx.probeFrame)return;
      if((ctx.probeFrame&&current===ctx.probeFrame)||current==='B512 READY '+ctx.id || (ctx.invitation && current===ctx.invitation) ||
        (ctx.connected&&(ctx.op==='change'?/^[WRI]512 /:ctx.op?/^[HJK]512 /:/^[QP]512 /).test(current)))
        await ctx.board.write('B512 STOP '+ctx.id);
    }catch{}
  }
}

function createClient(board:Board,{store,timing={}}:ClientOptions={}){
  return async function call(name:string,args:Args,abort:AbortSignal,report:Report=()=>{}){
    validate(name,args);
    if(board.backend==='missing')throw Error('Нет доступа к буферу обмена на Mac.');
    const signal=AbortSignal.any([abort,AbortSignal.timeout(timing.total??230000)]);
    const ctx:Connection={id:'',board,store,timing,signal,platform:'darwin'};
    report('В Ubuntu открой MCP, выбери проект и нажми «Принять запрос».');
    const until=Date.now()+(timing.invite??45000);
    try{
      do{
        signal.throwIfAborted();
        const match=ready.exec(await board.read(512));
        if(match){ctx.id=match[1];break}
        await pause(timing.invitePoll??200,undefined,{signal});
      }while(Date.now()<until);
      if(!ctx.id)throw Error('На Ubuntu нажми «MCP → Принять запрос» и повтори вызов. Проверь синхронизацию буфера.');
      report('Передаю запрос в Ubuntu…');
      await exchange(ctx,'Q512',JSON.stringify({v:1,name,args}));
      ctx.connected=true;
      report('Подтверди предпросмотр и отправку в Ubuntu.');
      ctx.progress=(_,i,n)=>{if(n)report('Получаю результат · '+i+' из '+n)};
      const data=await exchange(ctx,'P512');
      const result=decode(data,['status','text'],200000);
      if(result.status==='declined' && result.text==='')throw Error('Пользователь отклонил запрос на Ubuntu.');
      if(typeof result.status!=='string'||!['ok','error'].includes(result.status)||typeof result.text!=='string'||!result.text.isWellFormed()||
        !result.text||result.text.includes('\0')||Buffer.byteLength(result.text)>maxText)throw invalid();
      if(result.status==='error')throw Error(result.text);
      return result.text;
    }catch(e){
      if(signal.aborted){
        await stop(ctx);
        throw Error(abort.aborted?'Запрос отменён.':'Время запроса MCP истекло.');
      }
      throw e;
    }
  };
}

// A single, manually armed request. Only local UI actions can supply a
// root, initiate filesystem access or authorize the exact preview to send.
function createGuest(board:Board,{store,query,timing={},activity}:ActiveGuestOptions){
  let session:QueryContext|undefined;
  const initial=():Panel=>({phase:'idle',message:'Выбери папку проекта.',request:'',preview:'',progress:0});
  let state=initial();
  function finish(phase:Phase,message:string){
    clearTimeout(session?.timer);
    const completed=session?.event?.finish(phase==='done'?'done':phase==='idle'?'cancelled':'error',message);
    if(phase==='error'&&!completed)activity?.begin('Ожидание разового запроса').finish('error',message);
    session=undefined;
    state={...initial(),phase,message,progress:phase==='done'?1:0};
  }
  function launch(ctx:QueryContext,fn:()=>Promise<void>){
    ctx.task=fn().catch(async error=>{
      if(session!==ctx || ctx.signal.aborted)return;
      await stop(ctx);
      if(session===ctx)finish('error',error.message);
    });
  }
  function listen(root:unknown){
    if(typeof root!=='string'||!root.startsWith('/')||root.includes('\0'))throw Error('Выбери папку проекта.');
    const controller=new AbortController();
    const ctx:QueryContext={board,store,timing,platform:'linux',root,controller,signal:controller.signal,
      event:activity?.begin('Ожидание разового запроса'),
      id:randomBytes(12).toString('base64url'),progress:p=>{if(session===ctx)state.progress=p}};
    session=ctx;
    state={...initial(),phase:'waiting',message:'Ожидаю один запрос из Codex на Mac…'};
    launch(ctx,async()=>{
      await board.write('B512 READY '+ctx.id);
      const data=await exchange(ctx,'Q512');
      if(session!==ctx)return;
      const {name,args}=decode(data,['name','args'],maxRequest);
      if(typeof name!=='string'||!record(args))throw invalid();
      const request=validate(name,args);
      ctx.event?.finish();
      ctx.event=activity?.begin('Согласование · '+describe(name,args));
      ctx.request={name,args};
      ctx.connected=true;
      state={...initial(),phase:'request',request,message:'Проверь запрос перед чтением файлов.'};
      ctx.timer=setTimeout(()=>{
        if(session===ctx)finish('error','Время подтверждения истекло. Прими новый запрос.');
      },timing.review??120000);
    });
  }
  function preview(ctx:QueryContext){
    const {name,args}=ctx.request!;
    ctx.event?.finish();
    ctx.event=activity?.begin(describe(name,args));
    state.phase='loading';
    state.message='Готовлю предпросмотр на Ubuntu…';
    launch(ctx,async()=>{
      let result;
      try{result=await query(ctx.root,name,args);ctx.status='ok'}
      catch(error){result=(error as Error).message;ctx.status='error'}
      if(session!==ctx)return;
      if(typeof result!=='string'||!result||!result.isWellFormed()||result.includes('\0')||
         Buffer.byteLength(result)>maxText)throw Error('Результат не помещается в 32 КиБ. Уточни запрос.');
      if(ctx.status==='error')ctx.event?.finish('error',result);
      else ctx.event?.finish();
      state.preview=result;
      state.phase='preview';
      state.message=(ctx.status==='error'?'Ошибка чтения. ':'')+
        'На Mac уйдёт только показанный текст · '+Buffer.byteLength(result)+' Б';
    });
  }
  function answer(ctx:QueryContext,decline:boolean){
    clearTimeout(ctx.timer);
    ctx.event?.finish(decline?'cancelled':'done');
    ctx.event=activity?.begin(decline?'Отправка отказа':'Отправка результата на Mac');
    const data=JSON.stringify({v:1,status:decline?'declined':ctx.status,text:decline?'':state.preview});
    state={...initial(),phase:'sending',message:decline?'Передаю отказ…':'Передаю результат на Mac…'};
    launch(ctx,async()=>{
      await exchange(ctx,'P512',data);
      if(session===ctx)finish('done',decline?'Запрос отклонён.':'Mac подтвердил получение результата.');
    });
  }
  async function handle({seq,action,text}:GuestMessage){
    const ctx=session;
    if(action==='mcpCancel'){
      finish('idle','Запрос закрыт.');
      if(ctx){
        ctx.controller.abort();
        await ctx.task;
        await stop(ctx);
      }
    }else if(!ctx&&action==='mcpListen'){
      try{listen(text)}catch(e){finish('error',(e as Error).message)}
    }else if(ctx&&action==='mcpPreview'&&state.phase==='request')preview(ctx);
    else if(ctx&&action==='mcpApprove'&&state.phase==='preview')answer(ctx,false);
    else if(ctx&&action==='mcpDecline'&&['request','preview'].includes(state.phase))answer(ctx,true);
    return {seq,mcp:{...state}};
  }
  return {handle,busy:()=>active.includes(state.phase)};
}
export {createGuest,createClient,exchange,stop,decode,mcpTimeout};
