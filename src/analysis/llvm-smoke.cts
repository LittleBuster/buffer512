// Exercise the same entry points as MCP inside the released AppImage. A
// machine with system LLVM installed must not mask a missing packaged resource.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {projectIdentity} from '../edits/project-change.cjs';
import {createIndex,type ProjectIndex} from '../project/project-index.cjs';
import {runEdit} from '../edits/advanced-edits.cjs';
import {bundledTool,packaged,type BundledTool} from './bundled-llvm.cjs';

async function checkTool(name:BundledTool){
  const file=await bundledTool(name);
  assert.equal(file,join(process.resourcesPath,'llvm',name));
  const version=execFileSync(file,['--version'],{encoding:'utf8',timeout:10000,
    env:{LANG:'C',PATH:'/nonexistent'}});
  assert.match(version,/\b23\.1\.0\b/);
}

async function verify(){
  assert.ok(packaged,'LLVM smoke test requires Electron on Linux');
  await checkTool('clangd');
  await checkTool('clang-format');
  const home=await fs.mkdtemp(join(await fs.realpath(tmpdir()),'b512-llvm-'));
  let index:ProjectIndex|undefined;
  try{
    const root=join(home,'project'),path='main.cpp';
    await fs.mkdir(root);
    await fs.writeFile(join(root,'chip.h'),'#define CHIP_VALUE 1.5\n');
    await fs.writeFile(join(root,path),'#include "chip.h"\nauto reading = CHIP_VALUE;\nint broken = UNDECLARED_VALUE;\n');
    await fs.writeFile(join(root,'probe.c'),'int probe(void){return 1;}\n');
    const rootId=await projectIdentity(root);
    index=createIndex(root,{rootId,home});
    const diagnostics:Record<string,unknown>=await index.query('get_diagnostics',{path});
    assert.equal(diagnostics.available,true,JSON.stringify(diagnostics));
    assert.ok(Array.isArray(diagnostics.items),JSON.stringify(diagnostics));
    assert.equal(diagnostics.unresolved,0);
    assert.ok(diagnostics.items.some((d:unknown)=>d!==null&&typeof d==='object'&&
      'line' in d&&d.line===3&&'severity' in d&&d.severity==='error'&&
      'message' in d&&typeof d.message==='string'&&d.message.includes('UNDECLARED_VALUE')),
      JSON.stringify(diagnostics.items));
    const type=await index.query('get_type',{path,symbol:'reading'});
    assert.ok('hover' in type && typeof type.hover==='string',JSON.stringify(type));
    assert.match(type.hover,/\bdouble\b/);
    await runEdit(root,'format_code',{path:'probe.c',style:'LLVM'},{rootId});
    assert.equal(await fs.readFile(join(root,'probe.c'),'utf8'),'int probe(void) { return 1; }\n');
  }finally{
    try{await index?.close()}finally{await fs.rm(home,{recursive:true,force:true})}
  }
  console.log('Embedded clangd + clang-format 23.1.0 OK');
}
export {verify};
