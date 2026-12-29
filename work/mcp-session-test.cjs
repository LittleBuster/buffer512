'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {setTimeout:pause}=require('node:timers/promises');
const {randomBytes}=require('node:crypto');
const {createSessionClient,createSessionGuest}=require('./mcp-session.cjs');
const {createActivity}=require('./mcp-activity.cjs');

const timing={poll:2,tick:4,retry:60,handshake:1200,watchdog:1200,wait:1800,
  finish:180,invite:300,invitePoll:8,total:4600};
function fixture(t,opts={}){
  const frames=[],board={backend:'mock',text:'не трогать',reads:0,
    async read(){this.reads++;return this.text},
    async write(frame){frames.push(frame);this.text=frame}};
  const ctl=new AbortController();
  const data={files:[['src/a.c','void init() {}\n// do not log\n']],stored:null,prepared:0};
  const activity=createActivity();
  const vault={
    async save(obj){if(opts.locked)throw Error('Связка заблокирована');data.stored=structuredClone(obj)},
    async load(){return structuredClone(data.stored)},
    async forget(){data.stored=null}
  };
  const shared={timing:{...timing,...opts.timing},version:'1.4.0'};
  const guest=createSessionGuest(board,{...shared,prepare:async root=>{
    data.prepared++;
    assert.equal(root,'/test');
    return structuredClone(data.files);
  },query:()=>assert.fail('unexpected filesystem query')});
  const send=async(action='mcpState',text)=>(await guest.handle({seq:1,action,text})).mcp;
  const wait=async phase=>{
    const until=Date.now()+3200;
    while(Date.now()<until){
      const s=await send();
      if(s.phase===phase)return s;
      if(s.phase==='error')throw Error(s.message);
      await pause(5);
    }
    throw Error('timeout '+phase);
  };
  const client=()=>{
    const invoke=createSessionClient(board,{...shared,vault,activity,snapshotOnly:opts.snapshotOnly,
      viewer:async()=>'detected'});
    return (name,args={})=>invoke(name,args,ctl.signal);
  };
  async function review(saved=false){
    await send(saved?'mcpPrepareSaved':'mcpPrepare','/test');
    return wait('review');
  }
  t.after(async()=>{ctl.abort();await send('mcpCancel')});
  return {frames,board,data,activity,ctl,guest,send,wait,client,call:client(),review};
}

test('Review is local, immutable, bounded to one user approval. Repeated reads do not touch the clipboard',async t=>{
  const f=fixture(t);
  f.data.files.push(['src/b.c','// '+randomBytes(3600).toString('hex')]);
  const s=await f.review();
  assert.ok(f.guest.busy());
  assert.equal(s.saved,false);
  assert.match(s.preview,/src\/a\.c/);
  assert.match(s.preview,/void init/);
  f.data.files[0][1]='changed after review';
  assert.equal(f.board.reads,0);
  assert.equal(f.frames.length,0);
  await f.send('mcpShare');
  assert.match(await f.call('open_project'),/до закрытия проекта/);
  const done=await f.wait('done');
  assert.match(done.message,/в памяти MCP/);
  assert.equal(done.preview,'');
  assert.equal(done.saved,false);
  assert.ok(!f.guest.busy());
  assert.equal(f.data.prepared,1);
  assert.equal(f.data.stored,null);
  assert.ok(f.frames.filter(frame=>frame.startsWith('J512 D')).length>5);
  assert.ok(f.frames.every(frame=>Buffer.byteLength(frame)<=512));
  assert.equal(done.log.filter(x=>x.action.startsWith('Передача')).length,1);
  const reads=f.board.reads,writes=f.frames.length;
  assert.match(await f.call('list_files'),/src\/a\.c/);
  assert.match(await f.call('grep',{query:'do not log'}),/src\/a\.c:2/);
  assert.match(await f.call('read_file',{path:'src/a.c'}),/1: void init/);
  assert.match(await f.call('find_symbol',{symbol:'init'}),/src\/a\.c:1/);
  await assert.rejects(f.call('read_file',{path:'src/missing.c'}),/отсутствует/);
  await assert.rejects(f.call('read_file',{path:'../private.c'}));
  await assert.rejects(f.call('open_project',{root:'any'}));
  assert.equal(f.board.reads,reads);
  assert.equal(f.frames.length,writes);
  assert.equal(f.activity.list().length,8);
  assert.ok(!JSON.stringify(f.activity.list()).includes('do not log'));
  assert.ok(f.activity.list().every(x=>x.end>=x.start));
  assert.match(await f.client()('project_status'),/нет\./);
});

