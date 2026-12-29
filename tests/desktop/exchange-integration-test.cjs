'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {setTimeout:pause}=require('node:timers/promises');
const {createWorker}=require('../../dist/desktop/worker-client.cjs');
const {createServices}=require('../../dist/desktop/services.cjs');
const {createSessionClient}=require('../../dist/mcp/mcp-session.cjs');

const version='1.5.2';
const unavailable='Буфер обмена недоступен';
const profile=()=>fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-exchange-')));

function records(home,platform){
  const dir=join(home,'Logs');
  // An operation may start on one UTC day and finish on another.
  return fs.readdirSync(dir).sort().flatMap(name=>{
    assert.match(name,/^exchange-\d{4}-\d{2}-\d{2}\.jsonl$/);
    const text=fs.readFileSync(join(dir,name),'utf8');
    assert.ok(text.endsWith('\n'));
    assert.doesNotMatch(text,/private-fixture|B512 CHECK|T51 H/);
    return text.trimEnd().split('\n').map(line=>{
      const row=JSON.parse(line);
      assert.equal(new Date(row.time).toISOString(),row.time);
      assert.equal(name,'exchange-'+row.time.slice(0,10)+'.jsonl');
      assert.equal(row.platform,platform);
      assert.equal(row.version,version);
      assert.ok(Number.isSafeInteger(row.elapsedMs)&&row.elapsedMs>=0);
      if(row.source==='mcp')assert.match(row.id,/^[0-9a-f-]{36}$/);
      return row;
    });
  });
}

test('Ubuntu worker logs clipboard failures once per operation, excluding polling and cancellation',async t=>{
  const home=profile();
  let denied=true,clipboard='',seq=0;
  const board={
    backend:'mock',
    async read(){
      if(denied)throw Error('private-fixture: clipboard read failed');
      return clipboard;
    },
    async write(text){
      // Let the MCP invitation through. Fail the read inside its transfer.
      if(denied&&text.startsWith('T51 H '))throw Error('private-fixture: clipboard write failed');
      clipboard=text;
    }
  };
  const worker=createWorker(board,{home,config:home,logRoot:home,version},assert.fail);
  t.after(async()=>{
    try{await worker.close()}
    finally{fs.rmSync(home,{recursive:true,force:true})}
  });
  const send=action=>worker.handle({action,seq:++seq});
  async function waitForError(action){
    const deadline=performance.now()+5000;
    do{
      const reply=await send(action);
      const state=reply.mcp??reply;
      if(state.phase==='error')return state;
      await pause(10);
    }while(performance.now()<deadline);
    assert.fail('No failure reported by '+action);
  }
  await send('mcpProbe');
  const probe=await waitForError('mcpState');
  assert.equal(probe.log.length,1);
  assert.equal(probe.log[0].status,'error');
  assert.equal(records(home,'linux').length,1);
  for(const action of ['test','receive']){
    await send(action);
    await waitForError('state');
    for(let i=0;i<3;i++){
      await send('state');
      await send('mcpState');
    }
  }
  const failures=records(home,'linux');
  assert.deepEqual(failures.map(row=>[row.source,row.action,row.reason]),[
    ['mcp','Проверка связи с Mac',unavailable],
    ['transfer','test',unavailable],
    ['transfer','receive',unavailable]
  ]);
  assert.equal(failures[0].id,probe.log[0].id);
  denied=false;
  assert.equal((await send('mcpProbe')).mcp.phase,'probing');
  assert.equal((await send('mcpCancel')).mcp.phase,'idle');
  assert.equal((await send('receive')).phase,'receiving');
  assert.equal((await send('cancel')).phase,'idle');
  await worker.close();
  assert.deepEqual(records(home,'linux'),failures);
});

test('Windows MCP client logs a failed check_connection without a renderer or duplicate history entries',async t=>{
  const home=profile();
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const services=createServices(home,{},'win32',{version});
  const client=createSessionClient({backend:'missing',read:assert.fail,write:assert.fail},services);
  await assert.rejects(client('check_connection',{},AbortSignal.timeout(3000)),/нет доступа к буферу/i);
  const history=services.entries();
  assert.equal(history.length,1);
  assert.equal(history[0].status,'error');
  assert.deepEqual(services.entries(),history);
  const failures=records(home,'win32');
  assert.equal(failures.length,1);
  assert.equal(failures[0].source,'mcp');
  assert.equal(failures[0].action,'Проверка связи с Ubuntu');
  assert.equal(failures[0].reason,unavailable);
  assert.equal(failures[0].id,history[0].id);
});
