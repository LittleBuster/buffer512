'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join,resolve}=require('node:path');
const {tmpdir}=require('node:os');
const {projectIdentity}=require('../../dist/edits/project-change.cjs');
const {createIndex,databaseName}=require('../../dist/project/project-index.cjs');
const {validateAnalysis}=require('../../dist/analysis/analysis-tools.cjs');
const {semanticRename,SemanticRenameError}=require('../../dist/analysis/semantic-rename.cjs');

const main='src/main.c';
const clang=process.platform!=='win32'&&fs.readdirSync('/usr/bin').some(name=>/^clangd(?:-\d+)?$/.test(name));
const profile={arch:'mipsel',standard:'gnu11',include_paths:['sdk/one'],defines:['PORTS=8','SPI']};

async function fixture(t){
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-workflow-')));
  const root=join(home,'project');
  function write(path,text){
    const file=join(root,path);
    fs.mkdirSync(resolve(file,'..'),{recursive:true});
    fs.writeFileSync(file,text);
  }
  write(main,'#include <board.h>\nint boot(void){return start();}\n');
  write('sdk/one/board.h','#include "bus.h"\n#define VALUE 1\nint start(void);\n');
  write('sdk/one/bus.h','#include "board.h"\n');
  write('sdk/two/board.h','#define VALUE 2\n');
  write('sdk/two/port.c','#include "board.h"\n');
  write('src/boot.c','static int spi(void){return 1;}\nint start(void){return spi();}\n');
  write('src/callback.c','struct api {int (*read)(void);};\nint run(void){return 1;}\n'+
    'struct api a={.read=&run};\nint (*handler)(void)=run;\n/* .read = fake; */\nconst char *str="read = fake;";\n'+
    'int handle(int value){return value;}\nint (*callback)(int value)=&handle;\n');
  write('src/dev.cpp','struct Device { virtual int read()=0; };\nstruct Board final : public Device {int read() override {return 1;} };\n');
  write('src/unused.c','#define BITS 1\n#define GONE 2\nstatic int obsolete(void){return 0;}\nint work(void){int dead=1;return BITS;}\n');
  const rootId=await projectIdentity(root);
  const index=createIndex(root,{rootId,home});
  t.after(async()=>{await index.close();fs.rmSync(home,{force:true,recursive:true})});
  await index.query('project_summary');
  return {...index,write,home,root};
}

test('portable profiles only accept local directories, enumerated ABI options and simple macros',async t=>{
  const {query,root,home}=await fixture(t);
  const result=await query('analysis_profile',profile);
  assert.deepEqual(result.profile,profile);
  for(const settings of [
    {include_paths:['/usr']},{include_paths:['..']},{include_paths:['./sdk']},{include_paths:['sdk','sdk']},
    {defines:['X=1\n#error']},{defines:['X=1','X=0']},{defines:['-DFOO']},{standard:'-include'},
    {arch:'native'},{command:'no'},{include_paths:[2]},{defines:['NAME=@file']},
  ]){
    assert.throws(()=>validateAnalysis('analysis_profile',settings));
    assert.throws(()=>validateAnalysis('get_diagnostics',{path:main,profile:settings}));
  }
  fs.symlinkSync(home,join(root,'external'));
  await assert.rejects(query('analysis_profile',{include_paths:['external']}));
  await assert.rejects(query('analysis_profile',{include_paths:['src/main.c']}));
  assert.throws(()=>validateAnalysis('get_struct_layout',{path:main,symbol:'header',profile,arch:'x86'}));
  assert.throws(()=>validateAnalysis('get_diagnostics',{path:main,language:'cpp',profile}));
  assert.throws(()=>validateAnalysis('get_affected_files',{}));
  assert.throws(()=>validateAnalysis('diagnostics_diff',{path:main,baseline:'..'}));
});

test('reverse includes respect SDK selection, cycles and depth; impact includes indirect callers',async t=>{
  const {query}=await fixture(t);
  const args={path:'sdk/one/bus.h',profile};
  const page=await query('get_reverse_includes',{...args,limit:1});
  assert.equal(page.items[0].path,'sdk/one/board.h');
  assert.equal(page.nextOffset,1);
  const second=await query('get_reverse_includes',{...args,offset:page.nextOffset});
  assert.ok(second.items.some(edge=>edge.path===main&&edge.depth===2));
  assert.ok(second.items.some(edge=>edge.cycle));
  assert.ok(!second.items.some(edge=>edge.path==='sdk/two/port.c'));
  assert.equal((await query('get_reverse_includes',{...args,depth:1})).items.length,1);
  assert.deepEqual((await query('get_affected_files',args)).items.map(item=>item.path),['sdk/one/board.h',main]);
  const callers=await query('get_affected_files',{symbol:'spi'});
  assert.deepEqual(callers.items.map(({path,target})=>[path,target]),[['src/boot.c','spi'],[main,'start']]);
  const both=await query('get_affected_files',{...args,symbol:'spi'});
  assert.deepEqual(both.items.map(row=>row.via),['include','call','include']);
  assert.ok((await query('get_affected_files',{path:'src/boot.c'})).items.some(item=>item.path===main&&item.via==='call'));
});

