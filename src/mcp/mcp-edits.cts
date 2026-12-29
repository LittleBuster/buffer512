// Manual and trusted-folder sessions both pin a local root and a fresh
// public key. Reading a snapshot never creates a grant.
import type {KeyObject} from 'node:crypto';
import type {Grant} from '../desktop/folder.cjs';
import type {IndexWatch} from './index-monitor.cjs';
import type {ActivityEvent} from './mcp-activity.cjs';
import type {ActiveGuestOptions,Args,ClientOptions,Connection,EditRequest,GuestConnection,GuestMessage,
  Panel,Phase,ProjectAccess,Receipt,Report} from './mcp-types.cjs';
import type {Board} from '../transport/transport.cjs';
import type {AccessMode} from '../shared/ui-types';
import {record} from '../shared/tool-input.cjs';
import {randomBytes,generateKeyPairSync,createPublicKey,createHash,sign,verify} from 'node:crypto';
import {maxMessageBytes as LIMIT} from '../shared/text-capacity.cjs';
import {setTimeout as pause} from 'node:timers/promises';
import {hasResult,summaryFor,allowed} from './dev-tools.cjs';
import {cacheKey,makeCache,createMeter,encodeResult,decodeResult} from './session-transfer.cjs';
import {createOperations,operationFailure} from './session-operations.cjs';
import {changeFailure,operationHistory,restoredReply} from './operation-status.cjs';
import {decode,exchange,stop,mcpTimeout} from './mcp-link.cjs';

interface ClientGrant {
  id:string;
  privateKey:KeyObject;
  n:number;
  cache:ReturnType<typeof makeCache>;
  meter:ReturnType<typeof createMeter>;
  monitor?:IndexWatch;
  pending?:string;
}
interface Session extends GuestConnection {
  root:string;
  rootId?:string;
  auto?:Grant;
  mode?:AccessMode;
  git?:boolean;
  event:ActivityEvent;
  recovery?:ActivityEvent;
  replacing?:boolean;
  closed?:Promise<void>;
  next?:{root:string;auto:Grant};
}

const timedOut=(error:unknown)=>error instanceof Error&&'code' in error&&error.code==='ETIMEDOUT';
const reason=(error:unknown)=>error instanceof Error?error.message:String(error);
const nonce=()=>randomBytes(12).toString('base64url');
const valid=(s:unknown):s is string=>typeof s==='string'&&/^[-_A-Za-z0-9]{16}$/.test(s);
const code=(id:string,key:string)=>String(createHash('sha256').update('B512 edits 1 '+id+' '+key)
  .digest().readUInt32BE(0)%100000000).padStart(8,'0');
const message=(id:string,q:EditRequest)=>Buffer.from(JSON.stringify(['B512 edits 1',id,q.n,q.nonce,q.name,q.args,...(q.base?[q.base]:[])]));
const invalid=()=>Error('Подпись или номер правки не совпадает. Сессия закрыта.');
const modes=new Map<string,AccessMode>([['mcpEnableEdits','edits'],['mcpEnableIndex','index'],['mcpEnableBoth','both']]);
const startHint='На Ubuntu включи «Автоприём MCP» для проекта или нажми «Сессия MCP». Затем вызови start_edit_session.';
const uncertain=(id:string)=>'Итог неизвестен. Проверь operation_status с operation_id='+id+' без повтора команды.';
// A signed, internal no-op seals an interrupted sequence slot. Never replay
// the original command: Ubuntu may have applied it even if the ACK was lost.
const syncName='_resume_session';
const folderId=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

