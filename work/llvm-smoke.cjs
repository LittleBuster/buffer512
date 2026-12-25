'use strict';
// Invoked only by the packaged Linux --self-test. Exercise the same entry
// points as MCP so a system tool cannot mask a missing packaged resource.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {execFileSync}=require('node:child_process');
const {dirname,join}=require('node:path');
const {tmpdir}=require('node:os');
const {projectIdentity}=require('./project-change.cjs');
const {createIndex}=require('./project-index.cjs');
const {runEdit}=require('./advanced-edits.cjs');

async function checkTool(file){
  const stat=await fs.lstat(file);
  assert.ok(stat.isFile()&&stat.nlink===1&&stat.uid===process.geteuid());
  assert.equal(stat.mode&0o7777,0o700);
  const version=execFileSync(file,['--version'],{encoding:'utf8',timeout:10000,
    env:{LANG:'C',PATH:'/nonexistent'}});
  assert.match(version,/\b23\.1\.0\b/);
}

async function verify(){
  const dir=dirname(process.execPath);
  const clangd=join(dir,'clangd'),format=join(dir,'clang-format');
  await assert.rejects(fs.lstat(clangd),{code:'ENOENT'});
  await assert.rejects(fs.lstat(format),{code:'ENOENT'});
  const home=await fs.mkdtemp(join(await fs.realpath(tmpdir()),'b512-llvm-'));
  let index;
  try{
    const root=join(home,'project'),path='main.cpp';
    await fs.mkdir(root);
    await fs.writeFile(join(root,'chip.h'),'#define CHIP_VALUE 1.5\n');
    await fs.writeFile(join(root,path),'#include "chip.h"\nauto reading = CHIP_VALUE;\nint broken = UNDECLARED_VALUE;\n');
    await fs.writeFile(join(root,'probe.c'),'int probe(void){return 1;}\n');
    const rootId=await projectIdentity(root);
    index=createIndex(root,{rootId,home});
    const diagnostics=await index.query('get_diagnostics',{path});
    assert.equal(diagnostics.available,true,JSON.stringify(diagnostics));
    assert.equal(diagnostics.unresolved,0);
    assert.ok(diagnostics.items.some(d=>d.line===3&&d.severity==='error'&&d.message.includes('UNDECLARED_VALUE')),
      JSON.stringify(diagnostics.items));
    await checkTool(clangd);
    const type=await index.query('get_type',{path,symbol:'reading'});
    assert.match(type.hover,/\bdouble\b/);
    await assert.rejects(fs.lstat(format),{code:'ENOENT'});
    await runEdit(root,'format_code',{path:'probe.c',style:'LLVM'},{rootId});
    assert.equal(await fs.readFile(join(root,'probe.c'),'utf8'),'int probe(void) { return 1; }\n');
    await checkTool(format);
  }finally{
    try{await index?.close()}finally{await fs.rm(home,{recursive:true,force:true})}
  }
  console.log('Embedded clangd + clang-format 23.1.0 OK');
}
module.exports={verify};
