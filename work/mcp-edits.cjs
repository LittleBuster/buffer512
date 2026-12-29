'use strict';
// Manual and trusted-folder sessions both pin a local root and a fresh
// public key. Reading a snapshot never creates a grant.
const {randomBytes,generateKeyPairSync,createPublicKey,createHash,sign,verify}=require('node:crypto');
const {maxMessageBytes:LIMIT}=require('./text-capacity.cjs');
const {setTimeout:pause}=require('node:timers/promises');
const {hasResult,summaryFor,allowed}=require('./dev-tools.cjs');
const {cacheKey,makeCache,createMeter,encodeResult,decodeResult}=require('./session-transfer.cjs');
const {createOperations,operationError}=require('./session-operations.cjs');
const {decode,exchange,stop,mcpTimeout}=require('./mcp-link.cjs');
const nonce=()=>randomBytes(12).toString('base64url');
const valid=s=>typeof s==='string'&&/^[-_A-Za-z0-9]{16}$/.test(s);
const code=(id,key)=>String(createHash('sha256').update('B512 edits 1 '+id+' '+key)
  .digest().readUInt32BE(0)%100000000).padStart(8,'0');
const message=(id,q)=>Buffer.from(JSON.stringify(['B512 edits 1',id,q.n,q.nonce,q.name,q.args,...(q.base?[q.base]:[])]));
const invalid=()=>Error('Подпись или номер правки не совпадает. Сессия закрыта.');
const modes=new Map([['mcpEnableEdits','edits'],['mcpEnableIndex','index'],['mcpEnableBoth','both']]);
const startHint='На Ubuntu включи «Автоприём MCP» для проекта или нажми «Сессия MCP». Затем вызови start_edit_session.';
const uncertain='Статус правки не получен. Проверь файл на Ubuntu перед повтором.';
// A signed, internal no-op seals an interrupted sequence slot. Never replay
// the original command: Ubuntu may have applied it even if the ACK was lost.
const syncName='_resume_session';
const folderId=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
function signed(session,q){
  q.sig=sign(null,message(session.id,q),session.privateKey).toString('base64url');
  return JSON.stringify(q);
}
async function syncPending(s,ctx){
  const q={v:1,n:s.n,nonce:nonce(),name:syncName,args:{nonce:s.pending}};
  await exchange(ctx,'W512',signed(s,q));
  const reply=decode(await exchange(ctx,'R512'),['nonce','status'],512);
  if(reply.nonce!==q.nonce||reply.status!=='ready')throw invalid();
  delete s.pending;
}

