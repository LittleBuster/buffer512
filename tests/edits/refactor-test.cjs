'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {join,dirname}=require('node:path');
const {tmpdir}=require('node:os');
const {projectIdentity}=require('../../dist/edits/project-change.cjs');
const {runEdit}=require('../../dist/edits/advanced-edits.cjs');
const {validateAdvancedEdit}=require('../../dist/edits/edit-tools.cjs');
const semantic=require('../../dist/analysis/semantic-rename.cjs');
const clang=process.platform!=='win32'&&require('node:fs').readdirSync('/usr/bin').some(name=>/^clangd(?:-\d+)?$/.test(name));

async function setup(t,initial){
  const home=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'b512-refactor-')));
  const root=join(home,'project'),at=path=>join(root,path),read=path=>fs.readFile(at(path),'utf8');
  t.after(()=>fs.rm(home,{recursive:true,force:true}));
  for(const [path,text] of Object.entries(initial)){
    await fs.mkdir(dirname(at(path)),{recursive:true});
    await fs.writeFile(at(path),text);
  }
  const rootId=await projectIdentity(root);
  const call=(name,args)=>runEdit(root,name,args,{rootId});
  return {at,read,call};
}

test('literal replace_all previews filtered matches, preserves CRLF and creates a single rollback point',async t=>{
  const before='A.b a.B\r\naXb a.b\r\n',files={
    'src/a.c':before,'src/b.H':before,'src/inner/c.txt':before,'src/.hidden.c':before,
    'src/secrets.c':before,'src/build/ignored.c':before,'else.c':before,
  };
  const {at,read,call}=await setup(t,files);
  await fs.symlink(at('else.c'),at('src/link.c'));
  const args={old_text:'a.b',new_text:'$&$1\nnew',path:'src',case_sensitive:false,extensions:['.c','h']};
  const preview=await call('replace_all',args);
  assert.equal(preview.dry_run,true);
  assert.equal(preview.replacements,6);
  assert.deepEqual(preview.files.map(file=>[file.path,file.occurrences,file.first_lines]),
    [['src/a.c',3,[1,1,2]],['src/b.H',3,[1,1,2]]]);
  assert.deepEqual(preview.changedPaths,[]);
  assert.equal(await read('src/a.c'),before);
  await assert.rejects(fs.stat(at('.buffer512-checkpoints')),{code:'ENOENT'});
  const apply={...args,dry_run:false,expected_plan:preview.plan};
  await assert.rejects(call('replace_all',{...apply,new_text:'another'}),/изменились/);
  const result=await call('replace_all',apply);
  assert.match(result.checkpoint_id,/^[0-9a-f]{64}$/);
  assert.deepEqual(result.changedPaths,['src/a.c','src/b.H']);
  const after='$&$1\r\nnew $&$1\r\nnew\r\naXb $&$1\r\nnew\r\n';
  for(const path in files)assert.equal(await read(path),result.changedPaths.includes(path)?after:before);
  const undo={checkpoint_id:result.checkpoint_id};
  const plan=await call('rollback',undo);
  await call('rollback',{...undo,dry_run:false,expected_plan:plan.plan});
  for(const path in files)assert.equal(await read(path),before);
});

test('replace_all rejects stale versions, new matches, inaccessible paths and a failed checkpoint before writing',async t=>{
  const {at,read,call}=await setup(t,{'a.c':'OLD old old','b.c':'other'});
  const args={old_text:'old',new_text:''};
  const preview=await call('replace_all',args);
  assert.equal(preview.replacements,2);
  const apply={...args,expected_plan:preview.plan,dry_run:false};
  await fs.writeFile(at('b.c'),'new match old');
  await assert.rejects(call('replace_all',apply),/изменились/);
  await fs.writeFile(at('a.c'),'changed old');
  await assert.rejects(call('replace_all',{...apply,paths:['a.c']}),/изменились/);
  await fs.symlink(at('b.c'),at('link.c'));
  await assert.rejects(call('replace_all',{...args,path:'link.c'}));
  await assert.rejects(call('replace_all',{...args,paths:['a.c','missing.c']}));
  await fs.writeFile(at('.buffer512-checkpoints'),'busy');
  const next=await call('replace_all',{...args,paths:['a.c']});
  await assert.rejects(call('replace_all',{...apply,paths:['a.c'],expected_plan:next.plan}));
  assert.equal(await read('a.c'),'changed old');
  assert.equal(await read('b.c'),'new match old');
});

