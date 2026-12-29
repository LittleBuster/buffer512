'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir,homedir}=require('node:os');
const {setTimeout:pause}=require('node:timers/promises');
const {randomBytes,randomUUID,generateKeyPairSync,sign}=require('node:crypto');
const {exchange}=require('../../dist/mcp/mcp-link.cjs');
const {projectIdentity}=require('../../dist/edits/project-change.cjs');
const {createGuestApp}=require('../../dist/desktop/guest.cjs');
const {createWorker}=require('../../dist/desktop/worker-client.cjs');
const {folderStore}=require('../../dist/desktop/folder.cjs');
const {makeStore}=require('../../dist/transport/profile.cjs');
const {createSessionClient}=require('../../dist/mcp/mcp-session.cjs');

const timing={poll:3,tick:4,retry:50,invitePoll:10,invite:1800,acceptWait:700,findInterval:250,total:5000,
  reconnect:40,finish:140,wait:2000,handshake:700,watchdog:1000};

async function until(check,description){
  const deadline=Date.now()+3500;
  while(Date.now()<deadline){
    const result=await check();
    if(result)return result;
    await pause(5);
  }
  assert.fail('Timed out waiting for '+description);
}

function fixture(t){
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-auto-')));
  const root=join(home,'project'),file=join(root,'main.c');
  fs.mkdirSync(root);
  fs.writeFileSync(file,'int flags;\n');
  // createIndex defaults to os.homedir(). Keep its real SQLite files isolated.
  const previous=process.env.HOME;
  process.env.HOME=home;
  let guest,seq=0;
  t.after(async()=>{
    try{await guest?.close()}
    finally{
      if(previous===undefined)delete process.env.HOME;
      else process.env.HOME=previous;
      fs.rmSync(home,{recursive:true,force:true});
    }
  });
  assert.equal(homedir(),home);
  const clip={text:'ordinary text'};
  const board={backend:'mock',async read(){return clip.text},async write(text){
    if(clip.dropReceipt&&text.startsWith('R512 S ')){
      clip.dropReceipt=false;
      throw Error('Clipboard disconnected after the file was written');
    }
    clip.text=text;
  }};
  function launch(){
    guest=createGuestApp(board,{folders:folderStore(home,home),store:makeStore('linux',home),version:'1.5.4',timing});
  }
  launch();
  const send=(action='mcpState',fields)=>guest.handle({seq:++seq,action,...fields});
  async function enable(options){
    await send('mcpChooseFolder',{chosen:root});
    const reply=await send('mcpAutoOn',options);
    assert.equal(reply.autoEnabled,true);
    assert.equal(reply.mcp.auto,true);
    return invitation();
  }
  async function restart(){
    await guest.close();
    clip.text='ordinary text';
    launch();
  }
  // Observe the board directly. No UI state polls should be needed to start a listener.
  const invitation=()=>until(()=>/^B512 EDIT ([-_A-Za-z0-9]{16})$/.exec(clip.text)?.[1],'MCP invitation');
  async function connect(git=false){
    const invoke=createSessionClient(board,{timing,sessionEditsOnly:true});
    const call=(name,args={})=>invoke(name,args,AbortSignal.timeout(6000));
    const message=await call('start_edit_session');
    assert.match(message,/авто/i);
    assert.match(message,/индекс/i);
    assert.doesNotMatch(message,/\b\d{8}\b|Разрешить/);
    const state=await until(async()=>{
      const {mcp}=await send();
      assert.notEqual(mcp.phase,'confirmEdits');
      return mcp.phase==='editing'&&mcp;
    },'automatic grant');
    assert.equal(state.auto,true);
    assert.equal(state.mode,'both');
    assert.equal(state.git,git);
    return call;
  }
  return {home,root,file,clip,board,send,enable,restart,invitation,connect,close:()=>guest.close()};
}

