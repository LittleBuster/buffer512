'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {makeBoard}=require('../desktop/clipboard.cjs');
const {folderStore}=require('../desktop/folder.cjs');
const {createWorker}=require('../desktop/worker-client.cjs');
const {createGuestApp}=require('../desktop/guest.cjs');
const {makeStore}=require('./profile.cjs');

function temp(t){
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-home-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return home;
}
function clipboard(){
  let current='unchanged';
  const writes=[];
  const board=makeBoard({readText:()=>current,writeText:value=>{current=value;writes.push(value)}},'linux');
  return {board,writes};
}

test('Electron clipboard enforces byte limits and respects cancellation',async()=>{
  const {board,writes}=clipboard();
  await board.write('я'.repeat(256));
  assert.equal((await board.read(512)).length,256);
  assert.equal(await board.read(511),'');
  await assert.rejects(board.write('late',AbortSignal.abort()),{name:'AbortError'});
  await assert.rejects(board.read(512,AbortSignal.abort()),{name:'AbortError'});
  assert.equal(writes.length,1);
});

test('Guest reuses only private folder hints and never accepts a path in editor text',async t=>{
  const home=temp(t),folders=folderStore(home,home),{board,writes}=clipboard();
  const file=join(home,'clip512','mcp-folder');
  folders.save(home);
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  assert.equal(folders.load(),home);
  fs.chmodSync(file,0o644);
  assert.equal(folders.load(),'');
  fs.unlinkSync(file);
  const target=join(home,'other');
  fs.writeFileSync(target,home,{mode:0o600});
  fs.symlinkSync(target,file);
  assert.equal(folders.load(),'');
  const app=createGuestApp(board,{folders,store:makeStore('linux',home),version:'1.0.0'});
  const send=(action,fields)=>app.handle({seq:1,action,...fields});
  assert.equal((await send('mcpStartEdits',{text:home})).mcp.phase,'idle');
  assert.equal((await send('mcpChooseFolder',{chosen:home+'\n'})).folder,'');
  assert.equal((await send('mcpChooseFolder',{chosen:home})).folder,home);
  assert.equal((await send('mcpEnableBothGit',{remember:true})).mcp.phase,'idle');
  assert.equal(folders.load(),'');
  assert.deepEqual(writes,[]);
  folders.save(home);
  assert.equal(fs.readFileSync(target,'utf8'),home);
  await app.close();
  const restarted=createGuestApp(board,{folders,store:makeStore('linux',home),version:'1.0.0'});
  const state=await restarted.handle({seq:2,action:'mcpState'});
  assert.equal(state.folder,home);
  assert.equal(state.mcp.phase,'idle');
  assert.equal((await restarted.handle({seq:3,action:'mcpForgetFolder'})).folder,'');
  assert.equal(folders.load(),'');
  await restarted.close();
});

test('Guest worker serializes editor and MCP, releases clipboard and closes without a grant',async t=>{
  const home=temp(t),{board,writes}=clipboard();
  const worker=createWorker(board,{home,config:home,version:'1.0.0'},assert.fail);
  t.after(()=>worker.close());
  let seq=0;
  const send=(action,fields)=>worker.handle({action,seq:++seq,...fields});
  assert.equal((await send('state')).platform,'linux');
  assert.equal((await send('mcpChooseFolder',{chosen:home})).folder,home);
  assert.equal((await send('mcpProbe')).mcp.phase,'probing');
  assert.match((await send('copy',{text:'blocked'})).error,/MCP/);
  assert.equal((await send('mcpForgetFolder')).folder,home);
  assert.equal((await send('mcpCancel')).mcp.phase,'idle');
  await send('copy',{text:'allowed'});
  assert.ok(writes.some(text=>text.startsWith('B512 CHECK ')));
  assert.ok(!writes.includes('blocked'));
  assert.equal(writes.at(-1),'allowed');
  assert.equal((await send('mcpStartEdits')).mcp.phase,'pairing');
  await worker.close();
  await assert.rejects(send('state'));
});
