'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {join,dirname}=require('node:path');
const {tmpdir}=require('node:os');
const {createHash}=require('node:crypto');
const {projectIdentity,prepareChange,readEditState,applyEditBatch}=require('../../dist/edits/project-change.cjs');
const {identifierTokens}=require('../../dist/analysis/c-outline.cjs');
const {runEdit,EditError}=require('../../dist/edits/advanced-edits.cjs');
const {editTools,isAdvancedEdit,validateAdvancedEdit}=require('../../dist/edits/edit-tools.cjs');

const digest=s=>createHash('sha256').update(s).digest('hex');
const absent=p=>assert.rejects(fs.lstat(p),{code:'ENOENT'});
async function setup(t,initial={}){
  const home=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'b512-edit-')));
  t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const root=join(home,'project');
  await fs.mkdir(root);
  const at=file=>join(root,file),read=file=>fs.readFile(at(file),'utf8');
  for(const [path,data] of Object.entries(initial)){
    await fs.mkdir(dirname(at(path)),{recursive:true});
    await fs.writeFile(at(path),data);
  }
  const rootId=await projectIdentity(root);
  async function call(name,args,extra={}){
    const value=await runEdit(root,name,args,{rootId,...extra});
    const result=JSON.stringify(value);
    assert.ok(!result.includes(root));
    assert.ok(Buffer.byteLength(result)<30000);
    return value;
  }
  return {home,root,rootId,at,read,call};
}
const edit=(path,old_text='before',new_text='after')=>({path,old_text,new_text});
const patch=(path,old='old',next='new')=>'--- a/'+path+'\n+++ b/'+path+'\n@@ -1 +1 @@\n-'+old+'\n+'+next+'\n';
const rename={old_name:'probe',new_name:'scan'};
test('all edit contracts are explicit and reject invalid metadata, paths and source strings',()=>{
  assert.deepEqual(editTools.map(t=>t.name),['apply_patch','multi_edit','rename_symbol','format_code','restore_file','checkpoint','rollback',
    'replace_all','semantic_rename']);
  const good={
    apply_patch:{patch:patch('main.c')},multi_edit:{edits:[edit('main.c')]},rename_symbol:rename,
    format_code:{path:'x.c',style:'LLVM'},restore_file:{path:'a.h',list:true},
    checkpoint:{paths:['a.h']},rollback:{checkpoint_id:'0'.repeat(64)},
    replace_all:{old_text:'before',new_text:'after'},semantic_rename:{path:'x.c',line:1,column:5,new_name:'scan'}
  };
  for(const [name,args] of Object.entries(good)){
    assert.equal(isAdvancedEdit(name),true);
    assert.doesNotMatch(validateAdvancedEdit(name,args),/before|after|probe|scan|^---|\n/);
    for(const bad of [{},{...args,another:true},null,[],Object.create(args)])
      assert.throws(()=>validateAdvancedEdit(name,bad));
  }
  for(const [name,args] of [
    ['multi_edit',{edits:[{...edit('main.c'),another:false}]}],
    ['multi_edit',{edits:[edit('main.c','before','before')]}],
    ['multi_edit',{edits:[edit('main.c','before','\u0000')]}],
    ['multi_edit',{edits:[edit('.secret.c')]}],
    ['multi_edit',{edits:[]}],
    ['rename_symbol',{...rename,new_name:'not valid'}],
    ['rename_symbol',{...rename,paths:['../escape.c']}],
    ['rename_symbol',{...rename,old_name:'scan'}],
    ['format_code',{path:'x.c',style:'file:/tmp/payload'}],
    ['checkpoint',{paths:['a.c','a.c']}],
    ['checkpoint',{list:true,paths:['a.c']}],
    ['restore_file',{path:'a.h',version:'../../other'}],
    ['restore_file',{path:'a.h',list:true,version:'v1'}],
    ['apply_patch',{patch:''}],
    ['apply_patch',{patch:patch('main.c'),dry_run:'false'}],
    ['apply_patch',{patch:patch('main.c'),expected_plan:'bad'}],
    ['rollback',{checkpoint_id:'../checkpoint'}],
    ['rollback',{...good.rollback,dry_run:false}],
    ['semantic_rename',{...good.semantic_rename,config:'../.config'}],
    ['semantic_rename',{...good.semantic_rename,profile:{include_paths:['../sdk']}}],
    ['semantic_rename',{...good.semantic_rename,profile:{defines:['HW=1','HW=2']}}],
    ['semantic_rename',{...good.semantic_rename,language:'c',profile:{standard:'c++17'}}],
    ['run_shell',{}]
  ])assert.throws(()=>validateAdvancedEdit(name,args));
});

