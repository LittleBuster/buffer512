'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {randomBytes,randomUUID,generateKeyPairSync,sign}=require('node:crypto');
const {setTimeout:pause}=require('node:timers/promises');
const {createActivity}=require('../../dist/mcp/mcp-activity.cjs');
const {createIndexMonitor}=require('../../dist/mcp/index-monitor.cjs');
const {createSessionClient,createSessionGuest}=require('../../dist/mcp/mcp-session.cjs');
const {createEditGuest}=require('../../dist/mcp/mcp-edits.cjs');
const {exchange}=require('../../dist/mcp/mcp-link.cjs');
const {makeNativeClipboard}=require('../../dist/transport/native.cjs');
const {prepareChange,projectIdentity}=require('../../dist/edits/project-change.cjs');
const {decode,transferTimeout}=require('../../dist/transport/protocol.cjs');

const timing={poll:2,tick:4,retry:60,handshake:650,watchdog:1200,wait:2000,
  finish:160,invite:250,invitePoll:8,total:3200,review:3500};
const example={path:'main.c',content:'// REMOTE_BODY\nint oldValue;\n'};
const original='// LOCAL_PREVIEW_ONLY\nint unchanged;\n';

function fixture(t,opts={}) {
  const temp=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-edits-')));
  const root=join(temp,'project'),path=join(root,example.path);
  fs.mkdirSync(root);
  const clip={text:'ordinary text'},writes={guest:[],a:[],b:[]};
  const board=side=>({backend:'mock',
    async read(){return clip.text},
    async write(frame){writes[side].push(frame);clip.text=frame}
  });
  const control=new AbortController(), prepared=[],activities=[];
  const options={version:'1.5.1',timing:{...timing,...opts.timing},runGit:opts.runGit,createIndex:opts.createIndex,
    runMemory:opts.runMemory,runEdit:opts.runEdit};
  const guestLog=createActivity();
  const guestBoard=opts.wrapGuest?opts.wrapGuest(board('guest')):board('guest');
  const guest=(opts.direct?createEditGuest:createSessionGuest)(guestBoard,{...options,projectIdentity,activity:guestLog,
    studioFolders:opts.studioFolders,studioSelect:opts.studioSelect,
    prepareChange:async(...values)=>{
      prepared.push(values[1]);
      return (opts.prepareChange??prepareChange)(...values);
    }
  });
  function client(side){
    const activity=createActivity();
    activities.push(activity);
    const indexMonitor=opts.monitor?createIndexMonitor(temp):undefined;
    const invoke=createSessionClient(board(side),{...options,activity,sessionEditsOnly:true,indexMonitor});
    return (name,args={})=>invoke(name,args,control.signal);
  }
  const call=client('a');
  let seq=0;
  async function send(action='mcpState',text){
    const reply=await guest.handle({seq:++seq,action,text});
    return opts.direct?{...reply,log:guestLog.list()}:reply.mcp;
  }
  async function wait(phase){
    const until=Date.now()+4500;
    while(Date.now()<until){
      const state=await send();
      if(state.phase===phase)return state;
      assert.notEqual(state.phase,'error',state.message);
      await pause(5);
    }
    throw Error('timeout '+phase);
  }
  async function pair(){
    assert.equal((await send('mcpStartEdits',root)).phase,'pairing');
    const reply=await call('start_edit_session');
    const state=await wait('confirmEdits');
    const code=reply.match(/\b\d{8}\b/)?.[0];
    assert.ok(code,'missing eight-digit comparison code');
    assert.ok(state.request.includes(code));
    assert.deepEqual(prepared,[]);
    return code;
  }
  async function enable(){
    await pair();
    await send('mcpEnableEdits');
    await wait('editing');
    assert.equal(guest.busy(),true);
  }
  t.after(async()=>{
    control.abort();
    await send('mcpCancel');
    fs.rmSync(temp,{force:true,recursive:true});
    for(const frames of Object.values(writes)){
      assert.ok(frames.every(frame=>Buffer.byteLength(frame)<=512),'oversized clipboard packet');
    }
    const logs=JSON.stringify([activities.map(a=>a.list()),(await send()).log]);
    assert.ok(!logs.includes(root));
    assert.doesNotMatch(logs,/REMOTE_BODY|LOCAL_PREVIEW_ONLY|PRIVATE_ERROR|oldValue|newValue/);
  });
  return {root,temp,path,clip,writes,guest,call,client,send,wait,pair,enable,prepared,control,board};
}

async function studio(f,automatic=true){
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'der',type:'spki'}).toString('base64url');
  const auto=automatic?{rootId:await projectIdentity(f.root),git:false}:undefined;
  await f.guest.handle({action:'mcpStartEdits',text:f.root,auto});
  for(let n=0;n<200&&!f.clip.text.startsWith('B512 EDIT ');n++)await pause(5);
  assert.match(f.clip.text,/^B512 EDIT /);
  const id=f.clip.text.split(' ')[2];
  const ctx={id,board:f.board('a'),timing,platform:'darwin',signal:f.control.signal};
  await exchange(ctx,'E512',JSON.stringify({v:1,key}));
  if(!automatic){
    await f.wait('confirmEdits');
    await f.send('mcpEnableBothGit');
  }
  await f.wait('editing');
  let n=0;
  async function request(name,args,drop=false){
    const nonce=randomBytes(12).toString('base64url');
    const data=Buffer.from(JSON.stringify(['B512 edits 1',id,++n,nonce,name,args]));
    const sig=sign(null,data,privateKey).toString('base64url');
    await exchange(ctx,'W512',JSON.stringify({v:1,n,nonce,name,args,sig}));
    if(drop)return;
    const reply=JSON.parse(await exchange(ctx,'R512'));
    assert.equal(reply.nonce,nonce);
    return reply.status;
  }
  return {id,request};
}