test('Persistent snapshot survives a new MCP process, respects GUI forget, close removes the saved copy',async t=>{
  const f=fixture(t);
  assert.equal((await f.review(true)).saved,true);
  await f.send('mcpShare');
  assert.match(await f.call('open_project'),/сохранён/);
  assert.equal((await f.wait('done')).saved,true);
  const second=f.client();
  const reads=f.board.reads;
  assert.match(await second('project_status'),/сохранён/);
  assert.match(await second('list_files'),/src\/a.c/);
  assert.match(await second('close_project'),/удалена/);
  assert.equal(f.data.stored,null);
  assert.match(await f.call('project_status'),/Активного снимка нет/);
  await assert.rejects(f.call('list_files'),/закрыт/);
  await assert.rejects(f.call('read_file',{path:'src/a.c'}),/закрыт/);
  assert.equal(f.board.reads,reads);
});

test('Probe uses a fresh invitation, reads no project, exposes no files and logs a single action',async t=>{
  const f=fixture(t,{timing:{invite:30}});
  assert.match(await f.call('project_status'),/обнаружен.*пока нет/);
  assert.equal(f.board.reads,0);
  await f.send('mcpProbe');
  await assert.rejects(f.call('open_project'),/Приглашение/);
  assert.equal(f.frames.length,1);
  assert.match(await f.call('check_connection'),/Ubuntu ответила.*1\.4\.0/);
  const s=await f.wait('done');
  assert.equal(s.log.length,1);
  assert.equal(s.log[0].status,'done');
  assert.match(await f.call('project_status'),/Buffer512 1\.4\.0/);
  await assert.rejects(f.call('check_connection'),/Приглашение/);
  assert.equal(f.data.prepared,0);
  assert.equal(f.data.stored,null);
  assert.deepEqual((await f.send('mcpClearLog')).log,[]);
});

test('check_connection accepts a late invitation and stops polling after 20 seconds by default',{timeout:3000},async t=>{
  const f=fixture(t,{timing:{invite:undefined,invitePoll:1}});
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  // Advance only the invitation clock. The actual probe and receipt still use both peers.
  t.mock.method(f.board,'read',async()=>{
    now+=19_999;
    await f.send('mcpProbe');
    return '';
  },{times:1});
  assert.match(await f.call('check_connection'),/Ubuntu ответила/);
  await f.wait('done');

  let polls=0;
  t.mock.method(f.board,'read',async()=>{
    assert.ok(++polls<=2,'polled beyond the 20-second deadline');
    now+=polls===1?19_999:1;
    return '';
  });
  await assert.rejects(f.call('check_connection'),/Приглашение не получено/);
  assert.equal(polls,2);
});

test('Keychain error is reported to both sides, no plaintext fallback or acknowledgement of storage',async t=>{
  const f=fixture(t,{locked:true});
  await f.review(true);
  await f.send('mcpShare');
  await assert.rejects(f.call('open_project'),/заблокирована/);
  const s=await f.wait('error');
  assert.equal(s.saved,false);
  assert.match(s.message,/не принял/);
  assert.equal(f.data.stored,null);
  assert.match(await f.call('project_status'),/Активного снимка нет/);
  assert.equal(f.activity.list()[0].status,'error');
  assert.ok(!f.frames.some(frame=>frame.startsWith('B512 STOP ')),'do not overwrite the error receipt');
});