function createEditClient(board,{store,indexMonitor,timing={}}){
  let grant;
  function clear(){
    grant?.monitor?.close();
    grant=undefined;
  }
  async function start(abort,report){
    report('Ищу сессию MCP на Ubuntu…');
    const signal=AbortSignal.any([abort,AbortSignal.timeout(timing.total??75000)]);
    const deadline=Date.now()+(timing.invite??45000);
    const poll=timing.invitePoll??180;
    let id,probe,findAt=Date.now()+poll*2;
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
    const ctx={id,board,signal,timing,store,platform:'darwin'};
    await exchange(ctx,'E512',JSON.stringify({v:1,key}));
    // Older and manual guests have no auto receipt. Keep the existing
    // comparison-code flow unless this specific invitation was accepted.
    const until=Date.now()+(timing.acceptWait??Math.min(1500,poll*10));
    let access;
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
  async function call(name,args,abort,report,event){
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
    const q={v:1,n:s.n+1,nonce:nonce(),name,args};
    if(previous)q.base=previous.digest;
    const data=signed(s,q);
    if(Buffer.byteLength(data)>LIMIT)throw Error('Недостаточно памяти для передачи запроса. Раздели изменения на части.');
    const signal=timing.total===undefined?abort:AbortSignal.any([abort,AbortSignal.timeout(timing.total)]);
    const ctx={id:s.id,board,signal,timing:{wait:mcpTimeout,...timing},store,platform:'darwin',op:'change',connected:true,meter:s.meter};
    let sent=false,receipt;
    try{
      if((await board.read(512)).trim()==='B512 STOP '+s.id)throw Error('Сессия закрыта на Ubuntu.');
      if(s.pending){
        report('Восстанавливаю сессию MCP…');
        await syncPending(s,ctx);
      }
      report(ending?'Завершаю сессию…':reading?'Ожидаю результат запроса на Ubuntu…':'Ожидаю результат изменения на Ubuntu…');
      await exchange(ctx,'W512',data);
      sent=true;
      s.n=q.n;
      if(reading)ctx.timing.wait=timing.wait??190000;
      receipt=reading?decode(await exchange(ctx,'I512'),['nonce','status','result'],32768):
        decode(await exchange(ctx,'R512'),['nonce','status'],512);
      const statuses=ending?['ended']:reading?['ok','failed','denied']:['applied','failed','denied'];
      if(receipt.nonce!==q.nonce||!statuses.includes(receipt.status))throw invalid();
    }catch(error){
      if(!ending&&!abort.aborted&&(error.code==='ETIMEDOUT'||signal.aborted)){
        const syncing=!!s.pending;
        if(!syncing){s.n=q.n;s.pending=q.nonce}
        event.rename('Сессия · обрыв связи · '+summaryFor(name,args));
        if(syncing)throw Error('Связь ещё не восстановлена. Команда не отправлена.');
        throw Error('Связь прервалась. Следующий вызов восстановит сессию без повтора команды. Проверь журнал Ubuntu.');
      }
      clear();
      if(!signal.aborted){
        const phase=sent?'получение ответа':'отправка запроса';
        event.rename('Сессия · сбой · '+phase+' · '+(ending?'завершение сессии':summaryFor(name,args)));
      }
      if(signal.aborted)await stop(ctx);
      if(sent)throw Error(reading?'Ответ потерян. Проверь журнал Ubuntu перед повтором запроса.':uncertain);
      throw Error('Сессия MCP недоступна. Проверь её на Ubuntu. '+error.message);
    }
    s.monitor?.frame(ctx.idleFrame);
    if(ending){clear();return 'Сессия MCP завершена.'}
    if(receipt.status==='denied')throw Error('Режим на Ubuntu не разрешает эту операцию. Проверь настройки сессии MCP.');
    if(reading){
      if(receipt.status==='failed')throw Error(receipt.result?.error||'Ошибка запроса. Проверь журнал Ubuntu.');
      if(before){
        const {frames,bytes,...counts}=before;
        event.rename('Статистика MCP · ↑ '+bytes+' Б · ↓ '+receipt.result.bytes+' Б · кэш '+counts.cacheHits+' · дельты '+counts.deltas);
        return JSON.stringify({toUbuntu:{frames,bytes},fromUbuntu:receipt.result,...counts,...s.cache.info()});
      }
      const result=decodeResult(previous,receipt.result);
      if(receipt.result?._b512)event.rename((receipt.result._b512==='same'?'Из кэша · ':'Только изменения · ')+summaryFor(name,args));
      if(name==='project_summary')s.monitor?.publish(result.indexStatus);
      s.cache.put(key,result);
      s.meter.record(q,receipt,result);
      return JSON.stringify(result);
    }
    if(receipt.status==='failed')throw Error('Изменение не выполнено. Проверь журнал и путь на Ubuntu.');
    s.meter.record(q,receipt);
    return 'Изменение применено на Ubuntu. Для чтения изменений обнови снимок проекта.';
  }
  return {call,suspend:()=>grant?.monitor?.suspend(),resume:()=>grant?.monitor?.resume(),
    active:()=>!!grant,status:()=>grant?
    'Ключ MCP действует до завершения сессии. Доступ возможен только при включённой сессии Ubuntu.':
    'Ключа MCP нет.'};
}

function createEditGuest(board,options){
  const {activity,store,prepareChange,projectIdentity,createIndex,timing={}}=options;
  const execute=createOperations(options);
  let active,state;
  function set(phase,message,request=''){
    state={phase,message,request,preview:'',progress:0,...(active?.auto?{auto:true}:{}),
      ...(phase==='editing'?{mode:active.mode,git:active.git}:{})};
  }
  function finish(ctx,phase,message){
    if(active!==ctx)return;
    clearTimeout(ctx.timer);
    ctx.controller.abort();
    ctx.closed??=ctx.index?.close().catch(()=>{});
    const status=phase==='done'?'done':phase==='idle'?'cancelled':'error';
    ctx.event?.finish(status);
    ctx.recovery?.finish(status);
    active=undefined;
    set(phase,message);
  }
  function launch(ctx,operation){
    ctx.task=operation(ctx).catch(async e=>{
      if(ctx!==active)return;
      finish(ctx,'error',e.message);
      await stop(ctx);
    });
  }
  async function pair(ctx){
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
  async function listen(ctx){
    ctx.rootId=await projectIdentity(ctx.root);
    if(active!==ctx)return;
    if(!ctx.auto)return pair(ctx);
    if(ctx.rootId!==ctx.auto.rootId)throw Error('Папка проекта изменилась. Отключи автоприём и выбери её заново.');
    ctx.onFind=async tag=>{
      if(tag==='E512')return board.write(ctx.invitation,ctx.signal);
      ctx.replacing=true;
      throw Error('Клиент запросил новую сессию.');
    };
    try{
      await pair(ctx);
    }catch{
      if(ctx!==active)return;
      ctx.event.finish(ctx.replacing?'cancelled':'error');
      ctx.recovery?.finish('error');
      if(!ctx.replacing&&ctx.connected)activity.begin('Обрыв связи MCP · повторный поиск').finish('error');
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
  async function serve(ctx){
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
    ctx.cache=makeCache();
    ctx.meter=createMeter();
    let last=0,lastNonce;
    async function restart(error){
      if(ctx!==active||ctx.signal.aborted||error.code!=='ETIMEDOUT')throw error;
      ctx.recovery??=activity.begin('Восстановление сессии MCP');
      set('editing',prefix+'Восстанавливаю связь. Права и настройки сохранены.');
      state.reconnecting=true;
      // The clipboard bridge can still own all three outstanding reads. Back off rather than
      // creating more requests or a new grant. Cancellation interrupts the wait.
      await pause(timing.reconnect??1000,undefined,{signal:ctx.signal});
      if(await projectIdentity(ctx.root)!==ctx.rootId)throw Error('Папка проекта изменилась. Выбери её заново.');
    }
    async function reply(tag,payload,summary,ending=false){
      try{
        await exchange(ctx,tag,JSON.stringify(payload));
      }catch(error){
        if(ctx.signal.aborted)throw error;
        activity.begin('Сбой доставки ответа · '+summary).finish('error');
        if(ending||error.code!=='ETIMEDOUT')throw Error('Ответ не доставлен. '+error.message);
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
      if('base' in q&&(typeof q.base!=='string'||!/^[-_A-Za-z0-9]{43}$/.test(q.base)))throw invalid();
      if(!valid(q.nonce)||typeof q.sig!=='string'||!/^[-_A-Za-z0-9]{86}$/.test(q.sig)||
        !verify(null,message(ctx.id,q),ctx.publicKey,Buffer.from(q.sig,'base64url')))throw invalid();
      const sync=q.name===syncName;
      if(sync&&('base' in q||!valid(q.args?.nonce)||Object.keys(q.args).length!==1))throw invalid();
      // Only a no-op bound to the exact previous slot may repeat its number.
      if(q.n!==last+1&&!(sync&&q.n===last&&q.args.nonce===lastNonce))throw invalid();
      if(ctx.recovery||sync){
        if(await projectIdentity(ctx.root)!==ctx.rootId)throw Error('Папка проекта изменилась. Выбери её заново.');
        if(active!==ctx)return;
        (ctx.recovery??activity.begin('Восстановление сессии MCP')).finish();
        ctx.recovery=null;
        set('editing',prefix+'Связь восстановлена. Ожидаю запросы Codex.');
      }
      last=q.n;
      lastNonce=sync?q.args.nonce:q.nonce;
      if(sync){
        await reply('R512',{v:1,nonce:q.nonce,status:'ready'},'Восстановление сессии');
        continue;
      }
      // Private Studio controls share the signed sequence above. They are
      // never registered as MCP tools, batch members or file operations.
      if(q.name==='__studio_folders'||q.name==='__studio_select'){
        const listing=q.name==='__studio_folders';
        const summary=listing?'Список папок Buffer512':'Смена папки Buffer512';
        ctx.event=activity.begin(summary);
        const receipt={v:1,nonce:q.nonce,status:'denied'};
        if(ctx.auto&&!('base' in q)&&q.args&&Object.getPrototypeOf(q.args)===Object.prototype&&
           (listing?options.studioFolders&&Object.keys(q.args).length===0:
             options.studioSelect&&Object.keys(q.args).length===1&&folderId(q.args.id))){
          try{
            if(listing){
              const {active,folders}=await options.studioFolders();
              const result={active,folders:folders.map(({id,path,git})=>({id,path,git}))};
              if(result.folders.length>100||Buffer.byteLength(JSON.stringify(result))>30000)throw invalid();
              receipt.result=result;
              receipt.status='ok';
            }else{
              ctx.next=await options.studioSelect(q.args.id,ctx.signal);
              receipt.status='applied';
            }
          }catch{receipt.status='failed'}
        }
        if(ctx!==active)return;
        ctx.event.finish(['ok','applied'].includes(receipt.status)?'done':'error');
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
      let status=ending?'ended':reading?'ok':'applied', result=null;
      if(!ending&&!allowed(ctx,q.name,q.args)){
        status='denied';
        ctx.event.finish('error');
        set('editing',prefix+'Запрос отклонён. Проверь выбранный режим.');
      }else if(!ending){
        try{
          if(reading){
            result=q.name==='transfer_stats'?{frames,bytes}:await execute(ctx,q.name,q.args);
            if(ctx!==active)return;
            if(Buffer.byteLength(JSON.stringify(result))>32000)throw Error('Слишком большой ответ. Сузь запрос.');
            const key=cacheKey(q.name,q.args),previous=ctx.cache.get(key);
            ctx.cache.put(key,result);
            result=encodeResult(previous,q.base,result);
          }else{
            const plan=await prepareChange(ctx.root,q.name,q.args,{recoverable:true,rootId:ctx.rootId});
            if(ctx!==active)return;
            if((await board.read(512)).trim()==='B512 STOP '+ctx.id)throw Error('Запрос отменён.');
            if(ctx!==active)return;
            await plan.apply();
            if(ctx===active)ctx.index?.invalidate([q.args.path,q.args.new_path].filter(Boolean));
          }
          if(ctx!==active)return;
          ctx.event.finish();
          set('editing',prefix+'Готово · '+summary);
        }catch(e){
          if(ctx!==active)return;
          status='failed';
          if(reading)result={error:operationError(q.name,e)};
          ctx.event.finish('error');
          set('editing',prefix+e.message);
        }
      }
      const payload={v:1,nonce:q.nonce,status};
      if(reading)payload.result=result;
      await reply(reading?'I512':'R512',payload,summary,ending);
      if(ending){
        if(!ctx.auto)finish(ctx,'done','Сессия MCP завершена.');
        return;
      }
    }
  }
  function start(root,auto){
    const controller=new AbortController();
    active={id:nonce(),root,auto,board,store,platform:'linux',op:'change',
      timing:auto?{...timing,wait:Infinity}:{wait:120000,...timing},signal:controller.signal,controller,
      event:activity.begin(auto?'Автоприём сессии MCP':'Согласование сессии MCP')};
    set('pairing',auto?'Ожидаю подключения Codex. Вызови start_edit_session.':
      'Вызови start_edit_session в Codex, затем сравни код.');
    launch(active,listen);
  }
  async function handle({action,text,auto}){
    const ctx=active;
    if(!ctx&&action==='mcpStartEdits'){
      if(!projectIdentity||!prepareChange||typeof text!=='string'||!text.startsWith('/')){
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
module.exports={createEditGuest,createEditClient};