for(const automatic of [false,true])test('private folder controls enforce auto acceptance and strict arguments, auto='+automatic,async t=>{
  let calls=0;
  const f=fixture(t,{direct:true,createIndex:()=>({async close(){}}),
    studioFolders:()=>{calls++},studioSelect:()=>{calls++}});
  const {request}=await studio(f,automatic);
  assert.equal(await request('__studio_folders',automatic?{extra:true}:{}),'denied');
  assert.equal(await request('__studio_select',automatic?{id:f.root}:{id:randomUUID()}),'denied');
  assert.equal(await request('__studio_select',{id:randomUUID(),path:f.root}),'denied');
  assert.equal(calls,0);
  assert.deepEqual(f.prepared,[]);
});

test('lost Studio selection receipt closes the old index and reopens only the selected root',async t=>{
  const selected=randomUUID(),closed=[],opened=[];
  let calls=0;
  const f=fixture(t,{direct:true,timing:{reconnect:30},
    createIndex:root=>{opened.push(root);return {async close(){closed.push(root)}}},
    studioSelect:async(id,signal)=>{
      assert.equal(id,selected);
      signal.throwIfAborted();
      calls++;
      return {root:other,auto:{rootId:await projectIdentity(other),git:true}};
    },
    wrapGuest:board=>({...board,async write(frame){
      if(frame.startsWith('R512 S '))throw Error('dropped receipt');
      await board.write(frame);
    }})});
  const other=join(f.temp,'other');
  fs.mkdirSync(other);
  const {id,request}=await studio(f);
  await request('__studio_select',{id:selected},true);
  for(let n=0;n<200&&!f.clip.text.startsWith('B512 EDIT ');n++)await pause(5);
  assert.match(f.clip.text,/^B512 EDIT /);
  assert.notEqual(f.clip.text,'B512 EDIT '+id);
  assert.deepEqual(closed,[f.root]);
  assert.match(await f.call('start_edit_session'),/правки и Git/);
  assert.deepEqual(opened,[f.root,other]);
  assert.equal(calls,1);
});

// Inspect real decoded acknowledgements instead of searching compressed packets.
function payload(frames,tag){
  const first=frames.find(s=>s.startsWith(tag+' S '));
  assert.ok(first,'missing '+tag+' payload');
  const [,,,count,bytes,sha]=first.split(' ');
  const parts=[];
  for(const frame of frames.filter(s=>s.startsWith(tag+' D '))){
    const [,,,index,data]=frame.split(' ');
    parts[Number(index)-1]=data;
  }
  assert.equal(parts.length,Number(count));
  return JSON.parse(decode(parts,Number(bytes),sha));
}

async function change(f,name,args={},status='applied'){
  const sent=f.writes.a.length,received=f.writes.guest.length;
  if(status==='failed'){
    await assert.rejects(f.call(name,args),e=>{
      assert.doesNotMatch(e.message,/PRIVATE_ERROR|LOCAL_PREVIEW_ONLY|REMOTE_BODY/);
      assert.ok(!e.message.includes(f.root));
      return true;
    });
  }else{
    const reply=await f.call(name,args);
    assert.match(reply,status==='ended'?/завершена/:/применено/);
    assert.doesNotMatch(reply,/REMOTE_BODY|LOCAL_PREVIEW_ONLY|PRIVATE_ERROR/);
  }
  const request=payload(f.writes.a.slice(sent),'W512');
  assert.equal(request.name,name);
  assert.deepEqual(request.args,args);
  assert.ok(Number.isSafeInteger(request.n));
  assert.ok(request.sig && request.nonce);
  const receipt=payload(f.writes.guest.slice(received),'R512');
  if(status==='failed'){
    assert.match(receipt.result.code,/^[a-z_]+$/);
    assert.ok(receipt.result.error);
    assert.doesNotMatch(JSON.stringify(receipt.result),/PRIVATE_ERROR|REMOTE_BODY|LOCAL_PREVIEW_ONLY/);
    delete receipt.result;
  }
  assert.deepEqual(receipt,{v:1,nonce:request.nonce,status});
  return request;
}

test('pairing is not write permission. Only a local enable can start an editing session',async t=>{
  const f=fixture(t);
  await assert.rejects(f.call('create_file',example));
  assert.equal(f.clip.text,'ordinary text');
  const code=await f.pair();
  for(const action of ['mcpShare','mcpApprove','mcpApplyChange']){
    assert.equal((await f.send(action)).phase,'confirmEdits');
  }
  assert.ok((await f.send()).log.every(row=>!row.action.includes(code)));
  await assert.rejects(f.call('create_file',example));
  assert.deepEqual(f.prepared,[]);
  assert.equal(fs.existsSync(f.path),false);
  assert.equal((await f.send('mcpCancel')).phase,'idle');
  assert.notEqual((await f.send('mcpEnableEdits')).phase,'editing');
  assert.equal(f.guest.busy(),false);
});