test('real desktop worker starts before the first UI poll and cancels an outstanding search on shutdown',async t=>{
  const f=fixture(t);
  const initial=await f.enable();
  await f.close();
  f.clip.text='ordinary text';
  const worker=createWorker(f.board,{home:f.home,config:f.home,version:'1.5.4'},assert.fail);
  try{
    const id=await f.invitation();
    assert.notEqual(id,initial);
    const {mcp,autoEnabled}=await worker.handle({seq:1,action:'mcpState'});
    assert.equal(autoEnabled,true);
    assert.equal(mcp.phase,'pairing');
    assert.equal(mcp.auto,true);
  }finally{await worker.close()}
  assert.match(f.clip.text,/^B512 STOP /);
});

test('cancel during automatic backoff prevents a late invitation from stealing the clipboard',async t=>{
  const f=fixture(t);
  const id=await f.enable();
  f.clip.text='B512 STOP '+id;
  await until(async()=>(await f.send()).mcp.reconnecting,'automatic backoff');
  await f.send('mcpCancel');
  f.clip.text='new user text';
  await pause(3*timing.reconnect);
  assert.equal((await f.send()).mcp.phase,'idle');
  assert.equal(f.clip.text,'new user text');
});

test('trusted folder accepts index and writes on startup without UI polling or Git access',async t=>{
  const f=fixture(t);
  const old=await f.enable();
  await f.restart();
  assert.notEqual(await f.invitation(),old);
  f.clip.text='text copied before the host started';
  const call=await f.connect();
  assert.equal(JSON.parse(await call('project_summary')).files,1);
  await call('create_file',{path:'added.h',content:'#define ADDED 1\n'});
  assert.equal(fs.readFileSync(join(f.root,'added.h'),'utf8'),'#define ADDED 1\n');
  await assert.rejects(call('git_status'),/не разрешает/);
  await call('end_edit_session');
  await f.invitation();
  const {log}=(await f.send()).mcp;
  const ended=log.find(row=>row.action==='Завершение сессии MCP');
  assert.equal(ended?.status,'done');
  assert.ok(ended.end>=ended.start);
  const next=await f.connect();
  assert.equal(JSON.parse(await next('project_summary')).files,2);
});

test('a disconnect while sending a write receipt reopens the listener without replaying the edit',async t=>{
  const f=fixture(t);
  const id=await f.enable();
  const call=await f.connect();
  f.clip.dropReceipt=true;
  let operation_id;
  await assert.rejects(call('edit_file',{path:'main.c',old_text:'flags',new_text:'flags_'}),error=>{
    operation_id=error.message.match(/operation_id=([-_A-Za-z0-9]{16})/)?.[1];
    return !!operation_id;
  });
  assert.equal(f.clip.dropReceipt,false);
  assert.notEqual(await f.invitation(),id);
  const next=await f.connect();
  const receipt=JSON.parse(await next('operation_status',{operation_id}));
  assert.equal(receipt.status,'applied');
  assert.equal(receipt.operation,'edit_file');
  await next('project_tree');
  // The replacement still contains the original token, so a replay would leave flags__.
  assert.equal(fs.readFileSync(f.file,'utf8'),'int flags_;\n');
});

test('auto acceptance handles a remote STOP and an idle client lost without a STOP',async t=>{
  const f=fixture(t);
  const id=await f.enable();
  await f.connect();
  f.clip.text='B512 STOP '+id;
  assert.notEqual(await f.invitation(),id);
  const second=await f.connect();
  await second('project_tree');
  // The host process exits without sending STOP. A new process asks to connect.
  const third=await f.connect();
  assert.equal(JSON.parse(await third('project_summary')).files,1);
});

