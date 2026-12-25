'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {createHash}=require('node:crypto');
const {projectIdentity}=require('./project-change.cjs');
const {createIndex,databaseName}=require('./project-index.cjs');
const {indexTools,validateIndex}=require('./index-tools.cjs');
const {validateGit}=require('./git-tools.cjs');
function fixture(t){
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'index-')));
  const sessions=[];
  t.after(async()=>{for(const s of sessions)await s.close();fs.rmSync(home,{force:true,recursive:true})});
  function folder(parent){
    const root=join(home,parent,'linux');
    fs.mkdirSync(join(root,'src'),{recursive:true});
    return root;
  }
  async function open(root){
    const rootId=await projectIdentity(root);
    const s=createIndex(root,{rootId,home});
    sessions.push(s);
    return {...s,db:join(home,'.cache','buffer512','indexes',databaseName(root,rootId))};
  }
  return {home,folder,open};
}

const header='typedef struct spi_device {\n  int id;\n} device_t;\n';
const body='#include "chip.h"\n#define FLASH 42\nint probe(void) {\n  return FLASH; // PRIVATE_BODY_ONLY\n}\nint boot(void) { return probe(); }\n';
const symbol='probe';
test('all fourteen project tools use the local index and selectively read bodies',async t=>{
  const f=fixture(t),root=f.folder('a'),path='src/main.c';
  fs.writeFileSync(join(root,path),body.replaceAll('\n','\r\n'));
  fs.writeFileSync(join(root,'src/chip.h'),header);
  const {query,db}=await f.open(root);
  assert.equal((await query('project_summary')).files,2);
  assert.deepEqual((await query('project_tree')).items.map(r=>r.name),['src/']);
  assert.deepEqual((await query('project_tree',{path:'src'})).items.map(r=>r.name),['chip.h','main.c']);
  const outline=await query('file_outline',{path});
  assert.ok(outline.items.find(s=>s.name==='boot'&&s.kind==='function'));
  assert.doesNotMatch(JSON.stringify(outline),/PRIVATE_BODY_ONLY/);
  const result=await query('get_function',{symbol});
  assert.match(result.text,/return FLASH/);
  assert.doesNotMatch(result.text,/boot/);
  assert.equal(result.start,3);
  assert.equal((await query('get_function',{symbol,limit:1})).nextOffset,1);
  assert.match((await query('get_function',{symbol,offset:1})).text,/return FLASH/);
  assert.match((await query('get_struct',{symbol:'device_t'})).text,/int id/);
  assert.equal((await query('get_callers',{symbol})).items[0].caller,'boot');
  assert.equal((await query('get_callees',{symbol:'boot'})).items[0].callee,'probe');
  assert.equal((await query('get_dependencies',{path})).items[0].target,'chip.h');
  assert.ok((await query('get_references',{symbol})).items.some(r=>r.line===6));
  assert.equal((await query('find_definition',{symbol})).items[0].line,3);
  const sha=createHash('sha256').update(body).digest('hex');
  assert.equal((await query('file_info',{path})).sha256,sha);
  const read=await query('read_source',{path,start_line:1,end_line:1});
  assert.equal(read.sha256,sha);assert.equal(read.nextLine,2);
  assert.equal(read.text,'#include "chip.h"');
  assert.equal((await query('search_code',{query:'PRIVATE_BODY_ONLY',path:'src'})).items.length,1);
  assert.equal((await query('get_changes')).items.length,0);
  assert.equal(fs.statSync(db).mode&0o777,0o600);
  assert.equal(fs.readFileSync(db).includes('PRIVATE_BODY_ONLY'),false);
});
test('same-named roots have independent databases and persistent revisions across restarts',async t=>{
  const f=fixture(t),root=f.folder('one'),other=f.folder('two');
  const aFile=join(root,'src/driver.c');
  fs.writeFileSync(aFile,body);
  fs.writeFileSync(join(other,'src/driver.c'),'void other(void) {}');
  const a=await f.open(root),b=await f.open(other);
  const first=(await a.query('project_summary')).revision;
  assert.equal((await b.query('project_summary')).files,1);
  assert.notEqual(a.db,b.db);
  assert.ok(fs.existsSync(a.db)&&fs.existsSync(b.db));
  assert.equal((await b.query('find_definition',{symbol})).items.length,0);
  await a.close();
  fs.writeFileSync(aFile,'void replacement(void) {}');
  fs.writeFileSync(join(root,'src/new.c'),body);
  const restored=await f.open(root);
  assert.equal(restored.db,a.db);
  const changes=await restored.query('get_changes',{since:first});
  assert.deepEqual(changes.items.map(r=>r.kind),['modified','added']);
  assert.equal(changes.revision,first+1);
  assert.equal((await restored.query('get_function',{symbol})).path,'src/new.c');
  fs.unlinkSync(aFile);
  const next=await restored.query('get_changes',{since:changes.revision});
  assert.equal(next.items[0].kind,'deleted');
  assert.equal((await restored.query('project_summary',{refresh:true})).revision,next.revision);
});
test('live refresh, multiple definitions and pagination never return the wrong body',async t=>{
  const f=fixture(t),root=f.folder('proj');
  for(const name of ['a','b','c'])fs.writeFileSync(join(root,name+'.c'),body);
  const {query,invalidate}=await f.open(root);
  const page=await query('find_definition',{symbol,limit:2});
  assert.equal(page.nextOffset,2);
  assert.equal((await query('find_definition',{symbol,offset:2})).items.length,1);
  assert.equal((await query('get_function',{symbol})).matches.length,3);
  const path='a.c';
  fs.writeFileSync(join(root,path),'int changed(void) {return 87;}\n');
  assert.equal((await query('get_function',{path,symbol})).building,true);
  assert.match((await query('get_function',{path,symbol:'changed'})).text,/87/);
  fs.unlinkSync(join(root,path));invalidate([path]);
  assert.equal((await query('find_definition',{symbol:'changed'})).items.length,0);
});
test('excluded files, bad paths, a changed root and symlinked databases fail closed',async t=>{
  const f=fixture(t),root=f.folder('proj');
  fs.writeFileSync(join(root,'blocked.c'),body);
  fs.linkSync(join(root,'blocked.c'),join(root,'link.c'));
  fs.symlinkSync(join(root,'blocked.c'),join(root,'symbolic.c'));
  for(const path of ['token.c','.hidden.c','junk.exe'])fs.writeFileSync(join(root,path),body);
  fs.writeFileSync(join(root,'binary.c'),'\0');
  fs.writeFileSync(join(root,'big.c'),Buffer.alloc(1024*1024+1));
  const {query,db,close}=await f.open(root);
  assert.equal((await query('project_summary')).files,0);
  for(const path of ['../other.c','token.c','link.c','symbolic.c','big.c','binary.c','.hidden.c','junk.exe'])
    await assert.rejects(query('read_source',{path}));
  await close();
  fs.renameSync(db,db+'.old');fs.symlinkSync(db+'.old',db);
  const blocked=await f.open(root);
  await assert.rejects(blocked.query('project_summary'));
  const check=f.folder('dir'),s=await f.open(check);
  await s.query('project_summary');
  fs.renameSync(check,check+'-old');fs.mkdirSync(check);
  await assert.rejects(s.query('project_summary'));
});
test('index and Git reject untrusted keys, invalid ranges, paths and flags',()=>{
  assert.equal(indexTools.length,14);
  for(const [name,args] of [['read_source',{path:'src/a.c',end_line:301}],['search_code',{query:''}],
    ['get_struct',{symbol:'foo;'}],['project_summary',{refresh:1}],['get_changes',{since:-1}],
    ['file_outline',{path:'./main.c'}],['get_function',{symbol,path:'/tmp/path.c'}],['get_callers',{symbol,more:1}]])
    assert.throws(()=>validateIndex(name,args));
  for(const [name,args] of [['git_push',{force:true}],['git_switch',{branch:'--detach'}],['git_rebase',{onto:'bad@{1}'}],
    ['git_stage',{paths:['.git/hooks/a.c']}],['git_diff',{path:'../secret.c'}],['git_log',{limit:1000}]])
    assert.throws(()=>validateGit(name,args));
});
