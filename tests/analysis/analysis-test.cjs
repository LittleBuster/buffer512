'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {projectIdentity}=require('../../dist/edits/project-change.cjs');
const {createIndex}=require('../../dist/project/project-index.cjs');
const {analysisTools,validateAnalysis}=require('../../dist/analysis/analysis-tools.cjs');

const main='src/flash.c';
const lines=(...rows)=>rows.join('\n')+'\n';
async function fixture(t){
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-analysis-')));
  const root=join(home,'linux');
  function write(path,text){
    const file=join(root,path);
    fs.mkdirSync(join(file,'..'),{recursive:true});
    fs.writeFileSync(file,text);
  }
  write('.config',lines('# kernel fixture','CONFIG_SPI=y','CONFIG_MTD=m','# CONFIG_DANGEROUS is not set',
    'CONFIG_FLASH_SIZE=0x100','CONFIG_CMDLINE="private-build-setting"','CONFIG_PASSWORD=234'));
  write('include/base.h',lines('#ifndef BASE_H','#define BASE_H','#include "spi.h"',
    'struct spi { int id; };','#define REG_SHIFT 3','#endif'));
  write('include/spi.h',lines('#ifndef SPI_H','#define SPI_H','#include "base.h"',
    '#define CHIP_ID(n) ((n) << \\','    REG_SHIFT)','#define LABEL(x) #x',
    '#define JOIN(a,b) a ## b','#define LOOP LOOP','#endif'));
  write(main,lines('#include <spi.h>','#if defined(CONFIG_SPI) && CONFIG_FLASH_SIZE >= 256',
    '#define PIN CHIP_ID(3)','#elif CONFIG_DANGEROUS','#define PIN 0','#else','#define PIN 1','#endif',
    '#ifdef CONFIG_MTD_MODULE','int read_id(struct spi *bus) { return bus->id; }','#endif',
    'int probe(struct spi *device) { return read_id(device); }',
    'int boot(struct spi *dev) { return probe(dev); }',
    'int sample(void) { struct spi chip; chip.id = PIN; return chip.id; }',
    '/* fake.id, fake->id */ const char *test="fake.id";'));
  const rootId=await projectIdentity(root);
  const controller=new AbortController();
  const index=createIndex(root,{rootId,home,signal:controller.signal});
  t.after(async()=>{controller.abort();await index.close();fs.rmSync(home,{force:true,recursive:true})});
  const summary=await index.query('project_summary');
  assert.equal(summary.files,3);
  return {...index,write,home,root,controller};
}
test('sixteen read-only analysis tools enforce strict arguments before accessing files',()=>{
  assert.equal(analysisTools.length,16);
  for(const tool of analysisTools){
    assert.equal(tool.annotations.readOnlyHint,true);
    assert.equal(tool.inputSchema.additionalProperties,false);
    assert.throws(()=>validateAnalysis(tool.name,{path:main,extra:'-command'}));
  }
  for(const [name,args] of [
    ['get_type',{path:main}],['get_type',{path:main,line:0,column:3}],
    ['get_type',{path:main,language:'-plugin',symbol:'x'}],['get_diagnostics',{path:main,flags:[]}],
    ['get_ifdefs',{path:'../other.c'}],['get_ifdefs',{path:'secrets.c'}],['get_config',{path:'other.h'}],
    ['get_config',{path:'../.config'}],['get_config',{path:'.git/.config'}],['get_config',{path:'./.config'}],
    ['get_call_graph',{symbol:'probe',depth:9}],['get_include_tree',{path:'/etc/temp.h'}],
    ['get_struct_usage',{field:'id;'}],['expand_macro',{symbol:'CHIP_ID',arguments:['\n#include']}]])
    assert.throws(()=>validateAnalysis(name,args));
  assert.equal(validateAnalysis('expand_macro',{symbol:'CHIP_ID',arguments:['hidden']}),'Анализ · expand_macro');
});
test('macro discovery, continuations, substitution, quotes, recursion and duplicate names',async t=>{
  const {query}=await fixture(t);
  const first=await query('get_macros',{path:'include/spi.h',limit:1});
  assert.equal(first.nextOffset,1);
  const macro=(await query('get_macros',{symbol:'CHIP_ID'})).items[0];
  assert.deepEqual(macro.parameters,['n']);
  assert.equal(macro.end,macro.line+1);
  assert.match(macro.body,/REG_SHIFT/);
  const apply=(symbol,...args)=>query('expand_macro',{symbol,arguments:args});
  assert.match((await apply('CHIP_ID','5')).text,/\(\(5\) <<\s+3\)/);
  assert.equal((await apply('LABEL','hello')).text,'"hello"');
  assert.equal((await apply('JOIN','spi_','read')).text,'spi_read');
  assert.equal((await apply('LOOP')).text,'LOOP');
  assert.equal((await apply('PIN')).matches.length,3);
  assert.match((await query('expand_macro',{symbol:'PIN',path:main,line:3})).text,/\(\(3\) <<\s+3\)/);
  assert.match((await apply('CHIP_ID')).error,/параметры/);
});
test('kernel option access is narrow, masks secrets, rejects links and evaluates selected branches',async t=>{
  const {query,write,root,home}=await fixture(t);
  const config=await query('get_config');
  assert.equal(config.items.length,6);
  assert.doesNotMatch(JSON.stringify(config),/private-build-setting|234/);
  assert.equal((await query('get_config',{symbol:'CONFIG_DANGEROUS'})).items[0].value,'n');
  assert.equal((await query('get_config',{prefix:'CONFIG_FLA'})).items.length,1);
  const branches=await query('get_ifdefs',{path:main});
  assert.deepEqual(branches.items.map(r=>r.active),[true,false,false,true]);
  assert.deepEqual(branches.items.map(r=>r.end),[3,5,7,10]);
  write('board/.config','CONFIG_DANGEROUS=y\n');
  assert.deepEqual((await query('get_ifdefs',{path:main,config:'board/.config'})).items.map(r=>r.active),[false,true,false,false]);
  await assert.rejects(query('read_source',{path:'.config'}));
  const other=join(home,'another');
  fs.writeFileSync(other,'CONFIG_EXTERNAL=y\n');
  const file=join(root,'.config');
  for(const link of [fs.symlinkSync,fs.linkSync]){
    fs.unlinkSync(file);link(other,file);
    assert.equal((await query('get_config')).available,false);
  }
});
test('include and call graphs resolve headers, report cycles, limit depth and preserve physical lines',async t=>{
  const {query}=await fixture(t);
  const tree=await query('get_include_tree',{path:main});
  assert.deepEqual(tree.items.map(t=>t.resolved),['include/spi.h','include/base.h','include/spi.h']);
  assert.equal(tree.items.at(-1).cycle,true);
  assert.equal((await query('get_include_tree',{path:main,depth:1})).items.length,1);
  const calls=await query('get_call_graph',{symbol:'boot'});
  assert.deepEqual(calls.items.map(e=>e.callee),['probe','read_id']);
  const callers=await query('get_call_graph',{symbol:'read_id',direction:'callers',limit:1});
  assert.equal(callers.items[0].caller,'probe');
  assert.equal(callers.nextOffset,1);
  const next=await query('get_call_graph',{symbol:'read_id',direction:'callers',offset:1});
  assert.equal(next.items[0].caller,'boot');
});
test('member access uses tokens instead of returning comments or quoted examples',async t=>{
  const {query}=await fixture(t);
  const usages=await query('get_struct_usage',{field:'id',symbol:'spi'});
  assert.deepEqual(usages.items.map(r=>r.operator),['->','.','.']);
  assert.deepEqual(usages.items.map(r=>r.owner),['bus','chip','chip']);
  assert.deepEqual((await query('get_struct_usage',{symbol:'spi'})).items,usages.items);
  assert.equal((await query('get_struct_usage',{field:'id',symbol:'other'})).items.length,0);
});
test('real clangd answers types and diagnostics in private VFS, never running project tools',async t=>{
  const {query,write,home,root,invalidate}=await fixture(t);
  const external=join(home,'external.h'),marker=join(home,'ran');
  fs.writeFileSync(external,'#define OUTSIDE_SYMBOL 123\n');
  write('.clangd','CompileFlags:\n  Add: [-DOUTSIDE_SYMBOL=123]\n');
  write('compile_commands.json',JSON.stringify([{directory:root,file:main,arguments:['/usr/bin/touch',marker]}]));
  write('include/mock.h','#define LOCAL_VALUE 23\n');
  write(main,lines('#include <mock.h>','#define OUTSIDE "'+external+'"','#include OUTSIDE',
    '#ifdef CONFIG_SPI','int from_local = LOCAL_VALUE;','#endif','int broken = OUTSIDE_SYMBOL;'));
  invalidate(['include/mock.h',main]);
  const diagnostics=await query('get_diagnostics',{path:main});
  if(!fs.readdirSync('/usr/bin').some(name=>/^clangd(?:-\d+)?$/.test(name))){
    assert.equal(diagnostics.available,false);
    assert.match(diagnostics.error,/clangd/);
    return;
  }
  assert.equal(diagnostics.available,true,JSON.stringify(diagnostics));
  assert.equal(fs.existsSync(marker),false);
  assert.ok(diagnostics.items.some(d=>d.line===7&&d.severity==='error'),JSON.stringify(diagnostics));
  assert.ok(!diagnostics.items.some(d=>d.line===5));
  const type=await query('get_type',{path:main,symbol:'from_local'});
  assert.equal(type.analysis,'clangd',JSON.stringify(type));
  assert.match(type.hover,/\bint\b/);
  assert.equal(type.line,5);
  write('app.cpp','auto limit = 1.5;\n');
  invalidate(['app.cpp']);
  const cpp=await query('get_type',{path:'app.cpp',line:1,column:6});
  assert.equal(cpp.language,'cpp');
  assert.match(cpp.hover,/double/);
});

test('conditional analysis covers large translation units and large kernel configurations',async t=>{
  const {query,write}=await fixture(t);
  write('.config','#'+' '.repeat(1024*1024)+'\nCONFIG_LARGE=y\n');
  write(main,' '.repeat(9*1024*1024)+'\n#ifdef CONFIG_LARGE\nint value;\n#endif\n');
  const result=await query('get_ifdefs',{path:main});
  assert.equal(result.config,true);
  assert.equal(result.items[0].active,true);
  assert.equal(result.items[0].line,2);
  assert.equal(result.partial,false);
});