test('local cancel pauses until restart and disabling auto acceptance persists',async t=>{
  const f=fixture(t);
  await f.enable();
  await f.connect();
  const paused=await f.send('mcpCancel');
  assert.equal(paused.autoEnabled,true);
  assert.equal(paused.mcp.phase,'idle');
  await pause(3*timing.reconnect);
  assert.equal((await f.send()).mcp.phase,'idle');
  await f.restart();
  await f.invitation();
  await f.connect();
  assert.equal((await f.send('mcpAutoOff')).autoEnabled,false);
  await f.restart();
  await pause(3*timing.reconnect);
  const disabled=await f.send();
  assert.equal(disabled.autoEnabled,false);
  assert.equal(disabled.mcp.phase,'idle');
  assert.equal(f.clip.text,'ordinary text');
});

test('explicit Git access survives startup but forgetting the project removes automatic access',async t=>{
  const f=fixture(t);
  await f.enable({git:true});
  await f.restart();
  await f.invitation();
  await f.connect(true);
  assert.equal((await f.send()).autoGit,true);
  await f.send('mcpCancel');
  await f.send('mcpForgetFolder');
  await f.restart();
  const state=await f.send();
  assert.equal(state.autoEnabled,false);
  assert.equal(state.folder,'');
  assert.equal(state.mcp.phase,'idle');
});

test('another directory at the saved path cannot inherit automatic access',async t=>{
  const f=fixture(t);
  await f.enable();
  await f.send('mcpCancel');
  fs.renameSync(f.root,join(f.home,'old'));
  fs.mkdirSync(f.root);
  await f.restart();
  await pause(3*timing.reconnect);
  const state=await f.send();
  assert.ok(['idle','error'].includes(state.mcp.phase),state.mcp.message);
  assert.equal(f.clip.text,'ordinary text');
});

// Use the real signed session wire, without exposing Studio controls as Codex tools.
async function studioPeer(f){
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'der',type:'spki'}).toString('base64url');
  const id=await f.invitation();
  const ctx={id,board:f.board,timing,platform:'darwin',signal:AbortSignal.timeout(7000)};
  await exchange(ctx,'E512',JSON.stringify({v:1,key}));
  await until(()=>f.clip.text.startsWith('B512 ACTIVE '+id+' '),'automatic session');
  let n=0;
  return async function request(name,args={}){
    const nonce=randomBytes(12).toString('base64url');
    const message=Buffer.from(JSON.stringify(['B512 edits 1',id,++n,nonce,name,args]));
    const sig=sign(null,message,privateKey).toString('base64url');
    await exchange(ctx,'W512',JSON.stringify({v:1,n,nonce,name,args,sig}));
    const reply=JSON.parse(await exchange(ctx,'R512'));
    assert.equal(reply.nonce,nonce);
    return reply;
  };
}

test('Studio switches only between locally granted folders, rotates the session and restores its own Git policy',async t=>{
  const f=fixture(t);
  const second=join(f.home,'проект 2');
  fs.mkdirSync(second);
  fs.writeFileSync(join(second,'a.h'),'int a;\n');
  fs.writeFileSync(join(second,'b.h'),'int b;\n');
  const old=await f.enable();
  const request=await studioPeer(f);
  assert.equal((await f.send('mcpAddFolder',{text:second})).studio.folders.length,1);
  const {studio}=await f.send('mcpAddFolder',{chosen:second,git:true});
  const [a,b]=studio.folders;
  assert.equal(studio.active,a.id);
  assert.equal(a.git,false);
  assert.equal(b.git,true);
  assert.equal(b.path,second);
  assert.notEqual(a.id,b.id);
  assert.equal((await f.send('mcpAddFolder',{chosen:second})).studio.folders.length,2);
  const listed=await request('__studio_folders');
  assert.equal(listed.status,'ok');
  assert.deepEqual(listed.result,studio);
  assert.ok(!JSON.stringify(listed.result).includes('rootId'));
  assert.equal((await request('__studio_select',{id:randomUUID()})).status,'failed');
  assert.equal((await request('__studio_select',{id:b.id})).status,'applied');
  assert.notEqual(await f.invitation(),old);
  const call=await f.connect(true);
  assert.equal(JSON.parse(await call('project_summary')).files,2);
  assert.equal((await f.send()).folder,second);
  await f.restart();
  await f.invitation();
  assert.deepEqual((await f.send()).studio,{...studio,active:b.id});
  const back=await studioPeer(f);
  assert.equal((await back('__studio_select',{id:a.id})).status,'applied');
  await f.invitation();
  const first=await f.connect(false);
  assert.equal(JSON.parse(await first('project_summary')).files,1);
  assert.equal((await f.send()).autoGit,false);
});

