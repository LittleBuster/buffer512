'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {createHash}=require('node:crypto');
const {projectIdentity}=require('../../dist/edits/project-change.cjs');
const {createIndex,databaseName}=require('../../dist/project/project-index.cjs');
const {indexTools,validateIndex}=require('../../dist/project/index-tools.cjs');
const {validateGit}=require('../../dist/git/git-tools.cjs');
function fixture(t){
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'index-')));
  const sessions=[];
  t.after(async()=>{for(const s of sessions)await s.close();fs.rmSync(home,{force:true,recursive:true})});
  function folder(parent){
    const root=join(home,parent,'linux');
    fs.mkdirSync(join(root,'src'),{recursive:true});
    return root;
  }
  async function open(root,signal){
    const rootId=await projectIdentity(root);
    const s=createIndex(root,{rootId,home,signal});
    sessions.push(s);
    return {...s,db:join(home,'.cache','buffer512','indexes',databaseName(root,rootId))};
  }
  return {home,folder,open};
}

const header='typedef struct spi_device {\n  int id;\n} device_t;\n';
const body='#include "chip.h"\n#define FLASH 42\nint probe(void) {\n  return FLASH; // PRIVATE_BODY_ONLY\n}\nint boot(void) { return probe(); }\n';
const symbol='probe';
test('progress counts only candidates and exposes the same phases while project_summary waits',async t=>{
  const f=fixture(t),root=f.folder('progress');
  for(const name of ['src/first.c','src/second.c','token.c','ignore.bin','.hidden.c'])fs.writeFileSync(join(root,name),body);
  fs.writeFileSync(join(root,'large.c'),Buffer.alloc(1024*1024+1));
  fs.symlinkSync(join(root,'src/first.c'),join(root,'link.c'));
  fs.writeFileSync(join(root,'hard.c'),body);
  fs.linkSync(join(root,'hard.c'),join(root,'alias.c'));
  fs.mkdirSync(join(root,'build'));
  fs.writeFileSync(join(root,'build/hidden.c'),body);
  const gate=Promise.withResolvers(),lstat=fs.promises.lstat;
  let index,finalizing;
  t.mock.method(fs.promises,'lstat',async (path,options)=>{
    const progress=index?.status();
    if(progress?.phase==='indexing'&&progress.processed===1&&path.endsWith('.c'))await gate.promise;
    if(progress?.phase==='finalizing')finalizing=progress;
    return lstat(path,options);
  });
  index=await f.open(root);
  try{
    assert.deepEqual(index.status(),{phase:'counting',processed:0,total:null,elapsed:0,eta:null,rate:0,
      revision:0,files:null,functions:null,structs:null,macros:null,skipped:0});
    const {building,processed,indexStatus}=await index.query('project_summary');
    assert.equal(building,true);
    assert.equal(processed,1);
    assert.equal(indexStatus.phase,'indexing');
    assert.equal(indexStatus.processed,processed);
    // Candidates are counted from metadata. The large binary is rejected
    // when it is actually read, just like a short binary.
    assert.equal(indexStatus.total,3);
    assert.ok(indexStatus.rate>0&&Number.isInteger(indexStatus.eta)&&indexStatus.eta>0);
    assert.ok(Number.isInteger(indexStatus.elapsed)&&indexStatus.elapsed>=0);
    assert.equal(indexStatus.files,null);
  }finally{gate.resolve()}
  const summary=await index.query('project_summary');
  assert.equal(finalizing.processed,3);
  assert.equal(finalizing.files,null);
  assert.deepEqual(summary.indexStatus,index.status());
  assert.equal(summary.indexStatus.phase,'ready');
  assert.equal(summary.indexStatus.eta,0);
  assert.equal(summary.indexStatus.files,2);
  assert.equal(summary.indexStatus.skipped,3);
  assert.equal(summary.indexStatus.revision,summary.revision);
});
test('multi-megabyte C files support symbol lookup, bounded line pages and exact normalized hashes',async t=>{
  const f=fixture(t),root=f.folder('large'),path='src/main.c';
  const source=' '.repeat(2*1024*1024-1)+'\r\n'+body;
  fs.writeFileSync(join(root,path),source);
  const {query}=await f.open(root);
  const summary=await query('project_summary');
  assert.equal(summary.files,1);
  assert.equal(summary.textOnly,0);
  assert.equal(summary.skipped,0);
  assert.equal(summary.bytes,Buffer.byteLength(source));
  assert.equal((await query('get_function',{symbol})).start,4);
  const info=await query('file_info',{path});
  assert.equal(info.lines,7);
  assert.equal(info.sha256,createHash('sha256').update(source.replaceAll('\r\n','\n')).digest('hex'));
  assert.match((await query('read_source',{path})).error,/Строка длиннее/);
  const range=await query('read_source',{path,start_line:2,end_line:3});
  assert.equal(range.text,'#include "chip.h"\n#define FLASH 42');
  assert.equal(range.nextLine,4);
  assert.equal((await query('search_code',{query:'PRIVATE_BODY_ONLY'})).items[0].line,5);
});
test('sources exceeding parser depth remain searchable through cache refresh and recover their outline on edit',async t=>{
  const f=fixture(t),root=f.folder('deep'),path='src/main.c';
  fs.writeFileSync(join(root,path),'struct a {'.repeat(70)+'int deep_field;'+'};'.repeat(70));
  const {query,invalidate}=await f.open(root);
  const summary=await query('project_summary');
  assert.equal(summary.files,1);
  assert.equal(summary.skipped,0);
  assert.equal(summary.textOnly,1);
  assert.equal((await query('project_summary',{refresh:true})).textOnly,1);
  assert.equal((await query('file_info',{path})).textOnly,true);
  assert.equal((await query('search_code',{query:'deep_field'})).items[0].path,path);
  assert.deepEqual((await query('file_outline',{path})).items,[]);
  fs.writeFileSync(join(root,path),body);
  invalidate([path]);
  assert.equal((await query('project_summary')).textOnly,0);
  assert.equal((await query('get_function',{symbol})).start,3);
});
test('cached, refreshed and partial passes report committed totals without duplicate symbols',async t=>{
  const f=fixture(t),root=f.folder('updates');
  fs.writeFileSync(join(root,'driver.c'),body);
  fs.writeFileSync(join(root,'chip.h'),header);
  fs.writeFileSync(join(root,'binary.c'),'\0');
  const first=await f.open(root);
  const summary=await first.query('project_summary');
  assert.equal(summary.indexStatus.total,3);
  assert.equal(summary.indexStatus.skipped,1);
  await first.close();
  const {status,query,invalidate}=await f.open(root);
  const verify=async (processed,files,functions,structs,macros,revision)=>{
    const result=await query('project_summary');
    const state=status();
    assert.deepEqual(result.indexStatus,state);
    assert.deepEqual(state,{...state,phase:'ready',total:processed,processed,files,functions,structs,macros,revision});
    assert.equal(state.files,result.files);
    assert.equal(state.revision,result.revision);
    for(const kind of ['function','struct','macro'])
      assert.equal(state[kind+'s'],result.kinds.find(row=>row.kind===kind)?.count??0);
  };
  await verify(3,2,2,1,1,summary.revision);
  fs.writeFileSync(join(root,'driver.c'),'int changed(void) {return 1;}');
  invalidate(['driver.c','driver.c']);
  const updating=status();
  assert.equal(updating.phase,'indexing');
  assert.equal(updating.total,1);
  assert.equal(updating.functions,2);
  await verify(1,2,1,1,0,summary.revision+1);
  fs.unlinkSync(join(root,'chip.h'));
  fs.writeFileSync(join(root,'extra.c'),body);
  invalidate(['chip.h','extra.c']);
  await verify(2,2,3,0,1,summary.revision+2);
  invalidate(['extra.c']);
  invalidate(['driver.c']);
  await verify(1,2,3,0,1,summary.revision+2);
  fs.writeFileSync(join(root,'extra.c'),body.replaceAll('\n','\r\n'));
  const refreshed=await query('project_summary',{refresh:true});
  assert.equal(refreshed.indexStatus.skipped,1);
  await verify(3,2,3,0,1,summary.revision+2);
  for(const name of ['extra.c','driver.c','binary.c'])fs.unlinkSync(join(root,name));
  invalidate();
  await verify(0,0,0,0,0,summary.revision+3);
  assert.equal(status().rate,0);
  assert.equal(status().skipped,0);
});
test('cancellation during finalization keeps the committed revision and rolls back changes',async t=>{
  const f=fixture(t),root=f.folder('cancel'),control=new AbortController();
  const path=join(root,'src/main.c');
  fs.writeFileSync(path,body);
  const index=await f.open(root,control.signal);
  const {revision}=await index.query('project_summary');
  fs.writeFileSync(path,header);
  const lstat=fs.promises.lstat;
  t.mock.method(fs.promises,'lstat',async (...args)=>{
    if(index.status().phase==='finalizing')control.abort();
    return lstat(...args);
  });
  index.invalidate(['src/main.c']);
  await assert.rejects(index.query('project_summary'));
  await index.close();
  assert.equal(control.signal.aborted,true);
  assert.equal(index.status().phase,'error');
  assert.equal(index.status().eta,null);
  assert.equal(index.status().revision,revision);
  assert.equal(index.status().functions,2);
  fs.writeFileSync(path,body);
  const restored=await f.open(root);
  assert.equal((await restored.query('project_summary')).revision,revision);
});
test('project tools use the local index and selectively read bodies',async t=>{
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
  assert.equal(blocked.status().phase,'error');
  fs.unlinkSync(db);
  fs.renameSync(db+'.old',db);
  const retry=await blocked.query('project_summary',{refresh:true});
  assert.equal(retry.indexStatus.phase,'ready');
  assert.equal(retry.indexStatus.files,0);
  const check=f.folder('dir'),s=await f.open(check);
  await s.query('project_summary');
  fs.renameSync(check,check+'-old');fs.mkdirSync(check);
  await assert.rejects(s.query('project_summary'));
});
test('index and Git reject untrusted keys, invalid ranges, paths and flags',()=>{
  assert.equal(indexTools.length,16);
  for(const [name,args] of [['read_source',{path:'src/a.c',end_line:301}],['search_code',{query:''}],
    ['get_struct',{symbol:'foo;'}],['project_summary',{refresh:1}],['get_changes',{since:-1}],
    ['file_outline',{path:'./main.c'}],['get_function',{symbol,path:'/tmp/path.c'}],['get_callers',{symbol,more:1}]])
    assert.throws(()=>validateIndex(name,args));
  for(const [name,args] of [['git_push',{force:true}],['git_switch',{branch:'--detach'}],['git_rebase',{onto:'bad@{1}'}],
    ['git_stage',{paths:['.git/hooks/a.c']}],['git_diff',{path:'../secret.c'}],['git_log',{limit:1000}]])
    assert.throws(()=>validateGit(name,args));
});