test('one local approval permits six project operations with verified receipts and recoverable old contents',async t=>{
  const f=fixture(t);
  await f.enable();
  const content=example.content+'// '+randomBytes(3200).toString('hex')+' Пример\n';
  const after=content.replace('oldValue','newValue');
  const file=join(f.root,'src','main.c'),moved=join(f.root,'src','renamed.c');
  const actions=[
    ['create_directory',{path:'src'}],
    ['create_file',{path:'src/main.c',content}],
    ['edit_file',{path:'src/main.c',old_text:'oldValue',new_text:'newValue'}],
    ['rename_file',{path:'src/main.c',new_path:'src/renamed.c'}],
    ['delete_file',{path:'src/renamed.c'}],
    ['remove_directory',{path:'src'}]
  ];
  let last;
  for(const [name,args] of actions){
    const sent=f.writes.a.length;
    const request=await change(f,name,args);
    if(last){
      assert.ok(request.n>last.n);
      assert.notEqual(request.nonce,last.nonce);
    }
    last=request;
    await f.wait('editing');
    if(name==='create_directory')assert.ok(fs.statSync(join(f.root,'src')).isDirectory());
    if(name==='create_file'){
      assert.ok(f.writes.a.slice(sent).filter(s=>s.startsWith('W512 D ')).length>10);
      assert.equal(fs.readFileSync(file,'utf8'),content);
    }
    if(name==='edit_file')assert.equal(fs.readFileSync(file,'utf8'),after);
    if(name==='rename_file'){
      assert.equal(fs.existsSync(file),false);
      assert.equal(fs.readFileSync(moved,'utf8'),after);
    }
    if(name==='delete_file')assert.equal(fs.existsSync(moved),false);
    if(name==='remove_directory')assert.equal(fs.existsSync(join(f.root,'src')),false);
  }
  assert.deepEqual(f.prepared,actions.map(([name])=>name));
  const trash=join(f.root,'.buffer512-trash');
  const backups=fs.readdirSync(trash,{recursive:true}).map(path=>join(trash,path))
    .filter(path=>fs.lstatSync(path).isFile()).map(path=>fs.readFileSync(path,'utf8'));
  assert.ok(backups.includes(content),'original source missing from trash');
  assert.ok(backups.includes(after),'deleted source missing from trash');
  await change(f,'end_edit_session',{},'ended');
  await f.wait('done');
  assert.equal(f.guest.busy(),false);
  await assert.rejects(f.call('create_file',example));
  assert.equal(fs.existsSync(f.path),false);
});

test('a different MCP client cannot inherit permission from an active session',async t=>{
  const f=fixture(t);
  await f.enable();
  const other=f.client('b');
  await assert.rejects(other('create_file',example));
  assert.deepEqual(f.writes.b,[]);
  assert.deepEqual(f.prepared,[]);
  assert.equal(fs.existsSync(f.path),false);
  await change(f,'create_file',example);
  assert.equal(fs.readFileSync(f.path,'utf8'),example.content);
});

test('local revocation stops writes and blocks late confirmations',async t=>{
  const f=fixture(t);
  fs.writeFileSync(f.path,original);
  await f.enable();
  assert.equal((await f.send('mcpCancel')).phase,'idle');
  assert.notEqual((await f.send('mcpEnableEdits')).phase,'editing');
  await assert.rejects(f.call('delete_file',{path:example.path}));
  assert.deepEqual(f.prepared,[]);
  assert.equal(fs.readFileSync(f.path,'utf8'),original);
});

test('direct guest discards a prepared disk operation when revoked before commit',async t=>{
  const ready=Promise.withResolvers(),resume=Promise.withResolvers();
  const f=fixture(t,{direct:true,prepareChange:async(...args)=>{
    const plan=await prepareChange(...args);
    ready.resolve();
    await resume.promise;
    return plan;
  }});
  fs.writeFileSync(f.path,original);
  await f.enable();
  const task=assert.rejects(f.call('delete_file',{path:example.path}));
  let cancel;
  try{
    await Promise.race([ready.promise,task.then(()=>assert.fail('disk operation not prepared'))]);
    cancel=f.send('mcpCancel');
  }finally{resume.resolve()}
  assert.equal((await cancel).phase,'idle');
  f.control.abort();
  await task;
  assert.equal(fs.readFileSync(f.path,'utf8'),original);
  assert.deepEqual(fs.readdirSync(f.root),[example.path]);
});

test('direct guest discards an expired comparison code and ignores a late enable',async t=>{
  const f=fixture(t,{direct:true,timing:{review:300}});
  await f.pair();
  await f.wait('error');
  assert.equal(f.guest.busy(),false);
  assert.notEqual((await f.send('mcpEnableEdits')).phase,'editing');
  assert.deepEqual(f.prepared,[]);
  assert.equal(fs.existsSync(f.path),false);
});

test('an idle granted session survives a year, but explicit end still revokes access',async t=>{
  const f=fixture(t);
  await f.enable();
  const now=Date.now.bind(Date);
  t.mock.method(Date,'now',()=>now()+365*86400000);
  await pause(40);
  assert.equal((await f.send()).phase,'editing');
  await change(f,'create_file',example);
  await change(f,'end_edit_session',{},'ended');
  await f.wait('done');
  await assert.rejects(f.call('delete_file',{path:example.path}));
  assert.equal(fs.readFileSync(f.path,'utf8'),example.content);
});

