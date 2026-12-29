'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {projectIdentity}=require('../../dist/edits/project-change.cjs');
const {databaseName}=require('../../dist/project/project-index.cjs');
const {runMemory}=require('../../dist/project/project-memory.cjs');
const {topics,validateMemory,memoryTools}=require('../../dist/project/memory-tools.cjs');
const note={topic:'decision',title:'Решение',body:'Проверить режим SPI после сброса.',path:'src/spi.c'};

async function setup(t){
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-notes-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  async function project(name){
    const root=join(home,name,'linux');
    fs.mkdirSync(root,{recursive:true});
    const rootId=await projectIdentity(root);
    const file=join(home,'.local','share','buffer512','memory',databaseName(root,rootId));
    const query=(tool,args={},signal)=>runMemory(root,tool,args,{rootId,home,signal});
    return {root,file,query};
  }
  return {home,project,...await project('first')};
}
test('persistent notes are private, scoped to folder identity and separate from the disposable index',async t=>{
  const {home,root,file,query,project}=await setup(t);
  const other=await project('second');
  assert.equal((await query('project_context')).total,0);
  assert.ok(!fs.existsSync(file));
  const {id,revision}=await query('memory_save',note);
  assert.equal(revision,1);
  assert.equal((fs.statSync(file).mode&0o777),0o600);
  assert.notEqual(file,other.file);
  await other.query('memory_save',{...note,body:'Другое решение'});
  await assert.rejects(other.query('memory_get',{id}));
  const again=await project('first');
  assert.equal((await again.query('memory_get',{id})).body,note.body);
  const next=await query('memory_save',{...note,id,body:'Обновление',expected_revision:1});
  assert.equal(next.revision,2);
  await assert.rejects(query('memory_save',{...note,id,expected_revision:1}),/изменилась/);
  await assert.rejects(query('memory_delete',{id,expected_revision:1}),/изменилась/);
  await query('memory_delete',{id,expected_revision:2});
  assert.equal((await query('project_context')).total,0);
  await assert.rejects(query('memory_get',{id}));
  await assert.rejects(query('memory_save',note,AbortSignal.abort()));
  fs.renameSync(root,join(home,'moved'));
  fs.mkdirSync(root);
  await assert.rejects(query('memory_save',note));
  assert.equal((await (await project('first')).query('project_context')).total,0);
});
test('all seven topics, literal Unicode search, folder boundaries, summaries and pagination',async t=>{
  const {query}=await setup(t);
  for(const topic of topics)await query('memory_save',{...note,topic});
  const summary=await query('project_context');
  assert.equal(summary.groups.length,7);
  const page=await query('memory_search',{query:'РЕжИМ spi',path:'src',limit:3});
  assert.equal(page.items.length,3);
  assert.equal(page.nextOffset,3);
  assert.equal((await query('memory_search',{offset:page.nextOffset})).items.length,4);
  assert.equal((await query('memory_search',{path:'sr'})).items.length,0);
  assert.equal((await query('memory_search',{query:'%',topic:'issue'})).items.length,0);
  assert.equal((await query('memory_search',{topic:'issue'})).items.length,1);
});
test('memory rejects unknown fields, stale writes and links before creating the database',async t=>{
  const {home,query}=await setup(t);
  for(const args of [{path:'../hello.c'},{topic:'x'},{expected_revision:1},{body:' '},{title:'\n'},{body:'я'.repeat(11000)},{sql:'x'}])
    assert.throws(()=>validateMemory('memory_save',{...note,...args}));
  assert.deepEqual(memoryTools.filter(t=>!t.annotations.readOnlyHint).map(t=>t.name),['memory_save','memory_delete']);
  fs.symlinkSync(home,join(home,'.local'));
  await assert.rejects(query('memory_save',note));
  assert.ok(!fs.existsSync(join(home,'share')));
});
