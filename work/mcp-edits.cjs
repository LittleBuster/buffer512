'use strict';
// A separate, foreground-only grant for project changes. Each grant pins a
// local root and a fresh public key. Reading a snapshot never creates a grant.
const {randomBytes,generateKeyPairSync,createPublicKey,createHash,sign,verify}=require('node:crypto');
const {setTimeout:pause}=require('node:timers/promises');
const {validateChange}=require('./mcp-tools.cjs');
const {decode,exchange,stop}=require('./mcp-link.cjs');
const nonce=()=>randomBytes(12).toString('base64url');
const valid=s=>typeof s==='string'&&/^[-_A-Za-z0-9]{16}$/.test(s);
const code=(id,key)=>String(createHash('sha256').update('B512 edits 1 '+id+' '+key)
  .digest().readUInt32BE(0)%100000000).padStart(8,'0');
const message=(id,q)=>Buffer.from(JSON.stringify(['B512 edits 1',id,q.n,q.nonce,q.name,q.args]));
const expired='Сессия правок истекла. Открой новую на Ubuntu.';
const invalid=()=>Error('Подпись или номер правки не совпадает. Сессия закрыта.');
const ttl=timing=>timing.editTTL??1800000;
const startHint='На Ubuntu выбери папку и нажми «Сессия правок», затем вызови start_edit_session.';
const uncertain='Статус правки не получен. Проверь файл на Ubuntu перед повтором.';

function createEditClient(board,{store,timing={}}){
  let grant,timer;
  function clear(){
    clearTimeout(timer);
    grant=undefined;
  }
  async function start(abort,report){
    if(grant)throw Error('Сначала заверши предыдущую сессию правок через end_edit_session.');
    report(startHint);
    const signal=AbortSignal.any([abort,AbortSignal.timeout(timing.total??75000)]);
    const deadline=Date.now()+(timing.invite??45000);
    let id;
    do{
      signal.throwIfAborted();
      const m=/^B512 EDIT ([-_A-Za-z0-9]{16})$/.exec((await board.read(512)).trim());
      if(m){id=m[1];break}
      await pause(timing.invitePoll??180,undefined,{signal});
    }while(Date.now()<deadline);
    if(!id)throw Error(startHint);
    const {publicKey,privateKey}=generateKeyPairSync('ed25519');
    const key=publicKey.export({format:'der',type:'spki'}).toString('base64url');
    await exchange({id,board,signal,timing,store,platform:'darwin'},'E512',JSON.stringify({v:1,key}));
    grant={id,privateKey,n:0,expires:Date.now()+ttl(timing)};
    timer=setTimeout(clear,ttl(timing));
    timer.unref?.();
    return 'Код сверки '+code(id,key)+'. Сравни его с Ubuntu, проверь папку и один раз разреши правки там. '+
      'Дальше изменения и удаления выполняются без отдельных подтверждений. Корзина проекта — .buffer512-trash.';
  }
  async function call(name,args,abort,report,event){
    const ending=name==='end_edit_session';
    if(ending||name==='start_edit_session'){
      if(!args||Object.getPrototypeOf(args)!==Object.prototype||Object.keys(args).length)
        throw Error('Команда не принимает параметры.');
      if(!ending)return start(abort,report);
    }else event.rename('Сессия · '+validateChange(name,args));
    const s=grant;
    if(!s)throw Error(startHint);
    if(Date.now()>=s.expires){clear();throw Error(expired)}
    const q={v:1,n:s.n+1,nonce:nonce(),name,args};
    q.sig=sign(null,message(s.id,q),s.privateKey).toString('base64url');
    const data=JSON.stringify(q);
    if(Buffer.byteLength(data)>65536)throw Error('Размер запроса с параметрами больше 64 КиБ.');
    const signal=AbortSignal.any([abort,AbortSignal.timeout(timing.total??230000)]);
    const ctx={id:s.id,board,signal,timing:{wait:30000,...timing},store,platform:'darwin',op:'change',connected:true};
    let sent=false,receipt;
    try{
      if((await board.read(512)).trim()==='B512 STOP '+s.id)throw Error('Сессия закрыта на Ubuntu.');
      report(ending?'Завершаю правки…':'Ожидаю результат изменения на Ubuntu…');
      await exchange(ctx,'W512',data);
      sent=true;
      s.n=q.n;
      receipt=decode(await exchange(ctx,'R512'),['nonce','status'],512);
      if(receipt.nonce!==q.nonce||!(ending?['ended']:['applied','failed']).includes(receipt.status))throw invalid();
    }catch(error){
      clear();
      if(signal.aborted)await stop(ctx);
      if(sent)throw Error(uncertain);
      throw Error('Сессия правок недоступна. Проверь её на Ubuntu. '+error.message);
    }
    if(ending){clear();return 'Сессия правок завершена.'}
    if(receipt.status==='failed')throw Error('Изменение не выполнено. Проверь журнал и путь на Ubuntu.');
    return 'Изменение применено на Ubuntu. Для чтения изменений обнови снимок проекта.';
  }
  return {call,active:()=>!!grant,status:()=>grant?
    'Ключ правок до '+new Date(grant.expires).toISOString()+'. Доступ действует только при включённой сессии Ubuntu.':
    'Ключа правок нет.'};
}