test('a tiny patch edits and restores a 109 KiB source without transmitting its contents',async t=>{
  const path='osapi_crash.c',prefix='/* padding */\r\n'.repeat(7000);
  const line='int x=0;\r\n',tail=' '.repeat(109*1024-prefix.length-line.length-1)+'x';
  const before=prefix+line+tail;
  assert.equal(Buffer.byteLength(before),109*1024);
  const {call,read}=await setup(t,{[path]:before});
  const diff=patch(path,'int x=0;','int x=1;').replace('@@ -1 +1 @@','@@ -7001 +7001 @@');
  assert.ok(Buffer.byteLength(diff)<100);
  const preview=await call('apply_patch',{patch:diff,dry_run:true});
  const result=await call('apply_patch',{patch:diff,expected_plan:preview.plan});
  assert.deepEqual(result.changedPaths,[path]);
  assert.equal(await read(path),prefix+'int x=1;\r\n'+tail);
  await call('restore_file',{path,version:result.versions[path]});
  assert.equal(await read(path),before);
});

test('large patch fragments, long replacements and more than 64 changes are accepted',async t=>{
  const paths=Array.from({length:65},(_,i)=>'file'+i+'.c');
  const {call,read}=await setup(t,Object.fromEntries(paths.map(path=>[path,'old\n'])));
  const block='x'.repeat(70*1024);
  const changes=paths.map((path,i)=>patch(path,'old',i?'new':block)).join('');
  assert.equal((await call('apply_patch',{patch:changes})).count,paths.length);
  assert.equal(await read(paths[0]),block+'\n');
  const edits=paths.map((path,i)=>edit(path,i?'new':block,'final'));
  assert.equal((await call('multi_edit',{edits})).count,paths.length);
  for(const path of paths)assert.equal(await read(path),'final\n');
});

test('multi_edit chains literal fragments per file, preserves CRLF and validates only the original hashes',async t=>{
  const before='before\r\nlast\r\n',expected_sha256=digest('before\nlast\n');
  const {call,at,read}=await setup(t,{'a/main.c':before,'b.h':'before'});
  const args={edits:[
    {...edit('a/main.c','before\n','x\n'),expected_sha256},
    {...edit('a/main.c','x\nlast','$&\nnew'),expected_sha256},edit('b.h')]};
  const preview=await call('multi_edit',{...args,dry_run:true});
  assert.equal(preview.count,2);
  assert.deepEqual(preview.changedPaths,[]);
  assert.equal(await read('a/main.c'),before);
  await absent(at('.buffer512-trash'));
  const r=await call('multi_edit',{...args,expected_plan:preview.plan});
  assert.deepEqual(r.changedPaths,['a/main.c','b.h']);
  assert.equal(await read('a/main.c'),'$&\r\nnew\r\n');
  assert.equal(await read('b.h'),'after');
  const backup='.buffer512-trash/'+r.versions['a/main.c']+'/a/main.c';
  assert.equal(await read(backup),before);
  assert.equal((await fs.stat(at(backup))).mode&0o777,0o600);
  assert.doesNotMatch(JSON.stringify(r),/\$&|before|last/);
  await assert.rejects(call('multi_edit',args),/изменились/);
});
test('failed plans and a stale dry run never apply a prefix or produce a backup',async t=>{
  const {call,at,read}=await setup(t,{'a.c':'before','b.c':'aaa'});
  for(const b of [edit('b.c','aa','x'),edit('b.c','missing','z'),edit('absent.c')])
    await assert.rejects(call('multi_edit',{edits:[edit('a.c'),b]}));
  const edits=[edit('a.c')],preview=await call('multi_edit',{edits,dry_run:true});
  await fs.writeFile(at('a.c'),'changed before');
  await assert.rejects(call('multi_edit',{edits,expected_plan:preview.plan}),/изменились/);
  await absent(at('.buffer512-trash'));
  assert.equal(await read('a.c'),'changed before');
});