function isRequest(q:Args):q is Args & EditRequest & {sig:string}{
  return q.v===1&&typeof q.n==='number'&&typeof q.name==='string'&&record(q.args)&&valid(q.nonce)&&
    typeof q.sig==='string'&&/^[-_A-Za-z0-9]{86}$/.test(q.sig)&&
    (!('base' in q)||typeof q.base==='string'&&/^[-_A-Za-z0-9]{43}$/.test(q.base));
}
function isReceipt(data:Args):data is Args & Receipt{
  return data.v===1&&valid(data.nonce)&&typeof data.status==='string';
}
function signed(session:ClientGrant,q:EditRequest & {sig?:string}){
  q.sig=sign(null,message(session.id,q),session.privateKey).toString('base64url');
  return JSON.stringify(q);
}
async function syncPending(s:ClientGrant,ctx:Connection,recover=false){
  const q:EditRequest={v:1,n:s.n,nonce:nonce(),name:syncName,args:{nonce:s.pending,...(recover&&{receipt:true})}};
  await exchange(ctx,'W512',signed(s,q));
  if(recover){
    const reply=decode(await exchange(ctx,'I512'),['nonce','status','result'],32768);
    if(reply.nonce!==q.nonce||reply.status!=='ready'||!record(reply.result)||
      !isReceipt(reply.result)||reply.result.nonce!==s.pending)throw invalid();
    delete s.pending;
    s.monitor?.frame(ctx.idleFrame);
    return reply.result;
  }
  const reply=decode(await exchange(ctx,'R512'),['nonce','status'],512);
  if(reply.nonce!==q.nonce||reply.status!=='ready')throw invalid();
  delete s.pending;
  return undefined;
}