test('angle and quoted headers with identical names follow different search orders',async t=>{
  const {query,write}=await fixture(t);
  write(main,'#include <board.h>\n#include "board.h"\nstruct Board { Num val; };\n');
  write('src/board.h','#ifndef SDK_HEADER\ntypedef char Num;\n#endif\n');
  write('sdk/one/board.h','#define SDK_HEADER 1\ntypedef long Num;\n');
  await query('project_summary',{refresh:true});
  const args={path:main,profile:{arch:'arm64',include_paths:['sdk/one']}};
  const includes=await query('get_include_tree',args);
  assert.deepEqual(includes.items.map(row=>row.resolved),['sdk/one/board.h','src/board.h']);
  const reverse=await query('get_reverse_includes',{...args,path:'sdk/one/board.h',depth:1});
  assert.deepEqual(reverse.items.filter(row=>row.path===main).map(row=>row.line),[1]);
  if(clang){
    const layout=await query('get_struct_layout',{...args,symbol:'Board'});
    assert.equal(layout.size,8,JSON.stringify(layout));
    assert.equal(layout.partial,false);
  }
});

test('impact prefers a direct caller over a longer chain of includes',async t=>{
  const {query,write}=await fixture(t);
  write(main,'#include "bridge.h"\nint run(void){return api();}\n');
  write('src/bridge.h','#include "api.h"\n');
  write('src/api.h','int api(void);\n');
  await query('project_summary',{refresh:true});
  for(const depth of [1,3]){
    const rows=await query('get_affected_files',{path:'src/api.h',depth});
    const caller=rows.items.filter(row=>row.path===main);
    assert.deepEqual(caller.map(row=>[row.depth,row.via,row.line]),[[1,'call',2]]);
  }
});

test('derived class matching ignores examples in comments, macros and literals',async t=>{
  const {query,write}=await fixture(t);
  write('src/fake.cpp',['/* class Ghost : */ Device *dev;',
    'const char *s="struct Fake : "; Device *ptr;','#define DECL class Macro :',
    'Device *other;','struct Real /* : fake */ final : public Device { };',
    'struct Wrapper : Container<Device> {};','struct Child : Device::Other {};'].join('\r\n'));
  await query('project_summary',{refresh:true});
  const rows=await query('find_implementations',{symbol:'Device',path:'src/fake.cpp'});
  assert.deepEqual(rows.items.map(row=>[row.implementation,row.line]),[['Real',5]]);
});

test('implementations include C callbacks and C++ overrides, excluding comments and strings',async t=>{
  const {query}=await fixture(t);
  const hits=(await query('find_implementations',{symbol:'read'})).items;
  assert.ok(hits.some(hit=>hit.kind==='function'&&hit.path==='src/dev.cpp'));
  assert.deepEqual(hits.filter(hit=>hit.kind==='binding').map(row=>row.implementation),['run']);
  const pointer=await query('find_implementations',{symbol:'handler'});
  assert.equal(pointer.items[0].implementation,'run');
  const reverse=await query('find_implementations',{symbol:'handle'});
  assert.ok(reverse.items.some(row=>row.slot==='callback'&&row.implementation==='handle'));
  assert.ok((await query('find_implementations',{symbol:'Device'})).items.some(row=>row.implementation==='Board'));
});

test('old indexes recover same-line references and include kinds without changing revision',async t=>{
  const {DatabaseSync}=require('node:sqlite');
  const {root,home,query,write,close}=await fixture(t);
  write(main,'#include <board.h>\nstatic int hidden(void){return 1;} int wrapper(void){return hidden();}\n');
  write('src/board.h','typedef char Num;\n');
  const before=await query('project_summary',{refresh:true});
  assert.ok(!(await query('find_unused')).items.some(row=>row.name==='hidden'));
  await close();
  const rootId=await projectIdentity(root);
  const db=new DatabaseSync(join(home,'.cache','buffer512','indexes',databaseName(root,rootId)));
  try{db.exec('ALTER TABLE deps DROP COLUMN angled; ALTER TABLE uses DROP COLUMN occurrences')}
  finally{db.close()}
  const restored=createIndex(root,{rootId,home});
  try{
    assert.equal((await restored.query('project_summary')).revision,before.revision);
    assert.ok(!(await restored.query('find_unused')).items.some(row=>row.name==='hidden'));
    const includes=await restored.query('get_include_tree',{path:main,profile});
    assert.equal(includes.items[0].resolved,'sdk/one/board.h');
  }finally{await restored.close()}
});