test('strict multi-file patch supports git headers, separated hunks, CRLF, missing final newline, adds and removes',async t=>{
  const {call,at,read}=await setup(t,{'src/main.c':'one\r\ntwo\r\nthree\r\nfour','old.c':'old\n'});
  const data=[
    'diff --git a/src/main.c b/src/main.c','index abc1234..deab456 100644',
    '--- a/src/main.c','+++ b/src/main.c','@@ -1,2 +1,3 @@ function',' one','-two','+second','+extra',
    '@@ -4 +5 @@','-four','\\ No newline at end of file','+last','\\ No newline at end of file',
    'diff --git a/src/added file.h b/src/added file.h','new file mode 100644',
    '--- /dev/null','+++ b/src/added file.h','@@ -0,0 +1 @@','+int variable;',
    '--- a/old.c','+++ /dev/null','@@ -1 +0,0 @@','-old',''
  ].join('\n');
  const r=await call('apply_patch',{patch:data});
  assert.equal(r.count,3);
  assert.equal(await read('src/main.c'),'one\r\nsecond\r\nextra\r\nthree\r\nlast');
  assert.equal(await read('src/added file.h'),'int variable;\n');
  await absent(at('old.c'));
  assert.ok(r.versions['old.c']);
  assert.equal((await call('restore_file',{path:'old.c'})).count,1);
  assert.equal(await read('old.c'),'old\n');
});

test('patch refuses fuzzy or malformed hunks, hidden paths, unsafe preambles and overwrites before committing',async t=>{
  const {call,at,read}=await setup(t,{'a.c':'old\n','b.c':'old\n','b.h':'protected\n'});
  const second=patch('b.c');
  for(const invalid of [
    patch('b.c','wrong'),patch('.git/file.c'),patch('../outside.c'),patch('b.c','old','old'),
    'unexpected\n'+second,second.replace('b/b.c','b/c.c'),second.replace('@@ -1','@@ -2'),
    second.replace('+1 @@','+1,2 @@'),second.replace('+1 @@','+2 @@'),
    'diff --git a/other.c b/other.c\n'+second,'--- /dev/null\n+++ b/b.h\n@@ -0,0 +1 @@\n+oops\n',
    '--- a/b.c\n+++ /dev/null\n@@ -1 +1 @@\n-old\n+new\n',
    second+second,second.replace('-old\n','-old\n\\ No newline at end of file\n'),
    '--- b.c\n+++ b.c\n@@ -1,0 +2 @@\n+bad\n\\ No newline at end of file\n+trailing\n'
  ]){
    await assert.rejects(call('apply_patch',{patch:patch('a.c')+invalid}),EditError);
    assert.equal(await read('a.c'),'old\n');
    assert.equal(await read('b.c'),'old\n');
  }
  await absent(at('.buffer512-trash'));
});