test('session-only writes never fall back to a manual change invitation',async t=>{
  const f=fixture(t);
  await f.send('mcpListenChange',f.root);
  await f.wait('waiting');
  const invitation=f.clip.text;
  await assert.rejects(f.call('create_file',example));
  assert.equal(f.clip.text,invitation);
  assert.deepEqual(f.prepared,[]);
  assert.equal(fs.existsSync(f.path),false);
});

test('local preparation failures only return a fixed failure receipt and no source or local exception',async t=>{
  const f=fixture(t,{prepareChange:async root=>{throw Error('PRIVATE_ERROR '+root+' '+original)}});
  fs.writeFileSync(f.path,original);
  await f.enable();
  await change(f,'edit_file',{path:example.path,old_text:'unchanged',new_text:'newValue'},'failed');
  assert.equal(fs.readFileSync(f.path,'utf8'),original);
});

test('replacing the selected directory after approval cannot redirect subsequent writes',async t=>{
  const f=fixture(t);
  await f.enable();
  fs.renameSync(f.root,join(f.temp,'previous'));
  fs.mkdirSync(f.root);
  await assert.rejects(f.call('create_file',example));
  assert.equal(fs.existsSync(f.path),false);
  assert.equal(fs.existsSync(join(f.temp,'previous',example.path)),false);
});

for(const [action,mode,git] of [
  ['mcpEnableIndex','index',false],['mcpEnableIndexGit','index',true],
  ['mcpEnableBoth','both',false],['mcpEnableBothGit','both',true],
  ['mcpEnableEdits','edits',false],['mcpEnableEditsGit','edits',true]
])test('signed session limits index, Git and writes to the approved mode '+action,async t=>{
  let opened=0,read=0,closed=0,refreshes=0;
  const ran=[];
  const f=fixture(t,{
    createIndex(){
      opened++;
      return {
        async query(){read++;return {items:['test.c']}},
        invalidate(paths){if(!paths)refreshes++},
        async close(){closed++}
      };
    },
    async runGit(root,name){ran.push(name);return {text:name}}
  });
  const writing=mode!=='index',index=mode!=='edits';
  for(const name of ['project_tree','git_status'])await assert.rejects(f.call(name));
  await f.pair();
  await f.send(action);
  const state=await f.wait('editing');
  assert.equal(state.mode,mode);
  assert.equal(state.git,git);
  assert.equal(opened,Number(index));
  for(const [name,args,allowed] of [
    ['git_status',{},git],['git_review',{},git],['git_branch_info',{},git],
    ['git_push',{},git&&writing],['git_branch_delete',{branch:'old'},git&&writing],
    ['git_merge',{branch:'topic'},git&&writing],['git_merge_continue',{},git&&writing],
    ['git_merge_abort',{},git&&writing],
    ['project_tree',{},index],['create_file',example,writing],
    ['copy_file',{path:example.path,new_path:'other.c'},writing]
  ]){
    const reply=f.call(name,args);
    if(!allowed)await assert.rejects(reply,/не разрешает/);
    else if(name==='project_tree')assert.deepEqual(JSON.parse(await reply),{items:['test.c']});
    else if(name.startsWith('git_'))assert.equal(JSON.parse(await reply).text,name);
    else assert.match(await reply,/применено/);
    assert.equal((await f.send()).phase,'editing');
  }
  assert.equal(read,Number(index));
  assert.deepEqual(ran,git?['git_status','git_review','git_branch_info',
    ...(writing?['git_push','git_branch_delete','git_merge','git_merge_continue','git_merge_abort']:[])]:[]);
  assert.equal(refreshes,git&&index&&writing?3:0);
  assert.equal(fs.existsSync(f.path),writing);
  await f.call('end_edit_session');
  await f.wait('done');
  assert.equal(closed,Number(index));
  await assert.rejects(f.call('project_tree'));
  await assert.rejects(f.call('git_review'));
});

