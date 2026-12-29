'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {join, dirname} = require('node:path');
const {tmpdir, homedir} = require('node:os');
const {queryProject,prepareSnapshot,validateSnapshot,querySnapshot} = require('../../dist/project/project.cjs');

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

test('TypeScript modules are included in previews and snapshots without compiled duplicates',async t=>{
  const sources={'src/main.cts':'export const x = 1;', 'src/lib.mts':'export const y = 2;',
    'src/ui.ts':'export const z = 3;', 'src/bridge.d.cts':'export type Id = string;'};
  const {root,run}=await fixture(t,{...sources,'dist/main.cjs':'exports.x = 1;','dist/ui.js':'var z = 3;'});
  const expected=Object.keys(sources).sort().join('\n');
  assert.equal(await run('list_files',{}),expected);
  const snapshot=await prepareSnapshot(root);
  assert.deepEqual(Object.fromEntries(snapshot),sources);
  assert.equal(querySnapshot(snapshot,'list_files',{}),expected);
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

test('binary, invalid UTF-8 and invisible override controls cannot be previewed',async t=>{
  const {run}=await fixture(t,{'bin.c':'abc\u0000x','bad.c':Buffer.from([0xff]),
    'tail.c':Buffer.concat([Buffer.alloc(1024*1024,32),Buffer.from([0xf0,0x9f])]),'bidi.js':'\u202eabc'});
  for (const path of ['bin.c','bad.c','tail.c','bidi.js']) await assert.rejects(run('read_file',{path}),/недоступен/);
  assert.match(await run('grep',{query:'abc'}),/^…/);
});

test('direct reads and grep span large files, split UTF-8 and CRLF boundaries without enlarging replies',async t=>{
  const text=' '.repeat(17*1024*1024-1)+'🙂\r\nПривет!\r\n';
  const {run}=await fixture(t,{'big.c':text});
  assert.equal(await run('read_file',{path:'big.c',start_line:2}),'2: Привет!');
  assert.equal(await run('grep',{query:'Привет'}),'big.c:2: Привет!');
  const preview=await run('read_file',{path:'big.c'});
  assert.ok(Buffer.byteLength(preview)<=32768);
  assert.match(preview,/Вывод сокращён/);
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

test('snapshot holds complete frozen source pairs, omitting links, keys, build and non-text files',async t=>{
  const {root,temp}=await fixture(t,{
    'src/main.c':'// Привет!\r\n\treturn 0;\r\n', 'Kconfig':'menu', 'a/z.c':'', 'a.c':'abc',
    'build/generated.c':'skip','node_modules/a.js':'skip','data.json':'skip','settings.js':'skip',
    '.git/a.c':'skip','secret.txt':'skip','client.pem':'skip','embedded.c':'-----BEGIN RSA PRIVATE KEY-----',
    'invalid.c':Buffer.from([0xff]),'raw.h':'\u0000binary','bad.js':'\u202econtrol'
  });
  const external=join(temp,'outside.c');
  await fs.writeFile(external,'external');
  await fs.symlink(external,join(root,'link.c'));
  await fs.symlink(temp,join(root,'loop'));
  await fs.link(external,join(root,'hard.c'));
  const files=await prepareSnapshot(root);
  assert.deepEqual(files,[['Kconfig','menu'],['a.c','abc'],['a/z.c',''],['src/main.c','// Привет!\n\treturn 0;\n']]);
  assert.ok(Object.isFrozen(files) && files.every(Object.isFrozen));
  assert.equal(validateSnapshot(JSON.parse(JSON.stringify(files))),true);
  await fs.writeFile(join(root,'a.c'),'changed');
  assert.equal(querySnapshot(files,'read_file',{path:'a.c'}),'1: abc');
});

test('snapshot queries match project queries without any filesystem access or fallback',async t=>{
  const {root,run}=await fixture(t,{
    'src/a.c':'int init();\nint reinit();\ninit();\n',
    'src/b.h':'int init();\n','src2/c.h':'int init();','README.md':'Hello'
  });
  const cases=[
    ['list_files',{path:'src'}],['list_files',{limit:1}],['read_file',{path:'src/a.c',start_line:2,end_line:3}],
    ['grep',{path:'src',query:'init();'}],['grep',{query:'x'}],['find_symbol',{path:'src/a.c',symbol:'init'}]
  ];
  const files=await prepareSnapshot(root);
  const results=await Promise.all(cases.map(([name,args])=>run(name,args)));
  const attempts=[];
  for (const key of ['lstat','stat','opendir','readdir','readFile','readlink','realpath','open']) {
    t.mock.method(fs,key,()=>{attempts.push(key);throw Error('unexpected disk access');});
  }
  try {
    cases.forEach(([name,args],i)=>assert.equal(querySnapshot(files,name,args),results[i]));
    for (const path of ['missing.c','src','src2/../src/a.c','/etc/passwd','src/a']) {
      assert.throws(()=>querySnapshot(files,'read_file',{path}));
    }
    assert.throws(()=>querySnapshot(files,'exec',{}));
    assert.throws(()=>querySnapshot(files,'grep',{query:'abc',limit:101}));
    assert.equal(attempts.length,0);
  } finally { t.mock.restoreAll(); }
});

test('validateSnapshot rejects malformed, ambiguous or unsafe in-memory source collections',()=>{
  const pair=['file.c','abc'];
  const extra=Object.assign([pair],{meta:'unexpected'});
  const getter=['a.c','abc'];
  let touched=false;
  Object.defineProperty(getter,'1',{get(){ touched=true; return 'abc'; }});
  for (const bad of [null,{},[],[null],['file.c'],[[]],[['file.c']],[[1,'abc']],[[...pair,0]],
    [[pair[0],null]],new Array(1),[getter],extra,[pair,pair],[pair,['file.c/other.js','x']],
    [['file.c/other.js','x'],pair]]) assert.throws(()=>validateSnapshot(bad));
  assert.equal(touched,false);
  for (const path of ['.','','../file.c','src/./file.c','/file.c','C:/file.c','src\\file.c','x//a.h',
    'file.js\n','foo/.env.js','build/out.c','data.bin','logs/a.txt','secret.txt','private_key.h',
    'a/'.repeat(32)+'a.c','x'.repeat(256)+'.c',('x'.repeat(250)+'/').repeat(5)+'a.c']) {
    assert.throws(()=>validateSnapshot([[path,'abc']]));
  }
  for (const text of ['a\0b','\r','\x1b[31m','\u202e','\ud800','-----BEGIN OPENSSH PRIVATE KEY-----']) {
    assert.throws(()=>validateSnapshot([['a.c',text]]));
  }
});

test('snapshot size counts exact serialized bytes, JSON escaping and complete file count',async t=>{
  const budget=192*1024;
  const base='я\n"\\';
  const content=base+'x'.repeat(budget-Buffer.byteLength(JSON.stringify([['a.c',base]])));
  const {root}=await fixture(t,{'a.c':content});
  const full=await prepareSnapshot(root);
  assert.equal(Buffer.byteLength(JSON.stringify(full)),budget);
  assert.equal(full[0][1],content);
  assert.ok(validateSnapshot([['a.c',content+'x']]));
  await fs.writeFile(join(root,'a.c'),content+'x');
  assert.equal((await prepareSnapshot(root))[0][1],content+'x');
  const preview=querySnapshot(full,'read_file',{path:'a.c',start_line:2});
  assert.ok(Buffer.byteLength(preview)<=32768);
  assert.match(preview,/Вывод сокращён/);
  await fs.writeFile(join(root,'a.c'),'x'.repeat(1024*1024+1));
  assert.equal((await prepareSnapshot(root))[0][1].length,1024*1024+1);
  await fs.unlink(join(root,'a.c'));
  for (let i=0;i<128;i++) await fs.writeFile(join(root,i+'.c'),'');
  const many=await prepareSnapshot(root);
  assert.equal(many.length,128);
  assert.ok(validateSnapshot([...many,['extra.c','']]));
  await fs.writeFile(join(root,'extra.c'),'');
  assert.equal((await prepareSnapshot(root)).length,129);
});

test('snapshots reject system roots, empty folders, interrupted reads and partial directory traversal',async t=>{
  for (const root of ['/','/tmp','/usr','/usr/lib','/etc','/proc','/sys','/boot','/home',homedir(),'.']) {
    await assert.rejects(prepareSnapshot(root),/недоступен/);
  }
  const {root}=await fixture(t);
  await assert.rejects(prepareSnapshot(root),/исходников нет/);
  await fs.writeFile(join(root,'a.c'),'keep');
  await fs.writeFile(join(root,'b.c'),'missing');
  const open=fs.open;
  t.mock.method(fs,'open',async function (file,...rest) {
    if (file.endsWith('/b.c')) throw Error('EACCES '+root);
    return open(file,...rest);
  });
  await assert.rejects(prepareSnapshot(root),e=>/подпапку/.test(e.message) && !e.message.includes(root));
  t.mock.restoreAll();
  await fs.mkdir(join(root,...Array(32).fill('sub')),{recursive:true});
  await assert.rejects(prepareSnapshot(root),/подпапку/);
});