test('identifier offsets preserve CRLF, escaped strings, raw strings, Unicode and macro directives',()=>{
  const text='// probe\r\n#define MACRO(x) probe(x) \\\r\n  + probe(x)\r\n#include <probe/file.h>\r\n'+
    'int probe(void) { return probe2 + $probe + юprobe + probeЯ; }\r\n'+
    'auto r = R"ABC(probe())ABC"; char c = \'p\'; /* probe */ "a\\\"probe";\r\n';
  const tokens=identifierTokens(text);
  assert.ok(tokens.every(t=>text.slice(t.position,t.position+t.value.length)===t.value));
  assert.deepEqual(tokens.filter(t=>t.value==='probe').map(t=>t.line),[2,3,5]);
  assert.ok(!tokens.some(t=>t.value==='include'||t.value==='define'||t.value==='int'));
});
test('project-wide rename previews by default and changes only C/C++ identifiers in approved sources',async t=>{
  const before='// probe\r\nint probe(void){return probe_aux();}\r\nconst char* s="probe";\r\n';
  const {at,home,call,read}=await setup(t,{'src/device.c':before,'api.h':'void probe();\n#define START probe\n',
    'notes.md':'probe','build/ignore.c':'probe','.git/ignore.c':'probe','secret/key.c':'probe'});
  await fs.writeFile(join(home,'outside.c'),'probe');
  await fs.symlink(join(home,'outside.c'),at('link.c'));
  await fs.link(join(home,'outside.c'),at('hard.c'));
  const preview=await call('rename_symbol',rename);
  assert.equal(preview.count,2);
  assert.equal(preview.replacements,3);
  assert.deepEqual(preview.files.map(f=>f.path),['api.h','src/device.c']);
  assert.equal(await read('src/device.c'),before);
  const r=await call('rename_symbol',{...rename,dry_run:false,expected_plan:preview.plan});
  assert.deepEqual(r.changedPaths,['api.h','src/device.c']);
  assert.equal(await read('src/device.c'),before.replace('int probe','int scan'));
  assert.equal(await read('api.h'),'void scan();\n#define START scan\n');
  for(const path of ['notes.md','link.c','hard.c','build/ignore.c','.git/ignore.c','secret/key.c'])
    assert.equal(await read(path),'probe');
  await assert.rejects(call('rename_symbol',{...rename,paths:['link.c']}),EditError);
  await assert.rejects(call('rename_symbol',{...rename,new_name:'while'}),EditError);
  await call('rename_symbol',{old_name:'scan',new_name:'foo',dry_run:false,paths:['api.h']});
  assert.equal(await read('api.h'),'void foo();\n#define START foo\n');
  assert.equal(await read('src/device.c'),before.replace('int probe','int scan'));
});

test('project-wide rename includes source files larger than 1 MiB',async t=>{
  const prefix='/*'+'x'.repeat(1024*1024)+'*/\n';
  const {call,read}=await setup(t,{'large.c':prefix+'int probe;\n'});
  const result=await call('rename_symbol',{...rename,dry_run:false});
  assert.equal(result.replacements,1);
  assert.equal(await read('large.c'),prefix+'int scan;\n');
});

test('format_code supports large output without reading project format files',async t=>{
  const prefix='// Example of a comment in the original file.\r\n'.repeat(2400);
  const {call,read}=await setup(t,{'main.c':prefix+'int main(){return 0;}\r\n','.clang-format':'NotAnOption: 1'});
  const args={path:'main.c',style:'LLVM'};
  await assert.rejects(call('format_code',{...args,expected_sha256:'0'.repeat(64)}),/изменились/);
  try{
    await call('format_code',args);
  }catch(e){
    if(!(e instanceof EditError&&e.message.includes('нужен системный пакет')))throw e;
    t.diagnostic('clang-format is not installed and returned the expected availability error');
    return;
  }
  assert.equal(await read('main.c'),prefix+'int main() { return 0; }\r\n');
  assert.equal((await call('format_code',args)).count,0);
});

test('restore_file lists versions and restores an exact backup produced by a legacy edit',async t=>{
  const {call,root,rootId,read}=await setup(t,{'src/file.c':'before'});
  const plan=await prepareChange(root,'edit_file',edit('src/file.c'),{rootId,recoverable:true});
  await plan.apply();
  const {versions}=await call('restore_file',{path:'src/file.c',list:true});
  assert.equal(versions.length,1);
  assert.equal(await read('src/file.c'),'after');
  await call('multi_edit',{edits:[edit('src/file.c','after','latest')]});
  await call('restore_file',{path:'src/file.c',version:versions[0],expected_sha256:digest('latest')});
  assert.equal(await read('src/file.c'),'before');
  await call('restore_file',{path:'src/file.c'});
  assert.equal(await read('src/file.c'),'latest');
});
test('a long version history only shortens the list, retaining explicit access to older copies',async t=>{
  const path='many.c';
  const {at,read,call}=await setup(t,{[path]:'before'});
  const {versions}=await call('multi_edit',{edits:[edit(path)]});
  const first=versions[path];
  const trash=at('.buffer512-trash');
  await fs.utimes(join(trash,first,path),1,1);
  for(let i=0;i<450;i++){
    const dir=join(trash,first.slice(0,-12)+String(i).padStart(12,'0'));
    await fs.mkdir(dir,{mode:0o700});
    await fs.writeFile(join(dir,path),'later',{mode:0o600});
  }
  const list=await call('restore_file',{path,list:true});
  assert.equal(list.truncated,true);
  assert.ok(list.versions.length>256);
  assert.ok(!list.versions.includes(first));
  await call('restore_file',{path,version:first});
  assert.equal(await read(path),'before');
});