for(const [operation,after] of [
  ['read','W512 R'],['read','W512 A'],['read','I512 S'],['read','I512 D'],['write','W512 A']
])test('one delayed clipboard bridge '+operation+' reply after '+after+' preserves the signed session',async t=>{
  const timeout=50;
  let delayed=false,queries=0;
  const f=fixture(t,{
    wrapGuest(board){
      let last='',stale;
      const native=makeNativeClipboard(async msg=>{
        const reply={id:msg.id,ok:true};
        if(msg.clipboard==='read')reply.text=await board.read();
        else{
          last=msg.text;
          await board.write(last);
        }
        if(!delayed&&msg.clipboard===operation&&last.startsWith(after+' ')){
          delayed=true;
          // A lost read callback must not satisfy the next request. The write
          // itself is already visible to the Mac while its local reply lags.
          if(operation==='read'){stale=reply;return}
          await pause(timeout*1.5);
        }
        if(stale){native.respond(stale);stale=undefined}
        native.respond(reply);
      },'linux',timeout);
      return native;
    },
    createIndex:()=>({
      async query(){queries++;return {building:true,processed:123}},
      async close(){}
    })
  });
  await f.pair();
  await f.send('mcpEnableIndex');
  await f.wait('editing');
  assert.deepEqual(JSON.parse(await f.call('project_summary')),{building:true,processed:123});
  assert.ok(delayed,'the test never reached the specified clipboard bridge operation');
  assert.equal(queries,1);
  const phase=after.startsWith('W512')?'приём запроса':'отправка ответа';
  const action=operation==='read'?'повтор чтения':'ожидание записи';
  const delays=(await f.send()).log.filter(e=>e.action.startsWith('Задержка буфера'));
  assert.deepEqual(delays.map(e=>[e.action,e.status]),[['Задержка буфера · '+phase+' · '+action,'done']]);
  const request=payload(f.writes.a,'W512');
  assert.equal(request.n,1);
  assert.equal(payload(f.writes.guest,'I512').nonce,request.nonce);
  for(const [tag,sender,receiver] of [['W512','a','guest'],['I512','guest','a']]){
    for(const kind of ['S','R','D','A','F']){
      const side=kind==='R'||kind==='A'?receiver:sender;
      const prefix=tag+' '+kind+' ';
      const frames=f.writes[side].filter(line=>line.startsWith(prefix));
      assert.equal(new Set(frames).size,1,'missing or changed frame '+prefix);
    }
  }
  if(operation==='write')
    assert.equal(f.writes.guest.filter(line=>line.startsWith('W512 A ')).length,1,'reissued an acknowledged write');
  const end=await change(f,'end_edit_session',{},'ended');
  assert.equal(end.n,2);
  await f.wait('done');
});

async function recovering(f){
  const until=Date.now()+1500;
  while(Date.now()<until){
    const state=await f.send();
    assert.equal(state.phase,'editing',state.message);
    if(state.reconnecting)return state;
    await pause(5);
  }
  assert.fail('guest did not restart its listener');
}

test('Ubuntu restarts the listener with the same grant, Git mode and running index',async t=>{
  let broken=false,opened=0,closed=0;
  const f=fixture(t,{
    timing:{reconnect:15},
    wrapGuest:board=>({...board,async read(){
      if(broken)throw transferTimeout('clipboard bridge stalled');
      return board.read();
    }}),
    createIndex:()=>{opened++;return {
      async query(){return {processed:117}},
      async close(){closed++}
    }},
    runGit:async()=>({branch:'test'})
  });
  await f.pair();
  await f.send('mcpEnableIndexGit');
  broken=true;
  const state=await recovering(f);
  assert.equal(state.mode,'index');
  assert.equal(state.git,true);
  await pause(50);
  broken=false;
  assert.deepEqual(JSON.parse(await f.call('project_summary')),{processed:117});
  assert.equal(JSON.parse(await f.call('git_status')).branch,'test');
  await assert.rejects(f.call('create_file',example),/не разрешает/);
  assert.equal(opened,1);
  assert.equal(closed,0);
  assert.equal(f.writes.guest.filter(x=>x.startsWith('B512 EDIT ')).length,1);
  assert.deepEqual((await f.send()).log.filter(x=>x.action==='Восстановление сессии MCP').map(x=>x.status),['done']);
  await f.call('end_edit_session');
  await f.wait('done');
  assert.equal(closed,1);
});

test('a command never received by the guest is sealed, not retried, and the next sequence works',async t=>{
  let lost=false;
  const f=fixture(t,{
    timing:{handshake:240,wait:480,reconnect:10,retry:35},
    wrapGuest:board=>({...board,async read(){
      const line=await board.read();
      if(line.startsWith('W512 S ')){
        if(!lost)lost=line;
        if(line===lost)return '';
      }
      return line;
    }})
  });
  await f.enable();
  await assert.rejects(f.call('create_file',example),/не получил команду/);
  assert.deepEqual(f.prepared,[]);
  assert.equal(fs.existsSync(f.path),false);
  await f.call('create_directory',{path:'second'});
  assert.deepEqual(f.prepared,['create_directory']);
  await f.call('end_edit_session');
  await f.wait('done');
});

test('file_info and batch failures report a stable reason without the filesystem error',async t=>{
  const f=fixture(t,{createIndex:()=>({
    async query(){throw Object.assign(Error('PRIVATE_ERROR'),{code:'ENOENT'})},
    async close(){}
  })});
  await f.pair();
  await f.send('mcpEnableIndex');
  await f.wait('editing');
  const args={path:'missing.c'};
  await assert.rejects(f.call('file_info',args),e=>{
    assert.match(e.message,/not_found.*project_tree.*operation_id=/);
    assert.doesNotMatch(e.message,/PRIVATE_ERROR/);
    return true;
  });
  const outcome=JSON.parse(await f.call('operation_status'));
  assert.equal(outcome.status,'failed');
  assert.equal(outcome.code,'not_found');
  const batch=JSON.parse(await f.call('batch_query',{requests:[{name:'read_source',arguments:args}]}));
  assert.equal(batch.results[0].code,'not_found');
  assert.doesNotMatch(batch.results[0].error,/PRIVATE_ERROR/);
  await f.call('end_edit_session');
  await f.wait('done');
});