function createEditClient(board:Board,{store,indexMonitor,timing={}}:ClientOptions){
  let grant:ClientGrant|undefined;
  function clear(){
    grant?.monitor?.close();
    grant=undefined;
  }
  async function start(abort:AbortSignal,report:Report){
    report('Ищу сессию MCP на Ubuntu…');
    const signal=AbortSignal.any([abort,AbortSignal.timeout(timing.total??75000)]);
    const deadline=Date.now()+(timing.invite??45000);
    const poll=timing.invitePoll??180;
    let id:string|undefined,probe:string|undefined,findAt=Date.now()+poll*2;
    do{
      signal.throwIfAborted();
      const current=(await board.read(512,signal)).trim();
      const m=/^B512 EDIT ([-_A-Za-z0-9]{16})$/.exec(current);
      if(m&&m[1]!==grant?.id){id=m[1];break}
      // The old host may have disappeared without sending STOP, or ordinary
      // clipboard use may have displaced the invitation.
      if(Date.now()>=findAt&&(!probe||current===probe)){
        probe='B512 FIND '+nonce();
        await board.write(probe,signal);
        findAt=Date.now()+(timing.findInterval??3000);
      }
      await pause(poll,undefined,{signal});
    }while(Date.now()<deadline);
    if(!id)throw Error(grant?'Сессия уже открыта. Заверши её через end_edit_session.':startHint);
    clear();
    const {publicKey,privateKey}=generateKeyPairSync('ed25519');
    const key=publicKey.export({format:'der',type:'spki'}).toString('base64url');
    const ctx:Connection={id,board,signal,timing,store,platform:'darwin'};
    await exchange(ctx,'E512',JSON.stringify({v:1,key}));
    // Older and manual guests have no auto receipt. Keep the existing
    // comparison-code flow unless this specific invitation was accepted.
    const until=Date.now()+(timing.acceptWait??Math.min(1500,poll*10));
    let access:string|undefined;
    do{
      await pause(Math.min(poll,50),undefined,{signal});
      const line=(await board.read(512,signal)).trim();
      if(line==='B512 STOP '+id)throw Error('Сессия закрыта на Ubuntu.');
      if(line==='B512 ACTIVE '+id+' BOTH'||line==='B512 ACTIVE '+id+' BOTH_GIT'){
        access=line;
        break;
      }
    }while(Date.now()<until);
    grant={id,privateKey,n:0,cache:makeCache(),meter:createMeter()};
    grant.monitor=indexMonitor?.open(board,grant,timing);
    grant.monitor?.frame(access||ctx.idleFrame);
    if(access)return 'Сессия MCP открыта автоматически. '+(access.endsWith('_GIT')?
      'Доступны индекс, правки и Git.':'Доступны индекс и правки без Git.');
    return 'Если Ubuntu показывает окно подтверждения, сравни код '+code(id,key)+
      ', проверь папку, выбери режим и нажми «Разрешить». При автоприёме подтверждение не требуется. '+
      'Операции выбранного режима разрешены до завершения сессии. С индексом вызови project_context для чтения памяти проекта.';
  }
  async function call(name:string,args:Args,abort:AbortSignal,report:Report,event:ActivityEvent){
    const ending=name==='end_edit_session',reading=hasResult(name);
    if(ending||name==='start_edit_session'){
      if(!args||Object.getPrototypeOf(args)!==Object.prototype||Object.keys(args).length)
        throw Error('Команда не принимает параметры.');
      if(!ending)return start(abort,report);
    }else event.rename('Сессия · '+summaryFor(name,args));
    const s=grant;
    if(!s)throw Error(startHint);
    const key=cacheKey(name,args),previous=s.cache.get(key);
    const before=name==='transfer_stats'?s.meter.snapshot():null;
    const q:EditRequest={v:1,n:s.n+1,nonce:nonce(),name,args};
    if(previous)q.base=previous.digest;
    const data=signed(s,q);
    if(Buffer.byteLength(data)>LIMIT)throw Error('Недостаточно памяти для передачи запроса. Раздели изменения на части.');
    const signal=timing.total===undefined?abort:AbortSignal.any([abort,AbortSignal.timeout(timing.total)]);
    const ctx:Connection={id:s.id,board,signal,timing:{wait:mcpTimeout,...timing},store,platform:'darwin',op:'change',connected:true,meter:s.meter};
    let sending=false,sent=false,receipt:Receipt;
    const statuses=ending?['ended']:reading?['ok','failed','denied']:['applied','failed','denied'];
    try{
      if((await board.read(512)).trim()==='B512 STOP '+s.id)throw Error('Сессия закрыта на Ubuntu.');
      if(s.pending){
        report('Восстанавливаю сессию MCP…');
        await syncPending(s,ctx);
      }
      report(ending?'Завершаю сессию…':reading?'Ожидаю результат запроса на Ubuntu…':'Ожидаю результат изменения на Ubuntu…');
      let progressAt=-Infinity;
      ctx.progress=(fraction,current,total)=>{
        if(total<2||current<1||performance.now()-progressAt<200)return;
        progressAt=performance.now();
        report((sent?'Получение ответа':'Отправка запроса')+' · '+Math.floor(fraction*100)+'% · '+current+'/'+total);
      };
      sending=true;
      await exchange(ctx,'W512',data);
      sent=true;
      progressAt=-Infinity;
      report('Ожидаю ответ Buffer512…');
      s.n=q.n;
      if(reading)ctx.timing.wait=timing.wait??190000;
      const incoming=reading?decode(await exchange(ctx,'I512'),['nonce','status','result'],32768):
        decode(await exchange(ctx,'R512'),['nonce','status'],512,['result']);
      if(!isReceipt(incoming)||incoming.nonce!==q.nonce||!statuses.includes(incoming.status))throw invalid();
      receipt=incoming;
      s.monitor?.frame(ctx.idleFrame);
    }catch(error){
      if(!ending&&!abort.aborted&&(timedOut(error)||signal.aborted)){
        const syncing=!!s.pending;
        if(!syncing){s.n=q.n;s.pending=q.nonce}
        event.rename('Сессия · обрыв связи · '+summaryFor(name,args));
        if(syncing)throw Error('Связь ещё не восстановлена. Команда не отправлена.',{cause:error});
        report('Проверяю результат после обрыва связи…');
        const recovery=AbortSignal.any([abort,AbortSignal.timeout(Math.min(timing.total??10000,10000))]);
        let restored;
        try{restored=await syncPending(s,{...ctx,signal:recovery,progress:undefined},true)}
        catch(cause){
          if(abort.aborted&&abort.reason?.name!=='TimeoutError')abort.throwIfAborted();
          throw Error(uncertain(q.nonce),{cause});
        }
        if(restored?.status==='not_received')throw Error('Buffer512 не получил команду. Изменения не применены.');
        if(!restored||!statuses.includes(restored.status))throw Error(uncertain(q.nonce));
        receipt=restored;
        event.rename('Ответ восстановлен · '+summaryFor(name,args));
      }else{
        clear();
        if(!signal.aborted){
          const phase=sent?'получение ответа':'отправка запроса';
          event.rename('Сессия · сбой · '+phase+' · '+(ending?'завершение сессии':summaryFor(name,args)));
        }
        if(signal.aborted)await stop(ctx);
        if(sending)throw Error(uncertain(q.nonce),{cause:error});
        throw Error('Сессия MCP недоступна. Проверь её на Ubuntu. '+reason(error),{cause:error});
      }
    }
    if(ending){clear();return 'Сессия MCP завершена.'}
    if(receipt.status==='denied')throw Error('Режим на Ubuntu не разрешает эту операцию. Проверь настройки сессии MCP.');
    const info=record(receipt.result)?receipt.result:undefined;
    if(receipt.status==='failed'){
      const code=typeof info?.code==='string'&&/^[a-z_]{1,48}$/.test(info.code)?info.code+' · ':'';
      const reason=typeof info?.error==='string'&&info.error||'Ошибка запроса. Проверь журнал Ubuntu.';
      throw Error(code+reason+' (operation_id='+q.nonce+')');
    }
    if(reading){
      if(before){
        if(typeof info?.bytes!=='number')throw invalid();
        const {frames,bytes,...counts}=before;
        event.rename('Статистика MCP · ↑ '+bytes+' Б · ↓ '+info.bytes+' Б · кэш '+counts.cacheHits+' · дельты '+counts.deltas);
        return JSON.stringify({toUbuntu:{frames,bytes},fromUbuntu:receipt.result,...counts,...s.cache.info()});
      }
      const result=decodeResult(previous,receipt.result);
      if(info?._b512)event.rename((info._b512==='same'?'Из кэша · ':'Только изменения · ')+summaryFor(name,args));
      if(name==='project_summary'&&record(result))s.monitor?.publish(result.indexStatus);
      s.cache.put(key,result);
      s.meter.record(q,receipt,result);
      return JSON.stringify(result);
    }
    s.meter.record(q,receipt);
    return 'Изменение применено на Ubuntu. Для чтения изменений обнови снимок проекта.';
  }
  return {call,suspend:()=>grant?.monitor?.suspend(),resume:()=>grant?.monitor?.resume(),
    active:()=>!!grant,status:()=>grant?
    'Ключ MCP действует до завершения сессии. Доступ возможен только при включённой сессии Ubuntu.':
    'Ключа MCP нет.'};
}