test('checkpoint captures absent paths and executable bits, rollback previews and guards against intervening edits',async t=>{
  const {at,read,call}=await setup(t,{'a.c':'initial\r\n','b.h':'int y;\n'});
  await fs.chmod(at('a.c'),0o751);
  const {checkpoint_id}=await call('checkpoint',{paths:['a.c','b.h','new.c']});
  const name=at('.buffer512-checkpoints/'+checkpoint_id+'.txt');
  assert.equal((await fs.stat(name)).mode&0o777,0o600);
  await fs.unlink(at('a.c'));
  await fs.writeFile(at('new.c'),'new');
  await fs.writeFile(at('b.h'),'changed');
  const review=await call('rollback',{checkpoint_id});
  assert.deepEqual(review.files.map(f=>f.action),['create','edit','delete']);
  assert.equal(await read('b.h'),'changed');
  await fs.writeFile(at('b.h'),'concurrent');
  await assert.rejects(call('rollback',{checkpoint_id,dry_run:false}));
  assert.equal(await read('b.h'),'concurrent');
  assert.equal(await read('new.c'),'new');
  await absent(at('a.c'));
  await assert.rejects(call('rollback',{checkpoint_id,dry_run:false,expected_plan:review.plan}),/изменились/);
  const next=await call('rollback',{checkpoint_id});
  const done=await call('rollback',{checkpoint_id,dry_run:false,expected_plan:next.plan});
  assert.equal(done.count,3);
  assert.equal(await read('a.c'),'initial\r\n');
  assert.equal((await fs.stat(at('a.c'))).mode&0o777,0o751);
  assert.equal(await read('b.h'),'int y;\n');
  await absent(at('new.c'));
  assert.equal((await call('rollback',{checkpoint_id})).count,0);
  await fs.writeFile(name,'{}');
  await assert.rejects(call('rollback',{checkpoint_id}),/повреждена/);
});

test('a checkpoint over 6 MiB and 64 paths can be listed, reviewed and rolled back exactly',async t=>{
  const path='large.c',before='/*'+'x'.repeat(6*1024*1024)+'*/\r\nint x;\r\n';
  const {call,at,read}=await setup(t,{[path]:before});
  const paths=[path,...Array.from({length:64},(_,i)=>'future'+i+'.c')];
  const {checkpoint_id}=await call('checkpoint',{paths});
  const list=await call('checkpoint',{list:true});
  assert.equal(list.checkpoints[0].files,paths.length);
  assert.equal(list.checkpoints[0].checkpoint_id,checkpoint_id);
  await fs.writeFile(at(path),'temporary');
  const preview=await call('rollback',{checkpoint_id});
  assert.equal(preview.count,1);
  const result=await call('rollback',{checkpoint_id,dry_run:false,expected_plan:preview.plan});
  assert.deepEqual(result.changedPaths,[path]);
  assert.equal(digest(await read(path)),digest(before));
});

test('more than 32 checkpoints can be created and listed',async t=>{
  const {call}=await setup(t,{'a.c':'before'});
  for(let i=0;i<33;i++)await call('checkpoint',{paths:['a.c']});
  assert.equal((await call('checkpoint',{list:true})).checkpoints.length,33);
});

