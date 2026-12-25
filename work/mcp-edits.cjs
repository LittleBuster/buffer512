'use strict';
// A separate, foreground-only grant for project changes. Each grant pins a
// local root and a fresh public key. Reading a snapshot never creates a grant.
const {randomBytes,generateKeyPairSync,createPublicKey,createHash,sign,verify}=require('node:crypto');
const {setTimeout:pause}=require('node:timers/promises');
const {isIndex,validateIndex}=require('./index-tools.cjs');
const {isGit,gitReadOnly,validateGit}=require('./git-tools.cjs');
const {validateChange}=require('./mcp-tools.cjs');
const {decode,exchange,stop}=require('./mcp-link.cjs');
const nonce=()=>randomBytes(12).toString('base64url');
const valid=s=>typeof s==='string'&&/^[-_A-Za-z0-9]{16}$/.test(s);
const code=(id,key)=>String(createHash('sha256').update('B512 edits 1 '+id+' '+key)
  .digest().readUInt32BE(0)%100000000).padStart(8,'0');
const message=(id,q)=>Buffer.from(JSON.stringify(['B512 edits 1',id,q.n,q.nonce,q.name,q.args]));
const invalid=()=>Error('Подпись или номер правки не совпадает. Сессия закрыта.');
const modes=new Map([['mcpEnableEdits','edits'],['mcpEnableIndex','index'],['mcpEnableBoth','both']]);
const summaryFor=(name,args)=>isIndex(name)?validateIndex(name,args):isGit(name)?validateGit(name,args):validateChange(name,args);
const startHint='На Ubuntu выбери папку и нажми «Сессия MCP», затем вызови start_edit_session.';
const uncertain='Статус правки не получен. Проверь файл на Ubuntu перед повтором.';

function createEditClient(board,{store,timing={}}){
  let grant;
  function clear(){
    grant=undefined;
  }
  async function start(abort,report){
    report(startHint);
    const signal=AbortSignal.any([abort,AbortSignal.timeout(timing.total??75000)]);
    const deadline=Date.now()+(timing.invite??45000);
    let id;
    do{
      signal.throwIfAborted();
      const m=/^B512 EDIT ([-_A-Za-z0-9]{16})$/.exec((await board.read(512)).trim());
      if(m&&m[1]!==grant?.id){id=m[1];break}
      await pause(timing.invitePoll??180,undefined,{signal});
    }while(Date.now()<deadline);
    if(!id)throw Error(grant?'Сессия уже открыта. Заверши её через end_edit_session.':startHint);
    clear();
    const {publicKey,privateKey}=generateKeyPairSync('ed25519');
    const key=publicKey.export({format:'der',type:'spki'}).toString('base64url');
    await exchange({id,board,signal,timing,store,platform:'darwin'},'E512',JSON.stringify({v:1,key}));
    grant={id,privateKey,n:0};
    return 'Код сверки '+code(id,key)+'. Сравни его с Ubuntu, проверь папку, выбери режим и нажми «Разрешить». '+
      'Операции выбранного режима разрешены до завершения сессии. Для работы с репозиторием включи Git на Ubuntu.';
  }
  async function call(name,args,abort,report,event){
    const ending=name==='end_edit_session',reading=isIndex(name)||isGit(name);
    if(ending||name==='start_edit_session'){
      if(!args||Object.getPrototypeOf(args)!==Object.prototype||Object.keys(args).length)
        throw Error('Команда не принимает параметры.');
      if(!ending)return start(abort,report);
    }else event.rename('Сессия · '+summaryFor(name,args));
    const s=grant;
    if(!s)throw Error(startHint);
    const q={v:1,n:s.n+1,nonce:nonce(),name,args};
    q.sig=sign(null,message(s.id,q),s.privateKey).toString('base64url');
    const data=JSON.stringify(q);
    if(Buffer.byteLength(data)>65536)throw Error('Размер запроса с параметрами больше 64 КиБ.');
    const signal=AbortSignal.any([abort,AbortSignal.timeout(timing.total??230000)]);
    const ctx={id:s.id,board,signal,timing:{wait:reading?190000:30000,...timing},store,platform:'darwin',op:'change',connected:true};
    let sent=false,receipt;
    try{
      if((await board.read(512)).trim()==='B512 STOP '+s.id)throw Error('Сессия закрыта на Ubuntu.');
      report(ending?'Завершаю сессию…':reading?'Ожидаю результат запроса на Ubuntu…':'Ожидаю результат изменения на Ubuntu…');
      await exchange(ctx,'W512',data);
      sent=true;
      s.n=q.n;
      receipt=reading?decode(await exchange(ctx,'I512'),['nonce','status','result'],32768):
        decode(await exchange(ctx,'R512'),['nonce','status'],512);
      const statuses=ending?['ended']:reading?['ok','failed','denied']:['applied','failed','denied'];
      if(receipt.nonce!==q.nonce||!statuses.includes(receipt.status))throw invalid();
    }catch(error){
      clear();
      if(signal.aborted)await stop(ctx);
      if(sent)throw Error(reading?'Ответ потерян. Проверь журнал Ubuntu перед повтором запроса.':uncertain);
      throw Error('Сессия MCP недоступна. Проверь её на Ubuntu. '+error.message);
    }
    if(ending){clear();return 'Сессия MCP завершена.'}
    if(receipt.status==='denied')throw Error('Режим на Ubuntu не разрешает эту операцию. Проверь настройки сессии MCP.');
    if(reading){
      if(receipt.status==='failed')throw Error(receipt.result?.error||'Ошибка запроса. Проверь журнал Ubuntu.');
      return JSON.stringify(receipt.result);
    }
    if(receipt.status==='failed')throw Error('Изменение не выполнено. Проверь журнал и путь на Ubuntu.');
    return 'Изменение применено на Ubuntu. Для чтения изменений обнови снимок проекта.';
  }
  return {call,active:()=>!!grant,status:()=>grant?
    'Ключ MCP действует до завершения сессии. Доступ возможен только при включённой сессии Ubuntu.':
    'Ключа MCP нет.'};
}