test('structured index failures are errors in the receipt, activity and individual batch rows',async t=>{
  const error='Диапазон выходит за конец файла.';
  const f=fixture(t,{createIndex:()=>({
    async query(name){return name==='read_ranges'?{error,lines:1}:{items:[]}},
    async close(){}
  })});
  await f.pair();
  await f.send('mcpEnableIndex');
  await f.wait('editing');
  const args={path:'main.c',ranges:[{start_line:1,end_line:2}]};
  await assert.rejects(f.call('read_ranges',args),/query_failed.*Диапазон.*operation_id=/);
  assert.equal((await f.send()).log.at(-1).status,'error');
  const failed=JSON.parse(await f.call('operation_status'));
  assert.equal(failed.status,'failed');
  assert.equal(failed.code,'query_failed');
  const batch=JSON.parse(await f.call('batch_query',{requests:[
    {name:'read_ranges',arguments:args},{name:'project_tree'}
  ]}));
  assert.deepEqual(batch.results[0],{name:'read_ranges',ok:false,code:'query_failed',error});
  assert.equal(batch.results[1].ok,true);
  await f.call('end_edit_session');
  await f.wait('done');
});

test('a lost receipt is fetched once without repeating the change or losing the operation ID',async t=>{
  let drop=false;
  const f=fixture(t,{
    timing:{handshake:220,wait:480,reconnect:10,retry:35},
    wrapGuest:board=>({...board,async write(line){
      if(drop&&line.startsWith('R512 S ')){
        drop=false;
        throw transferTimeout('lost receipt');
      }
      return board.write(line);
    }})
  });
  await f.enable();
  drop=true;
  assert.match(await f.call('create_file',example),/применено/);
  assert.equal(drop,false);
  assert.deepEqual(f.prepared,['create_file']);
  const status=JSON.parse(await f.call('operation_status'));
  assert.equal(status.operation,'create_file');
  assert.equal(status.status,'applied');
  assert.match(status.operation_id,/^[-_A-Za-z0-9]{16}$/);
  assert.equal(fs.readFileSync(f.path,'utf8'),example.content);
  await assert.rejects(f.call('create_file',example),/already_exists.*operation_id=/);
  const failed=JSON.parse(await f.call('operation_status'));
  assert.equal(failed.status,'failed');
  assert.equal(failed.code,'already_exists');
  assert.deepEqual(JSON.parse(await f.call('operation_status',{operation_id:status.operation_id})),status);
  assert.equal(JSON.parse(await f.call('operation_status',{operation_id:'abcdefghijklmnop'})).status,'unknown');
  await f.call('end_edit_session');
  await f.wait('done');
});

test('a caller deadline during recovery retains the command ID in the standalone client',async t=>{
  let drop=false;
  const f=fixture(t,{
    timing:{handshake:350,wait:480,reconnect:10,retry:35},
    wrapGuest:board=>({...board,async write(line){
      if(drop&&line.startsWith('R512 S '))throw transferTimeout('lost receipt');
      if(drop&&line.startsWith('I512 S ')){
        f.control.abort(new DOMException('timeout','TimeoutError'));
        throw transferTimeout('caller timed out');
      }
      return board.write(line);
    }})
  });
  await f.enable();
  drop=true;
  const first=f.writes.a.length;
  await assert.rejects(f.call('create_file',example),e=>{
    const frames=f.writes.a.slice(first);
    const done=frames.findIndex(x=>x.startsWith('W512 F '));
    assert.ok(done>0);
    const request=payload(frames.slice(0,done),'W512');
    assert.equal(request.name,'create_file');
    assert.equal(payload(frames.slice(done+1),'W512').name,'_resume_session');
    assert.ok(f.control.signal.aborted);
    assert.ok(e.message.includes('operation_id='+request.nonce),e.message);
    return true;
  });
  assert.deepEqual(f.prepared,['create_file']);
});

for(const lost of ['request','reply'])test('lost '+lost+' resynchronizes the next signed command without replay',async t=>{
  let failed=false;
  const f=fixture(t,{
    timing:{handshake:220,wait:480,reconnect:10,retry:35},
    wrapGuest:board=>({
      ...board,
      async read(){
        const line=await board.read();
        return failed&&lost==='request'&&line.startsWith('W512 S ')?'':line;
      },
      async write(line){
        if(failed&&lost==='reply'&&/^[RI]512 S /.test(line))throw transferTimeout('lost receipt');
        return board.write(line);
      }
    })
  });
  await f.enable();
  failed=true;
  await assert.rejects(f.call('create_file',example),/без повтора команды/);
  failed=false;
  const applied=lost==='reply';
  assert.equal(fs.existsSync(f.path),applied);
  const first=f.writes.a.length;
  await f.call('create_directory',{path:'second'});
  const frames=f.writes.a.slice(first);
  const end=frames.findIndex(x=>x.startsWith('W512 F '));
  assert.ok(end>0);
  const sync=payload(frames.slice(0,end),'W512');
  assert.equal(sync.name,'_resume_session');
  assert.equal(sync.n,1);
  assert.equal(payload(frames.slice(end+1),'W512').n,2);
  assert.ok(fs.statSync(join(f.root,'second')).isDirectory());
  assert.deepEqual(f.prepared,applied?['create_file','create_directory']:['create_directory']);
  assert.equal(fs.existsSync(f.path),applied);
  await f.call('end_edit_session');
  await f.wait('done');
});

