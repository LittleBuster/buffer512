'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {join, dirname} = require('node:path');
const {tmpdir, homedir} = require('node:os');
const {queryProject} = require('./project.cjs');

async function fixture(t, files={}) {
  const temp=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'b512-query-')));
  t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  const root=join(temp,'project');
  await fs.mkdir(root);
  for (const [path, content] of Object.entries(files)) {
    await fs.mkdir(dirname(join(root,path)),{recursive:true});
    await fs.writeFile(join(root,path),content);
  }
  return {root,temp,run:(name,args)=>queryProject(root,name,args)};
}

test('list_files returns relative source paths only, read_file uses numbered inclusive lines',async t=>{
  const {run}=await fixture(t,{
    'drivers/test.h':'#pragma once\n','drivers/test.c':'int i;\r\n\t// Привет!\r\n\r\nvoid f();\n',
    'README.md':'Hello','Kconfig':'menu','Makefile':'all:','src/a.cpp':'','test.js':''
  });
  assert.equal(await run('list_files',{}),'Kconfig\nMakefile\nREADME.md\ndrivers/test.c\ndrivers/test.h\nsrc/a.cpp\ntest.js');
  assert.equal(await run('list_files',{path:'drivers'}),'drivers/test.c\ndrivers/test.h');
  assert.equal(await run('read_file',{path:'drivers/test.c',start_line:2,end_line:3}),'2: \t// Привет!\n3: ');
  assert.equal(await run('read_file',{path:'drivers/test.c',start_line:4}),'4: void f();');
  assert.match(await run('read_file',{path:'src/a.cpp'}),/Нет строк/);
});

test('literal grep and exact C or JS identifiers with path and line numbers',async t=>{
  const {run}=await fixture(t,{
    'a.c':'int init();\nint reinit();\ninit_mode();\ninit();\n','lib/д.js':'// a.*[b]\nlet $item = 1;\nitem();\n'
  });
  assert.equal(await run('grep',{path:'lib',query:'a.*[b]'}),'lib/д.js:1: // a.*[b]');
  assert.equal(await run('find_symbol',{path:'a.c',symbol:'init'}),'a.c:1: int init();\na.c:4: init();');
  assert.equal(await run('find_symbol',{symbol:'$item'}),'lib/д.js:2: let $item = 1;');
  assert.equal(await run('find_symbol',{symbol:'item'}),'lib/д.js:3: item();');
  assert.equal(await run('grep',{query:'init',path:'lib'}),'Совпадений нет.');
  assert.match(await run('grep',{query:'init',limit:1}),/^a.c:1: int init\(\);\n…/);
});

test('invalid actions, paths, line ranges, limits and argument shapes are rejected',async t=>{
  const {root,run}=await fixture(t,{'a.c':'abc'});
  for (const path of ['','../x.c','/etc/passwd','a/../../x.c','./a.c','a.c/','dir//a.c',
    'a\u0000.c','a\n.c','..\\a.c','a'.repeat(260)+'.c',null,42,{}]) {
    await assert.rejects(run('read_file',{path}),/недоступен/);
  }
  for (const [name,args] of [['__proto__',{}],['exec',{}],['grep',null],['list_files',[]],
    ['grep',{query:''}],['grep',{query:'a'.repeat(257)}],['grep',{query:'a',path:'.',limit:101}],
    ['grep',{query:'abc',extra:true}],['find_symbol',{symbol:'x.y'}],['find_symbol',{symbol:'1invalid'}],
    ['list_files',{limit:201}],['list_files',{limit:0}],['read_file',{}],['read_file',{path:'a.c',start_line:0}],
    ['read_file',{path:'a.c',start_line:3,end_line:2}],['read_file',{path:'a.c',end_line:301}]]) {
    await assert.rejects(run(name,args),/параметры/);
  }
  for (const path of ['/',homedir(),'.',join(root,'a.c')]) {
    await assert.rejects(queryProject(path,'list_files',{}),/недоступен/);
  }
});

test('excluded trees and filenames are unavailable even by direct path',async t=>{
  const excluded=['.git/a.c','src/.hidden.h','.env','credentials.py','app-secret.txt','logs/a.js',
    'build/a.c','node_modules/a.js','secret/a.c','id_rsa','private_key.h','test.log','db.sqlite','prod.json','x.yaml'];
  const {run}=await fixture(t,{'a.h':'#pragma once',...Object.fromEntries(excluded.map(p=>[p,'not-for-preview']))});
  assert.equal(await run('list_files',{}),'a.h');
  assert.equal(await run('grep',{query:'not-for-preview'}),'Совпадений нет.');
  for (const path of excluded) await assert.rejects(run('read_file',{path}),/недоступен/);
});

test('symlinked files and directories, hard links and path leaks are blocked',async t=>{
  const {root,temp,run}=await fixture(t);
  const external=join(temp,'outside.c');
  await fs.writeFile(external,'not-for-preview');
  await fs.symlink(external,join(root,'link.c'));
  await fs.symlink(temp,join(root,'subdir'));
  await fs.link(external,join(root,'hard.c'));
  for (const path of ['link.c','subdir/outside.c','hard.c','missing.c']) {
    await assert.rejects(run('read_file',{path}),e=>e.message.includes('недоступен') && !e.message.includes(temp));
  }
  await assert.rejects(queryProject(join(root,'subdir'),'list_files',{}),/недоступен/);
  assert.doesNotMatch(await run('grep',{query:'not-for-preview'}),/not-for-preview/);
  assert.doesNotMatch(await run('list_files',{}),/link.c|hard.c|subdir/);
});

test('a replaced parent between inspection and open cannot redirect a read',async t=>{
  const {root,temp,run}=await fixture(t,{'src/main.c':'inside'});
  await fs.writeFile(join(temp,'main.c'),'outside');
  const open=fs.open;
  let swapped=false;
  t.mock.method(fs,'open',async function (file,...rest) {
    if (!swapped && file.endsWith('/main.c')) {
      swapped=true;
      await fs.rename(join(root,'src'),join(root,'moved'));
      await fs.symlink(temp,join(root,'src'));
    }
    return open(file,...rest);
  });
  await assert.rejects(run('read_file',{path:'src/main.c'}),/недоступен/);
  assert.ok(swapped);
});

test('binary, invalid UTF-8, invisible override controls and oversized files cannot be previewed',async t=>{
  const {run}=await fixture(t,{'bin.c':'abc\u0000x','bad.c':Buffer.from([0xff]),'big.c':'x'.repeat(1024*1024+1),'bidi.js':'\u202eabc'});
  for (const path of ['bin.c','bad.c','bidi.js']) await assert.rejects(run('read_file',{path}),/недоступен/);
  await assert.rejects(run('read_file',{path:'big.c'}),/1 МиБ/);
  assert.match(await run('grep',{query:'abc'}),/^…/);
});

test('long previews remain within 32 KiB of valid UTF-8, and limits are visible',async t=>{
  const {run}=await fixture(t,{'abc.c':'🙂'.repeat(30000),'lines.c':'line\n'.repeat(305)});
  const preview=await run('read_file',{path:'abc.c'});
  assert.ok(Buffer.byteLength(preview)<=32768);
  assert.doesNotMatch(preview,/\uFFFD/);
  assert.match(preview,/Вывод сокращён/);
  assert.match(await run('read_file',{path:'lines.c'}),/\n100: line\n…/);
  assert.match(await run('list_files',{limit:1}),/^abc.c\n…/);
});
