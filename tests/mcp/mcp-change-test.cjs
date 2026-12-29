'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {randomBytes}=require('node:crypto');
const {setTimeout:pause}=require('node:timers/promises');
const {createActivity}=require('../../dist/mcp/mcp-activity.cjs');
const {createSessionClient,createSessionGuest}=require('../../dist/mcp/mcp-session.cjs');
const {prepareChange}=require('../../dist/edits/project-change.cjs');
const {exchange}=require('../../dist/mcp/mcp-link.cjs');
const {decode}=require('../../dist/transport/protocol.cjs');
const {changeTools,validateChange}=require('../../dist/mcp/mcp-tools.cjs');

const timing={poll:2,tick:4,retry:60,handshake:1200,watchdog:1200,wait:2000,
  finish:160,invite:100,invitePoll:8,total:5000,review:3500};
const example={path:'main.c',content:'// REMOTE_BODY\n'};
const original='// LOCAL_PREVIEW_ONLY\nint old;\n';

function fixture(t,opts={}){
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-change-')));
  const path=join(root,example.path);
  const clip={text:'ordinary text'},writes={mac:[],guest:[]},controller=new AbortController();
  const activity=createActivity(),calls={prepare:0,apply:0,query:0};
  const board=side=>({backend:'mock',
    async read(){return clip.text},
    async write(frame){writes[side].push(frame);clip.text=frame}
  });
  const options={version:'1.5.0',timing:{...timing,...opts.timing}};
  const ubuntu=board('guest');
  const guest=createSessionGuest(ubuntu,{...options,
    query:async()=>{calls.query++;return 'ordinary read'},
    prepare:async()=>[['main.c','// immutable snapshot']],
    prepareChange:async(folder,name,args)=>{
      calls.prepare++;
      assert.equal(folder,root);
      const plan=await (opts.prepareChange??prepareChange)(folder,name,args);
      return {preview:plan.preview,apply(){calls.apply++;return plan.apply()}};
    }
  });
  const client=createSessionClient(board('mac'),{...options,activity,snapshotOnly:opts.snapshotOnly});
  const call=(name,args={},signal=controller.signal)=>client(name,args,signal);
  let seq=0;
  const send=async(action='mcpState',text)=>(await guest.handle({seq:++seq,action,text})).mcp;
  async function wait(phase){
    const until=Date.now()+4000;
    while(Date.now()<until){
      const state=await send();
      if(state.phase===phase)return state;
      assert.notEqual(state.phase,'error',state.message);
      await pause(5);
    }
    throw Error('timeout '+phase);
  }
  t.after(async()=>{
    controller.abort();
    await send('mcpCancel');
    fs.rmSync(root,{recursive:true,force:true});
    for(const frames of Object.values(writes)){
      assert.ok(frames.every(frame=>Buffer.byteLength(frame)<=512),'oversized clipboard packet');
    }
    const logs=JSON.stringify([activity.list(),(await send()).log]);
    assert.ok(!logs.includes(root));
    assert.doesNotMatch(logs,/REMOTE_BODY|LOCAL_PREVIEW_ONLY|PRIVATE_ERROR/);
  });
  return {root,path,clip,writes,guest,ubuntu,controller,calls,call,send,wait,
    listen:()=>send('mcpListenChange',root)};
}

// Inspect the decoded wire payload: searching the compressed frames for plaintext
// would not detect a file or a local error mistakenly included in a receipt.
function payload(frames,tag){
  const start=frames.find(s=>s.startsWith(tag+' S '));
  assert.ok(start,'missing '+tag+' payload');
  const [,,,count,bytes,sha]=start.split(' ');
  const parts=[];
  for(const frame of frames.filter(s=>s.startsWith(tag+' D '))){
    const [,,,index,data]=frame.split(' ');
    parts[Number(index)-1]=data;
  }
  assert.equal(parts.length,Number(count));
  return JSON.parse(decode(parts,Number(bytes),sha));
}
function checkReceipt(f,status){
  const request=payload(f.writes.mac,'W512');
  assert.match(request.nonce,/^[-_A-Za-z0-9]{16}$/);
  assert.deepEqual(payload(f.writes.guest,'R512'),{v:1,nonce:request.nonce,status});
}