test('explicit close during recovery cancels pending restart and revokes permission',async t=>{
  let broken=false;
  const f=fixture(t,{timing:{reconnect:100},wrapGuest:board=>({...board,async read(){
    if(broken)throw transferTimeout('delayed clipboard');
    return board.read();
  }})});
  await f.enable();
  broken=true;
  await recovering(f);
  assert.equal((await f.send('mcpCancel')).phase,'idle');
  broken=false;
  await pause(140);
  const state=await f.send();
  assert.equal(state.phase,'idle');
  assert.equal(f.guest.busy(),false);
  assert.ok(state.log.some(x=>x.action==='Восстановление сессии MCP'&&x.status==='cancelled'));
  await assert.rejects(f.call('create_file',example));
  assert.equal(fs.existsSync(f.path),false);
});

test('a guest can grant a fresh session after cancelling an unused one',async t=>{
  const f=fixture(t);
  await f.pair();
  await f.send('mcpCancel');
  await f.enable();
  await change(f,'create_file',example);
  await f.call('end_edit_session');
  await f.wait('done');
});

test('signed batch and notes honour index-only scope even when a write is hidden among reads',async t=>{
  const events=[];
  const f=fixture(t,{
    createIndex:()=>({query:async name=>{events.push(name);return {items:[]}},close:async()=>{}}),
    runMemory:async(_,name)=>{events.push(name);return {total:0}},
    runEdit:async(_,name)=>{events.push(name);return {changedPaths:[]}},
    runGit:async(_,name)=>{events.push(name);return {text:'test'}}
  });
  await f.pair();
  await f.send('mcpEnableIndex');
  await f.wait('editing');
  for(const [name,args] of [
    ['batch_query',{requests:[{name:'project_summary'},{name:'git_tags'}]}],
    ['memory_save',{topic:'issue',title:'x',body:'REMOTE_BODY'}],
    ['multi_edit',{edits:[{path:'main.c',old_text:'oldValue',new_text:'newValue'}]}],
    ['git_restore',{paths:['main.c']}]
  ])await assert.rejects(f.call(name,args),/не разрешает/);
  const old=f.writes.a.length;
  await assert.rejects(f.call('batch_query',{requests:[{name:'get_macros'},{name:'git_push'}]}),/чтения/);
  assert.equal(f.writes.a.length,old);
  assert.deepEqual(events,[]);
  const result=JSON.parse(await f.call('batch_query',{requests:[{name:'get_macros'},{name:'project_context'}]}));
  assert.deepEqual(result.results.map(r=>r.name),['get_macros','project_context']);
  assert.ok(result.results.every(r=>r.ok));
  assert.equal(events.length,2);
  assert.equal((await f.send()).phase,'editing');
});

test('each cached read is checked on Ubuntu, stats match frame bytes, a new pairing has an empty cache',async t=>{
  const text=Array.from({length:36},()=>randomBytes(42).toString('hex')).join('\n');
  let fresh=text,reads=0;
  const f=fixture(t,{createIndex:()=>({
    async query(){reads++;return {text:fresh,path:'file.h'}},
    async close(){}
  })});
  const read=async()=>JSON.parse(await f.call('read_source',{path:'file.h'}));
  async function activate(){
    await f.pair();
    await f.send('mcpEnableIndex');
    await f.wait('editing');
  }
  await activate();
  const a=f.writes.a.length,b=f.writes.guest.length;
  assert.equal((await read()).text,text);
  const after=f.writes.guest.length;
  assert.equal((await read()).text,text);
  const hit=payload(f.writes.guest.slice(after),'I512');
  assert.equal(hit.result._b512,'same');
  fresh='// changed\n'+text;
  const afterHit=f.writes.guest.length;
  assert.equal((await read()).text,fresh);
  assert.equal(payload(f.writes.guest.slice(afterHit),'I512').result._b512,'delta');
  assert.equal(reads,3);
  const count=frames=>({bytes:frames.reduce((n,line)=>n+Buffer.byteLength(line),0),frames:frames.length});
  const toUbuntu=count(f.writes.a.slice(a)),fromUbuntu=count(f.writes.guest.slice(b));
  const stats=JSON.parse(await f.call('transfer_stats'));
  assert.deepEqual(stats.toUbuntu,toUbuntu);
  assert.deepEqual(stats.fromUbuntu,fromUbuntu);
  assert.equal(stats.cacheEntries,1);
  assert.ok(stats.estimatedPayloadBytesSaved>0);
  await f.call('end_edit_session');
  await f.wait('done');
  await activate();
  assert.equal(JSON.parse(await f.call('transfer_stats')).cacheEntries,0);
  await f.call('end_edit_session');
});

const sampleStatus={phase:'indexing',processed:9,total:12,rate:1.5,eta:2,elapsed:6,
  files:null,functions:null,structs:null,macros:null,skipped:0,revision:0};
async function until(predicate){
  const limit=Date.now()+1500;
  while(!predicate()){
    if(Date.now()>limit)throw Error('No index progress');
    await pause(5);
  }
}