test('unused project candidates and actual per-file clangd warnings',async t=>{
  const {query}=await fixture(t);
  const candidates=(await query('find_unused')).items;
  assert.ok(candidates.some(row=>row.name==='obsolete'));
  assert.ok(candidates.some(row=>row.name==='GONE'));
  assert.ok(!candidates.some(row=>row.name==='BITS'||row.name==='spi'));
  if(!clang)return;
  const found=await query('find_unused',{path:'src/unused.c'});
  assert.ok(found.items.some(row=>row.code==='-Wunused-variable'&&row.name==='dead'),JSON.stringify(found));
  assert.ok(found.items.some(row=>row.name==='obsolete'));
  assert.ok(found.items.some(row=>row.name==='GONE'));
});

test('profile includes and defines affect both conditional and semantic analysis',async t=>{
  const {write,query}=await fixture(t);
  write(main,'#include <board.h>\n#if SPI && PORTS == 8 && VALUE == 1\nint ok;\n#else\n#error wrong board\n#endif\n');
  assert.equal((await query('get_ifdefs',{path:main,profile})).items[0].active,true);
  assert.equal((await query('get_ifdefs',{path:main})).items[0].active,false);
  if(!clang)return;
  const result=await query('get_diagnostics',{path:main,profile});
  assert.equal(result.arch,'mipsel');
  assert.equal(result.unresolved,0);
  assert.ok(!result.items.some(d=>d.message.includes('wrong board')));
});

test('diagnostic snapshots reserve exact locations before matching identical messages',{skip:!clang},async t=>{
  const {query,write,invalidate}=await fixture(t);
  const snapshot=(text,baseline)=>{
    write(main,text);
    invalidate([main]);
    return query('diagnostics_diff',{path:main,profile,...(baseline?{baseline}:{})});
  };
  const both='int aaa = missing;\nint yzz = missing;\n';
  const pair=await snapshot(both);
  assert.equal(pair.errors,2);
  const fewer=await snapshot('int aaa = missing;\nint yzz = 0;\n',pair.baseline);
  assert.deepEqual(fewer.items.map(row=>[row.change,row.line]),[['resolved',2]]);
  const single=await snapshot('int aaa = 0;\nint yzz = missing;\n');
  const more=await snapshot(both,single.baseline);
  assert.deepEqual(more.items.map(row=>[row.change,row.line]),[['added',1]]);
});

test('diagnostics diff requires the same effective config at the same path',{skip:!clang},async t=>{
  const {query,write}=await fixture(t);
  write(main,'#if CONFIG_X\n#error wrong board\n#endif\n');
  write('.config','CONFIG_X=y\n');
  const args={path:main,profile};
  const {baseline,errors}=await query('diagnostics_diff',args);
  assert.equal(errors,1);
  write('.config','# unrelated comment\nCONFIG_X=y\n');
  assert.equal((await query('diagnostics_diff',{...args,baseline})).unchanged,1);
  write('.config','CONFIG_X=n\n');
  assert.ok((await query('diagnostics_diff',{...args,baseline})).error);
});

test('diagnostics snapshots compare revisions without treating shifted lines as new errors',{skip:!clang},async t=>{
  const {query,write,invalidate}=await fixture(t);
  write(main,'int bad = missing;\nint y = initial;\n');
  const before=await query('diagnostics_diff',{path:main,profile});
  assert.match(before.baseline,/^[a-f0-9]{32}$/);
  assert.equal(before.errors,2);
  write(main,'// moved\nint bad = missing;\nint y = another;\n');
  invalidate([main]);
  const args={path:main,baseline:before.baseline,profile};
  const after=await query('diagnostics_diff',{...args,limit:1});
  assert.equal(after.added,1);
  assert.equal(after.unchanged,1);
  assert.equal(after.resolved,1);
  assert.equal(after.nextOffset,1);
  assert.equal(after.items[0].change,'added');
  assert.match(after.items[0].message,/another/);
  const next=await query('diagnostics_diff',{...args,offset:after.nextOffset});
  assert.equal(next.items[0].change,'resolved');
  assert.match(next.items[0].message,/initial/);
  const other=await fixture(t);
  assert.ok((await other.query('diagnostics_diff',args)).error);
  assert.ok((await query('diagnostics_diff',{...args,profile:{}})).error);
});