test('semantic_rename pins every translation input including unchanged headers before applying a precise plan',async t=>{
  const initial={'a.c':'int old; /* old */\r\n','a.h':'extern int old;\n','types.h':'typedef int T;\n'};
  const {at,read,call}=await setup(t,initial);
  const args={path:'a.c',paths:['a.h','types.h'],line:1,column:5,new_name:'next',language:'c'};
  let changes=Object.entries(initial).slice(0,2).map(([path,text])=>({
    path,content:text.replace('old','next'),first_lines:[1],occurrences:1
  }));
  t.mock.method(semantic,'semanticRename',async input=>{
    assert.equal(input.text,initial['a.c']);
    assert.equal(input.files.get('a.h'),initial['a.h']);
    assert.equal(input.language,'c');
    return {changes,old_name:'old'};
  });
  const preview=await call('semantic_rename',args);
  assert.equal(preview.dry_run,true);
  assert.equal(preview.old_name,'old');
  assert.equal(preview.replacements,2);
  assert.deepEqual(preview.files.map(f=>f.path),['a.c','a.h']);
  assert.equal(await read('a.c'),initial['a.c']);
  await fs.writeFile(at('types.h'),'typedef long T;\n');
  await assert.rejects(call('semantic_rename',{...args,dry_run:false,expected_plan:preview.plan}),/изменились/);
  await assert.rejects(call('semantic_rename',{...args,expected_sha256:'0'.repeat(64)}),/изменились/);
  changes.push({path:'foreign.c',content:'x',first_lines:[1],occurrences:1});
  await assert.rejects(call('semantic_rename',args));
  changes.pop();
  const fresh=await call('semantic_rename',args);
  const result=await call('semantic_rename',{...args,dry_run:false,expected_plan:fresh.plan});
  assert.deepEqual(result.changedPaths,['a.c','a.h']);
  assert.equal(await read('a.c'),'int next; /* old */\r\n');
  assert.equal(await read('a.h'),'extern int next;\n');
  assert.equal(await read('types.h'),'typedef long T;\n');
});

test('new batch edits enforce a preview hash for writes and reject malformed paths and positions',()=>{
  const replace={old_text:'abc',new_text:'xyz'},rename={path:'a.c',line:1,column:1,new_name:'next'};
  for(const extra of [{dry_run:false},{path:'../other'},{path:'src',paths:['a.c']},{extensions:['*']},{case_sensitive:'false'}])
    assert.throws(()=>validateAdvancedEdit('replace_all',{...replace,...extra}));
  for(const extra of [{dry_run:false},{paths:['a.c']},{column:0},{line:1.2},{language:'sh'},{paths:['../b.c']},
    {paths:Array.from({length:33},(_,i)=>i+'.c')}])
    assert.throws(()=>validateAdvancedEdit('semantic_rename',{...rename,...extra}));
});

test('semantic rename refuses shadowing and capture, but permits unrelated local names',{skip:!clang},async t=>{
  const {call,at,read}=await setup(t,{'a.c':'int older=10;\nint f(){int changed=5;return older;}\n'});
  const args={path:'a.c',line:1,column:5,new_name:'changed'};
  const rename=extra=>call('semantic_rename',{...args,...extra});
  await assert.rejects(rename(),/Конфликт имён|Неполное переименование/);
  assert.match(await read('a.c'),/return older/);
  await fs.writeFile(at('a.c'),'int older,changed;\n');
  await assert.rejects(rename(),/Конфликт имён|Неполное переименование/);
  await fs.writeFile(at('a.c'),'int changed=10;\nint f(){int older=5;return changed+older;}\n');
  await assert.rejects(rename({line:2,column:13}),/Конфликт имён|Неполное переименование/);
  await fs.writeFile(at('a.c'),'int older=10;\nint f(){int changed=5;return changed;}\n');
  const preview=await rename();
  assert.equal(preview.replacements,1);
  await rename({dry_run:false,expected_plan:preview.plan});
  assert.equal(await read('a.c'),'int changed=10;\nint f(){int changed=5;return changed;}\n');
  await fs.writeFile(at('a.c'),'int older; int k(void){return older+older;}\n');
  assert.equal((await rename({column:40,new_name:'x'})).replacements,3);
});

test('semantic rename waits for diagnostics on all units and reports only a missing basename',{skip:!clang},async t=>{
  const {call,at,read}=await setup(t,{'a.c':'int older=10;\n','sdk/api.h':'extern int older;\n',
    'b.c':'#include "sdk/api.h"\nint g(){return older;}\n'});
  const rename=extra=>call('semantic_rename',{path:'a.c',paths:['b.c'],line:1,column:5,new_name:'changed',...extra});
  await assert.rejects(rename(),e=>e.message.includes('«api.h»')&&!e.message.includes('sdk/'));
  assert.equal((await rename({paths:['b.c','sdk/api.h']})).replacements,3);
  await fs.writeFile(at('b.c'),'int g(){return older;}\n');
  await assert.rejects(rename(),/Неполное переименование/);
  await fs.writeFile(at('b.c'),'#include "/private/token.h"\n');
  await assert.rejects(rename(),e=>/Неполное переименование/.test(e.message)&&!/(private|token)/.test(e.message));
  assert.equal(await read('a.c'),'int older=10;\n');
});