test('live index watch shares only counters, yields to commands and stops on close and completion',async t=>{
  let status={...sampleStatus},queries=0;
  const f=fixture(t,{monitor:true,timing:{probeInterval:20,probeWait:100},createIndex:()=>({
    status:()=>({...status,privatePath:'PRIVATE_PATH'}),
    async query(){queries++;return {indexStatus:status}},
    async close(){}
  })});
  const gui=createIndexMonitor(f.temp);
  await f.pair();
  assert.equal((await f.send()).indexStatus,undefined);
  await f.send('mcpEnableIndex');
  assert.equal((await f.wait('editing')).indexStatus.processed,9);
  const frames=()=>f.writes.a.filter(x=>x.startsWith('B512 INDEX? '));
  await pause(60);
  assert.equal(frames().length,0);
  assert.equal(gui.watch(true),null);
  await until(()=>gui.watch(true)?.processed===9);
  const {updatedAt,...reported}=gui.watch(false);
  assert.ok(Number.isSafeInteger(updatedAt));
  assert.deepEqual(reported,status);
  assert.equal(queries,0);
  const count=frames().length;
  await pause(70);
  assert.equal(frames().length,count);
  assert.doesNotMatch(f.writes.guest.join(' '),/PRIVATE_PATH/);
  const local=fs.readFileSync(join(f.temp,'Session','index.json'),'utf8');
  assert.doesNotMatch(local,/PRIVATE_PATH/);
  assert.ok(!local.includes(frames()[0].split(' ')[2]));
  const replies=f.writes.guest.length;
  f.clip.text=frames()[0];
  await pause(35);
  assert.equal(f.writes.guest.length,replies,'a replay must not elicit a second reply');
  f.clip.text=frames()[0].replace(' 1 ',' 9 ');
  await pause(35);
  assert.equal(f.writes.guest.length,replies,'invalid signature');
  f.clip.text='Пользователь скопировал текст';
  gui.watch(true);
  await pause(60);
  assert.equal(f.clip.text,'Пользователь скопировал текст');
  status={...status,processed:10};
  assert.equal(JSON.parse(await f.call('project_summary')).indexStatus.processed,10);
  assert.equal(gui.watch(true).processed,10);
  assert.equal(queries,1);
  status={...status,phase:'ready',processed:12,files:12,eta:0,functions:73,structs:5,macros:140,revision:1};
  await until(()=>gui.watch(true)?.phase==='ready');
  const end=frames().length;
  await pause(70);
  assert.equal(frames().length,end);
  assert.equal(gui.watch(true).macros,140);
  await f.call('end_edit_session');
  assert.equal((await f.wait('done')).indexStatus,undefined);
  assert.equal(gui.watch(false),null);
});

test('missing index permission or lost progress never closes a session or consumes a command number',async t=>{
  const f=fixture(t,{monitor:true,timing:{probeInterval:20,probeWait:80}});
  const gui=createIndexMonitor(f.temp);
  await f.enable();
  assert.equal((await f.send()).indexStatus,undefined);
  gui.watch(true);
  await until(()=>f.clip.text.startsWith('B512 INDEX? '));
  const result=await f.call('create_file',example);
  assert.match(result,/применено/);
  assert.equal(gui.watch(false),null);
  assert.ok(!f.writes.guest.some(s=>s.startsWith('B512 INDEX ')));
  assert.equal(fs.readFileSync(f.path,'utf8'),example.content);
  await f.call('end_edit_session');
});

test('Ubuntu revocation during progress clears the watch and stops further probes',async t=>{
  const f=fixture(t,{monitor:true,timing:{probeInterval:20,probeWait:100},
    createIndex:()=>({status:()=>sampleStatus,async close(){}})});
  const gui=createIndexMonitor(f.temp);
  await f.pair();
  await f.send('mcpEnableIndex');
  await until(()=>gui.watch(true)?.phase==='indexing');
  await f.send('mcpCancel');
  assert.match(f.clip.text,/^B512 STOP /);
  await until(()=>gui.watch(true)===null);
  const sent=f.writes.a.length;
  await pause(70);
  assert.equal(f.writes.a.length,sent);
});

test('signed session applies a tiny patch to a 109 KiB file and carries changes over 256 KiB',async t=>{
  // The guest validates the enlarged file after each of 80 replacements.
  // Allow for that work before the first reply, independently of the call deadline.
  const f=fixture(t,{runEdit:require('../../dist/edits/advanced-edits.cjs').runEdit,
    timing:{wait:10_000,total:15_000}});
  const path='main.c',first='int flags;\n';
  const rest=' '.repeat(109*1024-first.length);
  fs.writeFileSync(f.path,first+rest);
  await f.enable();
  const patch='--- a/main.c\n+++ b/main.c\n@@ -1 +1 @@\n-int flags;\n+int flags2;\n';
  assert.equal(JSON.parse(await f.call('apply_patch',{patch})).count,1);
  assert.equal(fs.readFileSync(f.path,'utf8'),'int flags2;\n'+rest);
  const added='// большая правка\n'.repeat(17000);
  assert.ok(Buffer.byteLength(added)>256*1024);
  await f.call('append_file',{path,content:added});
  assert.equal(fs.readFileSync(f.path,'utf8'),'int flags2;\n'+rest+added);
  const result=await f.call('multi_edit',{edits:Array.from({length:80},(_,i)=>({
    path,old_text:'int flags'+(i+2)+';',new_text:'int flags'+(i+3)+';'
  }))});
  assert.equal(JSON.parse(result).count,1);
  assert.equal(fs.readFileSync(f.path,'utf8'),'int flags82;\n'+rest+added);
});