test('Studio rejects changed roots and revoked IDs, including after a guest restart',async t=>{
  const f=fixture(t);
  const second=join(f.home,'second');
  fs.mkdirSync(second);
  await f.enable();
  const {studio}=await f.send('mcpAddFolder',{chosen:second});
  const [a,b]=studio.folders;
  const request=await studioPeer(f);
  fs.renameSync(second,join(f.home,'was-second'));
  fs.mkdirSync(second);
  assert.equal((await request('__studio_select',{id:b.id})).status,'failed');
  assert.equal((await f.send()).folder,f.root);
  assert.equal((await f.send('mcpRemoveFolder',{folderId:a.id})).studio.folders.length,2);
  assert.equal((await f.send('mcpRemoveFolder',{folderId:b.id})).studio.folders.length,1);
  await f.restart();
  const again=await studioPeer(f);
  assert.equal((await again('__studio_select',{id:b.id})).status,'failed');
  const disabled=await f.send('mcpAutoOff');
  assert.equal(disabled.studio,undefined);
  await f.restart();
  assert.equal((await f.send()).studio,undefined);
  await f.enable();
  const next=(await f.send()).studio;
  assert.equal(next.folders.length,1);
  assert.notEqual(next.active,a.id);
});

test('v1 auto settings migrate to a stable Studio ID but corrupt lists never create a grant',async t=>{
  const f=fixture(t);
  const store=folderStore(f.home,f.home);
  const rootId=await projectIdentity(f.root);
  store.save(f.root,{rootId,git:true});
  await f.restart();
  await f.invitation();
  const initial=(await f.send()).studio;
  assert.ok(initial.folders[0].git);
  await f.restart();
  await f.invitation();
  assert.deepEqual((await f.send()).studio,initial);
  const data=store.read().studio;
  const file=join(f.home,'clip512','mcp-folder');
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  data.folders.push(data.folders[0]);
  fs.writeFileSync(file,JSON.stringify({v:2,...data}));
  await f.restart();
  assert.equal((await f.send()).autoEnabled,false);
  assert.equal(f.clip.text,'ordinary text');
});

test('local full access starts without a code, persists and preserves other Studio grants',async t=>{
  const f=fixture(t);
  assert.equal((await f.send('mcpFullAccess')).autoEnabled,false);
  await f.enable();
  const second=join(f.home,'second');
  fs.mkdirSync(second);
  const prior=(await f.send('mcpAddFolder',{chosen:second})).studio;
  await f.send('mcpCancel');
  const full=await f.send('mcpFullAccess');
  assert.equal(full.autoGit,true);
  assert.equal(full.studio.active,prior.active);
  assert.deepEqual(full.studio.folders,[{...prior.folders[0],git:true},prior.folders[1]]);
  await f.invitation();
  await f.connect(true);
  await f.restart();
  await f.invitation();
  const call=await f.connect(true);
  await call('append_file',{path:'main.c',content:'int ok;\n'});
  assert.equal(fs.readFileSync(f.file,'utf8'),'int flags;\nint ok;\n');
  await f.send('mcpAutoOff');
  await f.send('mcpChooseFolder',{chosen:second});
  const fresh=await f.send('mcpFullAccess');
  assert.equal(fresh.autoEnabled,true);
  assert.equal(fresh.autoGit,true);
  await f.invitation();
  await f.connect(true);
});