test('Guest cancel and review timeout discard files with no publication',async t=>{
  const f=fixture(t,{timing:{snapshotReview:70}});
  await f.review();
  await f.send('mcpCancel');
  assert.equal((await f.send('mcpShare')).phase,'idle');
  assert.equal(f.frames.length,0);
  await f.review();
  await f.wait('error');
  const error=await f.send('mcpShare');
  assert.equal(error.preview,'');
  assert.equal(f.frames.length,0);
  assert.equal(error.log[1].status,'cancelled');
  await f.send('mcpProbe');
  await f.send('mcpCancel');
  assert.match(f.board.text,/^B512 STOP/);
});

test('In-memory snapshot survives a year, stays private to this process and can be replaced or closed',async t=>{
  const f=fixture(t,{snapshotOnly:true});
  await assert.rejects(f.call('list_files'),/Только снимок/);
  assert.equal(f.board.reads,0);
  await f.review();
  await f.send('mcpShare');
  await f.call('open_project');
  await f.wait('done');
  const reads=f.board.reads;
  const now=Date.now;
  t.mock.method(Date,'now',()=>now()+365*24*60*60*1000);
  assert.match(await f.call('project_status'),/в памяти MCP/);
  assert.match(await f.call('grep',{query:'init'}),/src\/a\.c:1/);
  await assert.rejects(f.client()('list_files'),/Только снимок/);
  assert.equal(f.data.stored,null);
  assert.equal(f.board.reads,reads);
  f.data.files=[['src/b.c','void changed() {}']];
  await f.review();
  await f.send('mcpShare');
  await f.call('open_project');
  await f.wait('done');
  const afterReplacement=f.board.reads;
  assert.match(await f.call('list_files'),/src\/b\.c/);
  await assert.rejects(f.call('read_file',{path:'src/a.c'}),/отсутствует/);
  await f.call('close_project');
  await assert.rejects(f.call('list_files'),/Только снимок/);
  assert.match(await f.call('project_status'),/Активного снимка нет/);
  assert.equal(f.board.reads,afterReplacement);
});

test('Untrusted or corrupt saved paths are rejected. No raw errors, probes or query text in log',async t=>{
  const f=fixture(t);
  f.data.stored={v:1,created:Date.now(),files:[['../foo.c','private data']]};
  await assert.rejects(f.call('grep',{query:'sensitive query'}));
  await assert.rejects(f.call('project_status'));
  assert.equal(f.board.reads,0);
  assert.doesNotMatch(JSON.stringify(f.activity.list()),/sensitive|private data|foo\.c/);
  await f.call('close_project');
  assert.equal(f.data.stored,null);
});

test('Cancelling a Mac operation records cancellation and leaves ordinary clipboard contents intact',async t=>{
  const f=fixture(t);
  const task=f.call('check_connection');
  f.ctl.abort();
  await assert.rejects(task,/отменён/);
  assert.equal(f.frames.length,0);
  assert.equal(f.activity.list()[0].status,'cancelled');
});

test('a project snapshot over 256 KiB with over 128 files transfers and reopens intact',async t=>{
  const f=fixture(t);
  f.data.files.push(['src/large.c','// '+'a'.repeat(300000)]);
  for(let i=0;i<130;i++)f.data.files.push(['src/part'+i+'.c','int part'+i+';\n']);
  await f.review(true);
  await f.send('mcpShare');
  await f.call('open_project');
  await f.wait('done');
  assert.deepEqual(f.data.stored.files,f.data.files);
  assert.match(await f.client()('read_file',{path:'src/part129.c'}),/int part129/);
  assert.ok(f.frames.every(frame=>Buffer.byteLength(frame)<=512));
});