test('semantic rename uses the selected profile, .config and include order and pins them to the plan',{skip:!clang},async t=>{
  const text='#if CONFIG_ACTIVE && PORTS == 8 && defined(__i386__)\r\n'+
    '#include <api.h>\r\nint get(void){return older;}\r\n#else\r\n#include "absent.h"\r\n#endif\r\n';
  const config='CONFIG_ACTIVE=y\nCONFIG_SECRET="hidden"\n';
  const {call,at,read}=await setup(t,{'a.c':text,'api.h':'#error wrong header\n',
    'sdk/api.h':'extern int older;\n','.config':config,'other/.config':config});
  const profile={standard:'gnu11',arch:'x86',defines:['PORTS=8'],include_paths:['sdk']};
  const rename=extra=>call('semantic_rename',{path:'a.c',paths:['sdk/api.h'],line:3,column:22,new_name:'updated',profile,...extra});
  const preview=await rename();
  assert.equal(preview.replacements,2);
  assert.doesNotMatch(JSON.stringify(preview),/hidden|CONFIG_SECRET/);
  const apply={dry_run:false,expected_plan:preview.plan};
  await assert.rejects(rename({...apply,profile:{...profile,standard:'gnu17'}}),/изменились/);
  await assert.rejects(rename({...apply,config:'other/.config'}),/изменились/);
  await fs.writeFile(at('.config'),config+'# edited\n');
  await assert.rejects(rename(apply),/изменились/);
  await fs.writeFile(at('.config'),'# CONFIG_ACTIVE is not set\n');
  await assert.rejects(rename(),/«absent.h»/);
  await fs.writeFile(at('a.c'),text.replace('<api.h>','"api.h"'));
  await assert.rejects(rename({config:'other/.config'}),/«api.h»/);
  await fs.writeFile(at('a.c'),text);
  assert.equal(await read('sdk/api.h'),'extern int older;\n');
  const next=await rename({config:'other/.config'});
  await rename({config:'other/.config',dry_run:false,expected_plan:next.plan});
  assert.equal(await read('a.c'),text.replace('older','updated'));
  assert.equal(await read('sdk/api.h'),'extern int updated;\n');
});

test('semantic rename rejects invalid profile data and inaccessible configuration before invoking clangd',async t=>{
  const {call,at}=await setup(t,{'a.c':'int x;\n','sdk/.config':'CONFIG_FOO=y\n'});
  const args={path:'a.c',line:1,column:5,new_name:'next'};
  for(const extra of [{config:'../.config'},{profile:{defines:['A=1','A=2']}},{profile:{include_paths:['../sdk']}},
    {profile:{defines:['A=bad value']}},{profile:{standard:'c++17'},language:'c'},{profile:{flags:['-g']}}])
    assert.throws(()=>validateAdvancedEdit('semantic_rename',{...args,...extra}));
  const stub=t.mock.method(semantic,'semanticRename',async()=>assert.fail('unexpected clangd invocation'));
  await assert.rejects(call('semantic_rename',{...args,config:'missing/.config'}),/\.config/);
  await assert.rejects(call('semantic_rename',{...args,profile:{include_paths:['missing']}}));
  await fs.symlink(at('sdk/.config'),at('.config'));
  await assert.rejects(call('semantic_rename',args),/\.config/);
  assert.equal(stub.mock.callCount(),0);
});

test('semantic rename rechecks .config if it changes during analysis',async t=>{
  const {at,read,call}=await setup(t,{'a.c':'int x;\n','.config':'CONFIG_X=y\n'});
  const args={path:'a.c',line:1,column:5,new_name:'next'};
  let modify=false;
  t.mock.method(semantic,'semanticRename',async input=>{
    assert.equal(input.config.get('CONFIG_X'),'1');
    if(modify)await fs.writeFile(at('.config'),'CONFIG_X=n\n');
    return {changes:[{path:'a.c',content:'int next;\n',first_lines:[1],occurrences:1}],old_name:'x'};
  });
  const {plan}=await call('semantic_rename',args);
  modify=true;
  await assert.rejects(call('semantic_rename',{...args,dry_run:false,expected_plan:plan}),/изменились/);
  assert.equal(await read('a.c'),'int x;\n');
});