test('clangd layouts respect the ABI, bit fields, alignment, padding and pagination',{skip:!clang},async t=>{
  const {query,write}=await fixture(t);
  write(main,'struct Frame { char flag; long addr; unsigned x:1; unsigned y:2; };\n');
  const args={path:main,symbol:'Frame'};
  for(const [arch,size,alignment] of [['arm64',24,8],['mipsel',12,4]]){
    const layout=await query('get_struct_layout',{...args,arch,limit:2});
    assert.equal(layout.size,size,JSON.stringify(layout));
    assert.equal(layout.alignment,alignment);
    assert.equal(layout.items[0].paddingBits,(alignment-1)*8);
    assert.equal(layout.items[1].offsetBits,alignment*8);
    const bits=await query('get_struct_layout',{...args,profile:{arch},offset:layout.nextOffset});
    assert.equal(bits.items[0].sizeBits,1);
    assert.equal(bits.items[1].offsetBits,alignment*16+1);
    assert.equal(bits.items[1].sizeBits,2);
  }
});

test('record layouts expose anonymous aggregates and flag unavailable offsets',{skip:!clang},async t=>{
  const {query,write}=await fixture(t);
  write(main,'struct Frame { char a; union {int i; char v;}; long z; };\n'+
    'struct Named { char a; union {int i; char v;} u; long z; };\n');
  const args={path:main,arch:'arm64',symbol:'Frame'};
  const frame=await query('get_struct_layout',args);
  assert.equal(frame.total,3,JSON.stringify(frame));
  assert.equal(frame.partial,true);
  assert.match(frame.items[1].name,/anonymous union/);
  assert.equal(frame.items[1].sizeBits,32);
  assert.equal(frame.items[1].offsetBits,null);
  assert.equal(frame.items[1].paddingBits,null);
  assert.equal((await query('get_struct_layout',{...args,offset:2})).partial,true);
  const named=await query('get_struct_layout',{...args,symbol:'Named'});
  assert.deepEqual(named.items.map(row=>row.name),['a','u','z']);
});

test('record layouts resolve packed typedefs and forward declarations without guessing pointer aliases',{skip:!clang},async t=>{
  const {query,write}=await fixture(t);
  write(main,'typedef struct __attribute__((packed)) {char tag; long data;} Header;\n'+
    'typedef struct { int a; } *Handle;\nstruct Frame;\nstruct Frame { int value; };\n');
  const args={path:main,arch:'arm64'};
  const header=await query('get_struct_layout',{...args,symbol:'Header'});
  assert.equal(header.size,9);
  assert.equal(header.items[1].offsetBits,8);
  assert.equal(header.alignment,1);
  assert.ok((await query('get_struct_layout',{...args,symbol:'Handle'})).error);
  assert.equal((await query('get_struct_layout',{...args,symbol:'Frame'})).size,4);
});

test('semantic rename uses actual clangd edits for scoped names, UTF-16 and CRLF',{skip:!clang},async()=>{
  const text='int first(int value){return value;}\r\nint second(int value){return value;}\r\n';
  const args={path:'a.c',text,line:1,column:16,new_name:'newValue'};
  const change=await semanticRename(args);
  assert.equal(change.occurrences,2);
  assert.equal(change.content,'int first(int newValue){return newValue;}\r\nint second(int value){return value;}\r\n');
  const prefix='/* 😀 */ int ';
  const unicode=await semanticRename({...args,text:prefix+'item;\n',column:prefix.length+1});
  assert.equal(unicode.content,prefix+'newValue;\n');
  await assert.rejects(semanticRename({...args,column:1}),SemanticRenameError);
  await assert.rejects(semanticRename({...args,new_name:'bad name'}),SemanticRenameError);
  await assert.rejects(semanticRename({...args,signal:AbortSignal.abort()}),{name:'AbortError'});
});

test('semantic rename maps header declarations, definitions and calls back to their original selected files',{skip:!clang},async()=>{
  const files=new Map([['a.c','#include "shared.h"\nint add(int v){return v;}\n'],
    ['b.c','#include "shared.h"\nint test(void){return add(3);}\n']]);
  const result=await semanticRename({path:'shared.h',text:'int add(int);\n',line:1,column:6,new_name:'sum',files});
  assert.deepEqual(result.changes.map(row=>row.path),['a.c','b.c','shared.h']);
  assert.equal(result.changes[0].content,'#include "shared.h"\nint sum(int v){return v;}\n');
  assert.match(result.changes[1].content,/return sum\(3\);/);
});