test('one invitation, local review and explicit approval are required for each disk write',async t=>{
  const f=fixture(t);
  assert.equal((await f.send('mcpListenChange')).phase,'error');
  await assert.rejects(f.call('create_file',example),/Принять правку/);
  assert.equal(f.clip.text,'ordinary text');
  assert.equal((await f.listen()).phase,'waiting');
  assert.equal((await f.send('mcpApplyChange')).phase,'waiting');
  const content=example.content+'// '+randomBytes(4500).toString('hex')+'x'.repeat(109*1024)+' Пример 🍏\n';
  const task=f.call('create_file',{...example,content});
  const review=await f.wait('reviewChange');
  assert.match(review.request,/main\.c/);
  assert.ok(review.preview.includes(content));
  for(const action of ['mcpShare','mcpApprove','mcpPreview','mcpProbe','mcpListen','mcpListenChange'])
    assert.equal((await f.send(action,f.root)).phase,'reviewChange');
  assert.equal(fs.existsSync(f.path),false);
  assert.equal(f.writes.guest.some(s=>s.startsWith('R512 ')),false);
  assert.ok(f.writes.mac.filter(s=>s.startsWith('W512 D ')).length>10);
  await Promise.all([f.send('mcpApplyChange'),f.send('mcpApplyChange')]);
  assert.match(await task,/применено/);
  assert.equal((await f.wait('done')).preview,'');
  assert.equal(fs.readFileSync(f.path,'utf8'),content);
  checkReceipt(f,'applied');
  await f.send('mcpApplyChange');
  await assert.rejects(f.call('delete_file',{path:example.path}),/Принять правку/);
  assert.deepEqual(f.calls,{prepare:1,apply:1,query:0});
  assert.equal(fs.readFileSync(f.path,'utf8'),content);
});

test('declining returns only the status and discards the original text and replacement',async t=>{
  const f=fixture(t);
  fs.writeFileSync(f.path,original);
  await f.listen();
  const rejected=assert.rejects(f.call('edit_file',{path:example.path,old_text:'old',new_text:'REMOTE_BODY'}),
    /отклонил/);
  const review=await f.wait('reviewChange');
  assert.match(review.preview,/LOCAL_PREVIEW_ONLY/);
  assert.match(review.preview,/REMOTE_BODY/);
  await f.send('mcpDecline');
  await rejected;
  assert.equal((await f.wait('done')).preview,'');
  await f.send('mcpApplyChange');
  assert.equal(f.calls.apply,0);
  assert.equal(fs.readFileSync(f.path,'utf8'),original);
  checkReceipt(f,'declined');
});

test('cancel discards the plan and an old request cannot use a fresh invitation',async t=>{
  const f=fixture(t);
  await f.listen();
  const first=f.clip.text;
  const result=assert.rejects(f.call('create_file',example),/Подтверждение не получено/);
  await f.wait('reviewChange');
  assert.equal((await f.send('mcpCancel')).phase,'idle');
  await result;
  assert.equal((await f.send('mcpApplyChange')).preview,'');
  await f.listen();
  assert.notEqual(f.clip.text,first);
  const writes=f.writes.guest.length;
  f.clip.text=f.writes.mac.find(s=>s.startsWith('W512 S '));
  assert.ok(f.clip.text);
  await pause(50);
  assert.equal((await f.send('mcpApplyChange')).phase,'waiting');
  assert.equal(f.writes.guest.length,writes);
  assert.equal(f.calls.prepare,1);
  assert.equal(f.calls.apply,0);
  assert.equal(fs.existsSync(f.path),false);
});

test('late preview completion after cancellation cannot resurrect the plan',async t=>{
  const gate=Promise.withResolvers();
  const f=fixture(t,{prepareChange:()=>gate.promise});
  await f.listen();
  const result=assert.rejects(f.call('create_file',example),/Подтверждение не получено/);
  await f.wait('loading');
  const cancel=f.send('mcpCancel');
  gate.resolve({preview:'late preview',apply:()=>assert.fail('cancelled plan applied')});
  await Promise.all([result,cancel]);
  assert.equal((await f.send('mcpApplyChange')).phase,'idle');
  assert.equal((await f.send()).preview,'');
  assert.equal(f.calls.apply,0);
});

test('cancellation on the Mac invalidates an already displayed change',async t=>{
  const f=fixture(t);
  await f.listen();
  const result=assert.rejects(f.call('create_file',example),/Подтверждение не получено/);
  await f.wait('reviewChange');
  f.controller.abort();
  await result;
  assert.match(f.clip.text,/^B512 STOP /);
  await f.send('mcpApplyChange');
  assert.equal((await f.wait('idle')).preview,'');
  assert.equal(f.calls.apply,0);
  assert.equal(fs.existsSync(f.path),false);
});

test('ordinary clipboard input after review invalidates approval and survives cancellation',async t=>{
  const f=fixture(t);
  await f.listen();
  const result=assert.rejects(f.call('create_file',example),/Подтверждение не получено/);
  await f.wait('reviewChange');
  f.clip.text='new ordinary clipboard content';
  await f.send('mcpApplyChange');
  assert.equal((await f.wait('error')).preview,'');
  f.controller.abort();
  await result;
  assert.equal(f.calls.apply,0);
  assert.equal(fs.existsSync(f.path),false);
  assert.equal(f.clip.text,'new ordinary clipboard content');
});

test('a timed-out review cannot be approved later',async t=>{
  const f=fixture(t,{timing:{review:180}});
  await f.listen();
  const result=assert.rejects(f.call('create_file',example),/истекло/);
  await f.wait('reviewChange');
  await result;
  assert.equal((await f.wait('error')).preview,'');
  await f.send('mcpApplyChange');
  assert.equal(f.calls.apply,0);
  assert.equal(fs.existsSync(f.path),false);
  checkReceipt(f,'expired');
});