function createEditGuest(board,{activity,store,prepareChange,projectIdentity,createIndex,runGit,timing={}}){
  let active,state;
  function set(phase,message,request=''){
    state={phase,message,request,preview:'',progress:0,...(phase==='editing'?{mode:active.mode,git:active.git}:{})};
  }
  function finish(ctx,phase,message){
    if(active!==ctx)return;
    clearTimeout(ctx.timer);
    ctx.controller.abort();
    ctx.closed=ctx.index?.close().catch(()=>{});
    ctx.event?.finish(phase==='done'?'done':phase==='idle'?'cancelled':'error');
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
    ctx.rootId=await projectIdentity(ctx.root);
    if(active!==ctx)return;
    ctx.invitation='B512 EDIT '+ctx.id;
    await board.write(ctx.invitation);
    const {key}=decode(await exchange(ctx,'E512'),['key'],512);
    if(typeof key!=='string'||!/^[-_A-Za-z0-9]{59}$/.test(key))throw invalid();
    const publicKey=createPublicKey({key:Buffer.from(key,'base64url'),format:'der',type:'spki'});
    if(publicKey.asymmetricKeyType!=='ed25519')throw invalid();
    if(active!==ctx)return;
    ctx.publicKey=publicKey;
    set('confirmEdits','Сравни код с ответом Codex. При совпадении выбери права для этой папки.',
      'Код сверки '+code(ctx.id,key));
    ctx.timer=setTimeout(()=>finish(ctx,'error','Время сверки истекло.'),timing.review??120000);
    ctx.timer.unref?.();
  }
  async function serve(ctx){
    const prefix=({edits:'Только правки',index:'Только индекс',both:'Индекс и правки'})[ctx.mode]+(ctx.git?' + Git':'')+' · ';
    if(ctx.mode!=='edits'){
      if(!createIndex)throw Error('Индекс недоступен. Обнови приложение Ubuntu.');
      ctx.index=createIndex(ctx.root,{rootId:ctx.rootId,signal:ctx.signal});
    }
    set('editing',prefix+'Ожидаю запросы Codex до завершения сессии.');
    ctx.event.finish();
    ctx.connected=true;
    let last=0;
    while(active===ctx){
      const q=decode(await exchange(ctx,'W512'),['n','nonce','name','args','sig'],65536);
      if(ctx!==active)return;
      if(q.n!==last+1||!valid(q.nonce)||typeof q.sig!=='string'||!/^[-_A-Za-z0-9]{86}$/.test(q.sig)||
        !verify(null,message(ctx.id,q),ctx.publicKey,Buffer.from(q.sig,'base64url')))throw invalid();
      last=q.n;
      const ending=q.name==='end_edit_session';
      if(ending&&(!q.args||Object.keys(q.args).length))throw invalid();
      const git=isGit(q.name),indexed=isIndex(q.name),reading=git||indexed;
      const summary=ending?'Завершение сессии MCP':summaryFor(q.name,q.args);
      ctx.event=activity.begin(summary);
      set('editing',prefix+summary);
      let status=ending?'ended':reading?'ok':'applied', result=null;
      const allowed=git?ctx.git&&(gitReadOnly(q.name)||ctx.mode!=='index'):indexed?!!ctx.index:ctx.mode!=='index';
      if(!ending&&!allowed){
        status='denied';
        ctx.event.finish('error');
        set('editing',prefix+'Запрос отклонён. Проверь выбранный режим.');
      }else if(!ending){
        try{
          if(git){
            if(!runGit||await projectIdentity(ctx.root)!==ctx.rootId)throw Error('Репозиторий недоступен.');
            if(ctx!==active)return;
            try{result=await runGit(ctx.root,q.name,q.args,{rootId:ctx.rootId,signal:ctx.signal})}
            finally{
              // Staging, committing and fetching leave the working tree alone.
              // A failed rebase may already have written conflict markers.
              if(ctx===active&&['git_switch','git_pull','git_rebase','git_rebase_continue','git_rebase_abort'].includes(q.name))
                ctx.index?.invalidate();
            }
          }else if(indexed){
            result=await ctx.index.query(q.name,q.args);
          }else{
            const plan=await prepareChange(ctx.root,q.name,q.args,{recoverable:true,rootId:ctx.rootId});
            if(ctx!==active)return;
            if((await board.read(512)).trim()==='B512 STOP '+ctx.id)throw Error('Запрос отменён.');
            if(ctx!==active)return;
            await plan.apply();
            if(ctx===active)ctx.index?.invalidate([q.args.path,q.args.new_path].filter(Boolean));
          }
          if(ctx!==active)return;
          if(reading&&Buffer.byteLength(JSON.stringify(result))>32000)throw Error('Слишком большой ответ. Сузь запрос.');
          ctx.event.finish();
          set('editing',prefix+'Готово · '+summary);
        }catch(e){
          if(ctx!==active)return;
          status='failed';
          if(reading)result={error:git&&e.constructor.name==='GitError'?e.message:
            git?'Проверь репозиторий и журнал Ubuntu.':'Проверь индекс, путь к исходнику и журнал Ubuntu.'};
          ctx.event.finish('error');
          set('editing',prefix+e.message);
        }
      }
      const payload={v:1,nonce:q.nonce,status};
      if(reading)payload.result=result;
      await exchange(ctx,reading?'I512':'R512',JSON.stringify(payload));
      if(ending){finish(ctx,'done','Сессия MCP завершена.');return}
    }
  }
  async function handle({action,text}){
    const ctx=active;
    if(!ctx&&action==='mcpStartEdits'){
      if(!projectIdentity||!prepareChange||typeof text!=='string'||!text.startsWith('/')){
        set('error','Выбери папку проекта на Ubuntu.');return state;
      }
      const controller=new AbortController();
      active={id:nonce(),root:text,board,store,platform:'linux',op:'change',
        timing:{wait:120000,...timing},signal:controller.signal,controller,
        event:activity.begin('Согласование сессии MCP')};
      set('pairing','Вызови start_edit_session в Codex, затем сравни код.');
      launch(active,pair);
    }else if(ctx&&state.phase==='confirmEdits'&&typeof action==='string'&&modes.has(action.replace(/Git$/,''))){
      clearTimeout(ctx.timer);
      ctx.mode=modes.get(action.replace(/Git$/,''));
      ctx.git=action.endsWith('Git');
      // Only waiting for the next command is unbounded. Packet timeouts
      // still apply as soon as the start frame arrives.
      ctx.timing={...timing,wait:Infinity};
      launch(ctx,serve);
    }else if(action==='mcpCancel'){
      if(ctx){
        finish(ctx,'idle','Сессия остановлена.');
        await ctx.task;
        await ctx.closed;
        if(ctx.invitation)await stop(ctx);
      }else set('idle','Сессия закрыта.');
    }
    return state;
  }
  return {handle,busy:()=>!!active};
}
module.exports={createEditGuest,createEditClient};