function requireAccess(ctx:Session):asserts ctx is Session & ProjectAccess & {rootId:string;publicKey:KeyObject}{
  if(!ctx.publicKey||!ctx.rootId||!ctx.mode||typeof ctx.git!=='boolean')throw invalid();
}

function createEditGuest(board:Board,options:ActiveGuestOptions){
  const {activity,store,prepareChange,projectIdentity,createIndex,timing={}}=options;
  const execute=createOperations(options);
  const history=operationHistory();
  let active:Session|undefined,state:Panel={phase:'idle',message:'',preview:'',request:'',progress:0};
  function set(phase:Phase,message:string,request=''){
    state={phase,message,request,preview:'',progress:0,...(active?.auto?{auto:true}:{}),
      ...(phase==='editing'&&active?{mode:active.mode,git:active.git}:{})};
  }
  function finish(ctx:Session,phase:'done'|'idle'|'error',message:string){
    if(active!==ctx)return;
    clearTimeout(ctx.timer);
    ctx.controller.abort();
    ctx.closed??=ctx.index?.close().catch(()=>{});
    const status=phase==='done'?'done':phase==='idle'?'cancelled':'error';
    const completed=ctx.event.finish(status,message);
    if(!ctx.recovery?.finish(status,message)&&!completed&&phase==='error')
      activity.begin('Обрыв связи MCP').finish('error',message);
    active=undefined;
    set(phase,message);
  }
  function launch(ctx:Session,operation:(ctx:Session)=>Promise<void>){
    ctx.task=operation(ctx).catch(async (e:unknown)=>{
      if(ctx!==active)return;
      finish(ctx,'error',reason(e));
      await stop(ctx);
    });
  }
  async function pair(ctx:Session){
    ctx.invitation='B512 EDIT '+ctx.id;
    await board.write(ctx.invitation,ctx.signal);
    const {key}=decode(await exchange(ctx,'E512'),['key'],512);
    if(typeof key!=='string'||!/^[-_A-Za-z0-9]{59}$/.test(key))throw invalid();
    const publicKey=createPublicKey({key:Buffer.from(key,'base64url'),format:'der',type:'spki'});
    if(publicKey.asymmetricKeyType!=='ed25519')throw invalid();
    if(active!==ctx)return;
    ctx.publicKey=publicKey;
    if(ctx.auto){
      if(await projectIdentity(ctx.root)!==ctx.rootId)throw Error('Папка проекта изменилась.');
      if(active!==ctx)return;
      ctx.mode='both';
      ctx.git=ctx.auto.git;
      return serve(ctx);
    }
    set('confirmEdits','Сравни код с ответом Codex. При совпадении выбери права для этой папки.',
      'Код сверки '+code(ctx.id,key));
    ctx.timer=setTimeout(()=>finish(ctx,'error','Время сверки истекло.'),timing.review??120000);
    ctx.timer.unref?.();
  }
  async function listen(ctx:Session){
    ctx.rootId=await projectIdentity(ctx.root);
    if(active!==ctx)return;
    if(!ctx.auto)return pair(ctx);
    if(ctx.rootId!==ctx.auto.rootId)throw Error('Папка проекта изменилась. Отключи автоприём и выбери её заново.');
    ctx.onFind=async tag=>{
      if(tag==='E512'&&ctx.invitation)return board.write(ctx.invitation,ctx.signal);
      ctx.replacing=true;
      throw Error('Клиент запросил новую сессию.');
    };
    try{
      await pair(ctx);
    }catch(error){
      if(ctx!==active)return;
      ctx.event.finish(ctx.replacing?'cancelled':'error',error);
      ctx.recovery?.finish(ctx.replacing?'cancelled':'error',error);
      if(!ctx.replacing&&ctx.connected)activity.begin('Обрыв связи MCP · повторный поиск').finish('error',error);
    }
    if(ctx!==active)return;
    // Close the previous index before a fresh invitation. Keep the listener
    // cancellable throughout the backoff, even while the renderer is hidden.
    set('pairing','Сеанс завершён. Возобновляю поиск MCP…');
    state.reconnecting=true;
    ctx.closed=ctx.index?.close().catch(()=>{});
    await ctx.closed;
    await pause(timing.reconnect??1000,undefined,{signal:ctx.signal});
    if(active===ctx){
      ctx.controller.abort();
      // The persisted selection already took effect before its receipt.
      // Even if the clipboard dropped that receipt, never reopen the old root.
      const {root,auto}=ctx.next??ctx;
      start(root,auto);
    }
  }
  async function serve(ctx:Session){
    requireAccess(ctx);
    const operations=history(ctx.rootId,ctx.mode,ctx.git);
    let previousReply:Receipt|undefined;
    // A transfer has bounded timeouts once its first packet arrives.
    ctx.timing={...timing,wait:Infinity};
    const prefix=({edits:'Только правки',index:'Только индекс',both:'Индекс и правки'})[ctx.mode]+(ctx.git?' + Git':'')+' · ';
    if(ctx.mode!=='edits'){
      if(!createIndex)throw Error('Индекс недоступен. Обнови приложение Ubuntu.');
      ctx.index=createIndex(ctx.root,{rootId:ctx.rootId,signal:ctx.signal});
    }
    set('editing',prefix+'Ожидаю запросы Codex до завершения сессии.');
    ctx.event.finish();
    ctx.connected=true;
    if(ctx.auto){
      // Older hosts can still use the standard EDIT invitation. Don't
      // overwrite their first signed request if it is already on the board.
      if((await board.read(512,ctx.signal)).trim()===ctx.idleFrame){
        ctx.probeFrame='B512 ACTIVE '+ctx.id+(ctx.git?' BOTH_GIT':' BOTH');
        await board.write(ctx.probeFrame,ctx.signal);
      }
    }
    ctx.onDelay=(tag,op)=>{
      const phase=tag==='W512'?'приём запроса':'отправка ответа';
      const action=op==='read'?'повтор чтения':'ожидание записи';
      return activity.begin('Задержка буфера · '+phase+' · '+action);
    };
    const cache=makeCache();
    ctx.meter=createMeter();
    let last=0,lastNonce:string|undefined;
    async function restart(error:unknown){
      if(ctx!==active||ctx.signal.aborted||!timedOut(error))throw error;
      ctx.recovery??=activity.begin('Восстановление сессии MCP');
      set('editing',prefix+'Восстанавливаю связь. Права и настройки сохранены.');
      state.reconnecting=true;
      // The clipboard bridge can still own all three outstanding reads. Back off rather than
      // creating more requests or a new grant. Cancellation interrupts the wait.
      await pause(timing.reconnect??1000,undefined,{signal:ctx.signal});
      if(await projectIdentity(ctx.root)!==ctx.rootId)throw Error('Папка проекта изменилась. Выбери её заново.');
    }
    async function reply(tag:'I512'|'R512',payload:Receipt,summary:string,ending=false){
      try{
        await exchange(ctx,tag,JSON.stringify(payload));
      }catch(error){
        if(ctx.signal.aborted)throw error;
        activity.begin('Сбой доставки ответа · '+summary).finish('error',error);
        if(ending||!timedOut(error))throw Error('Ответ не доставлен. '+reason(error));
        await restart(error);
      }
    }
    while(active===ctx){
      const {frames,bytes}=ctx.meter.snapshot();
      let raw;
      try{raw=await exchange(ctx,'W512')}
      catch(error){await restart(error);continue}
      if(ctx!==active)return;
      const q=decode(raw,['n','nonce','name','args','sig'],LIMIT,['base']);
      if(!isRequest(q)||!verify(null,message(ctx.id,q),ctx.publicKey,Buffer.from(q.sig,'base64url')))throw invalid();
      const sync=q.name===syncName;
      const sequenceNonce=sync?q.args.nonce:q.nonce;
      const restore=sync&&q.args.receipt===true;
      if(!valid(sequenceNonce)||sync&&('base' in q||Object.keys(q.args).length!==(restore?2:1)))throw invalid();
      // Only a no-op bound to the exact previous slot may repeat its number.
      if(q.n!==last+1&&!(sync&&q.n===last&&sequenceNonce===lastNonce))throw invalid();
      if(ctx.recovery||sync){
        if(await projectIdentity(ctx.root)!==ctx.rootId)throw Error('Папка проекта изменилась. Выбери её заново.');
        if(active!==ctx)return;
        (ctx.recovery??activity.begin('Восстановление сессии MCP')).finish();
        ctx.recovery=undefined;
        set('editing',prefix+'Связь восстановлена. Ожидаю запросы Codex.');
      }
      if(sync&&q.n===last+1){
        // The sender lost the request before it was executed. Seal this slot.
        previousReply={v:1,nonce:sequenceNonce,status:'not_received'};
        operations.save(sequenceNonce,'unknown','not_received');
      }
      last=q.n;
      lastNonce=sequenceNonce;
      if(sync){
        if(restore)await reply('I512',{v:1,nonce:q.nonce,status:'ready',result:restoredReply(previousReply,sequenceNonce)},'Восстановление ответа');
        else await reply('R512',{v:1,nonce:q.nonce,status:'ready'},'Восстановление сессии');
        continue;
      }
      previousReply=undefined;
      // Private Studio controls share the signed sequence above. They are
      // never registered as MCP tools, batch members or file operations.
      if(q.name==='__studio_folders'||q.name==='__studio_select'){
        const listing=q.name==='__studio_folders';
        const summary=listing?'Список папок Buffer512':'Смена папки Buffer512';
        ctx.event=activity.begin(summary);
        const receipt:Receipt={v:1,nonce:q.nonce,status:'denied'};
        let failure:unknown;
        if(ctx.auto&&!('base' in q)){
          try{
            if(listing&&options.studioFolders&&Object.keys(q.args).length===0){
              const {active,folders}=await options.studioFolders();
              const result={active,folders:folders.map(({id,path,git})=>({id,path,git}))};
              if(result.folders.length>100||Buffer.byteLength(JSON.stringify(result))>30000)throw invalid();
              receipt.result=result;
              receipt.status='ok';
            }else if(!listing&&options.studioSelect&&Object.keys(q.args).length===1&&folderId(q.args.id)){
              ctx.next=await options.studioSelect(q.args.id,ctx.signal);
              receipt.status='applied';
            }
          }catch(e){receipt.status='failed';failure=e}
        }
        if(ctx!==active)return;
        ctx.event.finish(['ok','applied'].includes(receipt.status)?'done':'error',failure??receipt.status);
        await reply('R512',receipt,summary,!!ctx.next);
        if(ctx.next)return;
        continue;
      }
      const ending=q.name==='end_edit_session';
      if(ending&&(!q.args||Object.keys(q.args).length))throw invalid();
      const reading=hasResult(q.name);
      const summary=ending?'Завершение сессии MCP':summaryFor(q.name,q.args);
      ctx.event=activity.begin(summary);
      set('editing',prefix+summary);
      let status=ending?'ended':reading?'ok':'applied', result:unknown=null;
      if(!ending&&!allowed(ctx,q.name,q.args)){
        status='denied';
        ctx.event.finish('error',status);
        set('editing',prefix+'Запрос отклонён. Проверь выбранный режим.');
      }else if(!ending){
        try{
          if(reading){
            result=q.name==='transfer_stats'?{frames,bytes}:q.name==='operation_status'?
              operations.get(q.args.operation_id):await execute(ctx,q.name,q.args);
            if(ctx!==active)return;
            if(Buffer.byteLength(JSON.stringify(result))>32000)throw Error('Слишком большой ответ. Сузь запрос.');
            const key=cacheKey(q.name,q.args),previous=cache.get(key);
            cache.put(key,result);
            result=encodeResult(previous,q.base,result);
          }else{
            const plan=await prepareChange(ctx.root,q.name,q.args,{recoverable:true,rootId:ctx.rootId});
            if(ctx!==active)return;
            if((await board.read(512)).trim()==='B512 STOP '+ctx.id)throw Error('Запрос отменён.');
            if(ctx!==active)return;
            await plan.apply();
            if(ctx===active)ctx.index?.invalidate([q.args.path,q.args.new_path].filter((path):path is string=>typeof path==='string'&&!!path));
          }
          if(ctx!==active)return;
          ctx.event.finish();
          set('editing',prefix+'Готово · '+summary);
        }catch(e){
          if(ctx!==active)return;
          status='failed';
          result=reading?operationFailure(q.name,e):changeFailure(e);
          ctx.event.finish('error',e);
          set('editing',prefix+reason(e));
        }
      }
      const payload:Receipt={v:1,nonce:q.nonce,status};
      if(reading||status==='failed')payload.result=result;
      if(!ending){
        previousReply=payload;
        const code=record(result)&&typeof result.code==='string'&&status==='failed'?result.code:undefined;
        operations.save(q.nonce,q.name,status,code);
      }
      await reply(reading?'I512':'R512',payload,summary,ending);
      if(ending){
        if(ctx.auto)ctx.event.finish();
        else finish(ctx,'done','Сессия MCP завершена.');
        return;
      }
    }
  }
  function start(root:string,auto?:Grant){
    const controller=new AbortController();
    active={id:nonce(),root,auto,board,store,platform:'linux',op:'change',
      timing:auto?{...timing,wait:Infinity}:{wait:120000,...timing},signal:controller.signal,controller,
      event:activity.begin(auto?'Автоприём сессии MCP':'Согласование сессии MCP')};
    set('pairing',auto?'Ожидаю подключения Codex. Вызови start_edit_session.':
      'Вызови start_edit_session в Codex, затем сравни код.');
    launch(active,listen);
  }
  async function handle({action,text,auto}:GuestMessage){
    const ctx=active;
    if(!ctx&&action==='mcpStartEdits'){
      if(!projectIdentity||!prepareChange||typeof text!=='string'||!text.startsWith('/')){
        activity.begin('Согласование сессии MCP').finish('error','Выбери папку проекта на Ubuntu.');
        set('error','Выбери папку проекта на Ubuntu.');return state;
      }
      start(text,auto);
    }else if(ctx&&state.phase==='confirmEdits'&&typeof action==='string'&&modes.has(action.replace(/Git$/,''))){
      clearTimeout(ctx.timer);
      ctx.mode=modes.get(action.replace(/Git$/,''));
      ctx.git=action.endsWith('Git');
      launch(ctx,serve);
    }else if(action==='mcpCancel'){
      if(ctx){
        finish(ctx,'idle','Сессия остановлена.');
        await ctx.task;
        await ctx.closed;
        if(ctx.invitation)await stop(ctx);
      }else set('idle','Сессия закрыта.');
    }
    if(state?.phase==='editing'&&active?.index?.status)return {...state,indexStatus:active.index.status()};
    return state;
  }
  return {handle,busy:()=>!!active};
}
export {createEditGuest,createEditClient};