test('local preparation failures never cross the wire or reach the Mac log',async t=>{
  const f=fixture(t,{prepareChange:async root=>{throw Error('PRIVATE_ERROR '+root)}});
  await f.listen();
  await assert.rejects(f.call('create_file',example),error=>{
    assert.match(error.message,/не удалось подготовить/);
    assert.doesNotMatch(error.message,/PRIVATE_ERROR/);
    assert.ok(!error.message.includes(f.root));
    return true;
  });
  assert.match((await f.wait('error')).message,/PRIVATE_ERROR/);
  checkReceipt(f,'rejected');
  assert.equal(f.calls.apply,0);
});

test('a file changed after review is preserved and only failure status is sent',async t=>{
  const f=fixture(t);
  fs.writeFileSync(f.path,original);
  await f.listen();
  const result=assert.rejects(f.call('delete_file',{path:example.path}),/не смогла завершить/);
  assert.match((await f.wait('reviewChange')).preview,/LOCAL_PREVIEW_ONLY/);
  fs.writeFileSync(f.path,'other content');
  await f.send('mcpApplyChange');
  await result;
  await f.wait('error');
  assert.equal(fs.readFileSync(f.path,'utf8'),'other content');
  checkReceipt(f,'failed');
});

test('an active snapshot is never permission to write, even in snapshot-only reading mode',async t=>{
  const f=fixture(t,{snapshotOnly:true});
  await f.send('mcpPrepare',f.root);
  await f.wait('review');
  assert.equal((await f.listen()).phase,'review');
  await f.send('mcpShare');
  await f.call('open_project');
  await f.wait('done');
  await assert.rejects(f.call('create_file',example),/Принять правку/);
  assert.equal(f.calls.prepare,0);
  await f.listen();
  assert.match(await f.call('read_file',{path:example.path}),/immutable snapshot/);
  const task=f.call('create_file',example);
  await f.wait('reviewChange');
  assert.equal(fs.existsSync(f.path),false);
  await f.send('mcpApplyChange');
  await task;
  await f.wait('done');
  assert.equal(fs.readFileSync(f.path,'utf8'),example.content);
  assert.match(await f.call('read_file',{path:example.path}),/immutable snapshot/);
});

test('read, probe and change invitations are mutually exclusive',async t=>{
  const f=fixture(t);
  await f.send('mcpListen',f.root);
  await assert.rejects(f.call('create_file',example),/Принять правку/);
  await f.listen();
  assert.match(f.clip.text,/^B512 READY /);
  const read=assert.rejects(f.call('read_file',{path:example.path}),/отклонил/);
  await f.wait('request');
  assert.equal((await f.send('mcpApplyChange')).phase,'request');
  await f.send('mcpDecline');
  await read;
  await f.wait('done');
  await f.listen();
  const invite=f.clip.text;
  await assert.rejects(f.call('check_connection'),/Приглашение/);
  await assert.rejects(f.call('read_file',{path:example.path}),/Принять запрос/);
  await f.send('mcpProbe');
  await f.send('mcpPrepare',f.root);
  assert.equal(f.clip.text,invite);
  assert.deepEqual(f.calls,{prepare:0,apply:0,query:0});
});

test('a receipt from another request cannot report success',async t=>{
  const f=fixture(t);
  const id='A'.repeat(16);
  f.clip.text='B512 CHANGE '+id;
  const ctx={id,board:f.ubuntu,signal:f.controller.signal,timing,platform:'linux'};
  const task=assert.rejects(f.call('create_file',example),/Подтверждение не получено/);
  const {nonce}=JSON.parse(await exchange(ctx,'W512'));
  const other=(nonce[0]==='x'?'y':'x')+nonce.slice(1);
  await exchange(ctx,'R512',JSON.stringify({v:1,nonce:other,status:'applied'}));
  await task;
});

test('change contracts reject invalid paths, control characters, and surprises locally',async t=>{
  const f=fixture(t);
  const valid={
    create_file:example,edit_file:{path:'a.c',old_text:'x',new_text:'y'},
    delete_file:{path:'a.c'},rename_file:{path:'a.c',new_path:'b.c'},
    create_directory:{path:'src'},remove_directory:{path:'src'}
  };
  assert.deepEqual(changeTools.map(tool=>tool.name).sort(),Object.keys(valid).sort());
  for(const {name,annotations} of changeTools){
    assert.equal(annotations.readOnlyHint,false);
    assert.ok(validateChange(name,valid[name]));
    for(const bad of [{path:'../other'},{path:'/tmp/test.c'},{path:'a\\b.c'},{extra:true}])
      assert.throws(()=>validateChange(name,{...valid[name],...bad}));
  }
  for(const content of ['a\0b','\u202e','x\r\n'])
    await assert.rejects(f.call('create_file',{...example,content}));
  assert.ok(validateChange('edit_file',{path:'a.c',old_text:'x'.repeat(32768),new_text:'y'.repeat(32768)}));
  assert.equal(f.clip.text,'ordinary text');
  assert.equal(f.calls.prepare,0);
});