test('checkpoint list discloses only ID, timestamp and file count of valid local checkpoints',async t=>{
  const a=await setup(t,{'sensitive-name.c':'do-not-show'}),b=await setup(t,{'main.c':'other'});
  assert.deepEqual((await b.call('checkpoint',{list:true})).checkpoints,[]);
  const local=await b.call('checkpoint',{paths:['main.c']});
  const other=await a.call('checkpoint',{paths:['sensitive-name.c']});
  const name='.buffer512-checkpoints/'+other.checkpoint_id+'.txt';
  await fs.copyFile(a.at(name),b.at(name));
  await fs.chmod(b.at(name),0o600);
  await fs.symlink(a.at(name),b.at('.buffer512-checkpoints/'+'a'.repeat(64)+'.txt'));
  const answer=await b.call('checkpoint',{list:true});
  assert.equal(answer.checkpoints.length,1);
  assert.deepEqual(Object.keys(answer.checkpoints[0]).sort(),['checkpoint_id','created','files']);
  assert.equal(answer.checkpoints[0].checkpoint_id,local.checkpoint_id);
  assert.equal(answer.checkpoints[0].files,1);
  assert.doesNotMatch(JSON.stringify(answer),/sensitive-name|do-not-show|main\.c|other/);
  await fs.writeFile(a.at(name),'{}');
  assert.deepEqual((await a.call('checkpoint',{list:true})).checkpoints,[]);
});
test('private copies and checkpoints reject symlink replacement, unprotected folders and cross-project reuse',async t=>{
  const a=await setup(t,{'a.c':'before'}),b=await setup(t,{'a.c':'unrelated'});
  const {versions}=await a.call('multi_edit',{edits:[edit('a.c')]});
  const file=a.at('.buffer512-trash/'+versions['a.c']+'/a.c');
  await fs.unlink(file);
  await fs.symlink(b.at('a.c'),file);
  await assert.rejects(a.call('restore_file',{path:'a.c'}),EditError);
  assert.equal(await a.read('a.c'),'after');
  const {checkpoint_id}=await a.call('checkpoint',{paths:['a.c']});
  const path='.buffer512-checkpoints/'+checkpoint_id+'.txt';
  await fs.mkdir(b.at('.buffer512-checkpoints'),{mode:0o700});
  await fs.copyFile(a.at(path),b.at(path));
  await assert.rejects(b.call('rollback',{checkpoint_id}),EditError);
  await fs.chmod(a.at('.buffer512-checkpoints'),0o755);
  await assert.rejects(a.call('checkpoint',{paths:['a.c']}),EditError);
  assert.equal(await b.read('a.c'),'unrelated');
});

test('batch compensates creation, deletion and replacement when the final write fails',async t=>{
  const {root,rootId,at,read}=await setup(t,{'a.c':'a','b.c':'b','last.c':'z'});
  const changes=[];
  for(const [path,content] of [['new.c','new'],['a.c',null],['b.c','updated'],['last.c','last']])
    changes.push({state:await readEditState(root,path,rootId),content});
  const original=fs.rename;
  t.mock.method(fs,'rename',async(a,b)=>{
    if(b.endsWith('/last.c'))throw Error('simulated disk failure');
    return original(a,b);
  });
  await assert.rejects(applyEditBatch(root,changes,{rootId}),/не применены/);
  assert.equal(await read('a.c'),'a');
  assert.equal(await read('b.c'),'b');
  assert.equal(await read('last.c'),'z');
  await absent(at('new.c'));
});
test('compensation cannot overwrite an unrelated concurrent edit',async t=>{
  const {call,read,at}=await setup(t,{'a.c':'before','b.c':'before'});
  const original=fs.rename;
  t.mock.method(fs,'rename',async(a,b)=>{
    if(b.endsWith('/b.c')){
      await fs.writeFile(at('a.c'),'other editor');
      throw Error('simulated failure');
    }
    return original(a,b);
  });
  await assert.rejects(call('multi_edit',{edits:[edit('a.c'),edit('b.c')]}),/Откат неполный/);
  assert.equal(await read('a.c'),'other editor');
  assert.equal(await read('b.c'),'before');
});

test('refuse missing root identity and hard links; cancel after first write reverses it',async t=>{
  const {call,at,read,home}=await setup(t,{'a.c':'before','b.c':'before'});
  const args={edits:[edit('a.c'),edit('b.c')]};
  await assert.rejects(call('multi_edit',args,{rootId:'wrong'}),EditError);
  await fs.link(at('b.c'),join(home,'link'));
  await assert.rejects(call('multi_edit',args),EditError);
  await fs.unlink(join(home,'link'));
  const controller=new AbortController(),original=fs.rename;
  t.mock.method(fs,'rename',async(a,b)=>{
    await original(a,b);
    controller.abort();
  });
  await assert.rejects(call('multi_edit',args,{signal:controller.signal}),/отменена/);
  assert.equal(await read('a.c'),'before');
  assert.equal(await read('b.c'),'before');
});