function createEditGuest(board,{activity,store,prepareChange,projectIdentity,timing={}}){
  let active,state;
  function set(phase,message,request=''){
    state={phase,message,request,preview:'',progress:0};
  }
  function finish(ctx,phase,message){
    if(active!==ctx)return;
    clearTimeout(ctx.timer);
    ctx.controller.abort();
    ctx.event?.finish(phase==='done'?'done':phase==='idle'?'cancelled':'error');
    active=undefined;
    set(phase,message);
  }
  function launch(ctx,operation){
    ctx.task=operation(ctx).catch(async e=>{
      if(ctx!==active)return;
      finish(ctx,'error',ctx.signal.aborted?expired:e.message);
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
    set('confirmEdits','Сравни код с ответом Codex. При совпадении разреши правки только для выбранного проекта.',
      'Код сверки '+code(ctx.id,key));
    ctx.timer=setTimeout(()=>finish(ctx,'error','Время сверки истекло.'),timing.review??120000);
    ctx.timer.unref?.();
  }
  async function serve(ctx){
    const duration=ttl(timing);
    ctx.expires=Date.now()+duration;
    ctx.timer=setTimeout(()=>{
      if(active===ctx)finish(ctx,'error',expired);
    },duration);
    ctx.timer.unref?.();
    const until=new Date(ctx.expires).toLocaleTimeString('ru-RU');
    const prefix='Правки разрешены до '+until+'. ';
    set('editing',prefix+'Ожидаю подписанное изменение из Codex.');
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
      const summary=ending?'Завершение сессии правок':validateChange(q.name,q.args);
      ctx.event=activity.begin(summary);
      set('editing',prefix+summary);
      let status=ending?'ended':'applied';
      if(!ending){
        try{
          const plan=await prepareChange(ctx.root,q.name,q.args,{recoverable:true,rootId:ctx.rootId});
          if(ctx!==active||Date.now()>=ctx.expires)return;
          if((await board.read(512)).trim()==='B512 STOP '+ctx.id)throw Error('Запрос отменён.');
          if(ctx!==active||Date.now()>=ctx.expires)return;
          await plan.apply();
          ctx.event.finish();
          if(active!==ctx)return;
          set('editing',prefix+'Готово · '+summary);
        }catch(e){
          if(ctx!==active)return;
          status='failed';
          ctx.event.finish('error');
          set('editing',prefix+e.message);
        }
      }
      await exchange(ctx,'R512',JSON.stringify({v:1,nonce:q.nonce,status}));
      if(ending){finish(ctx,'done','Сессия правок завершена.');return}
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
        event:activity.begin('Согласование сессии правок')};
      set('pairing','Вызови start_edit_session в Codex, затем сравни код.');
      launch(active,pair);
    }else if(ctx&&action==='mcpEnableEdits'&&state.phase==='confirmEdits'){
      clearTimeout(ctx.timer);
      ctx.timing={wait:ttl(timing)+1000,...timing};
      launch(ctx,serve);
    }else if(action==='mcpCancel'){
      if(ctx){
        finish(ctx,'idle','Правки остановлены.');
        await ctx.task;
        if(ctx.invitation)await stop(ctx);
      }else set('idle','Сессия закрыта.');
    }
    return state;
  }
  return {handle,busy:()=>!!active};
}
module.exports={createEditGuest,createEditClient};
