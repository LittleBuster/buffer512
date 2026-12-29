'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {randomBytes,createHash}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {createResolver,bundledTool,tools}=require('../../dist/analysis/bundled-llvm.cjs');

async function fixture(t){
  const root=await fs.mkdtemp(join(tmpdir(),'b512-package-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir=join(root,'resources with spaces','llvm');
  await fs.mkdir(dir,{recursive:true,mode:0o755});
  const data=[randomBytes(1024*1024+64),randomBytes(128*1024),Buffer.from('LLVM license')];
  let checksums='';
  for(const [i,name] of [...tools,'llvm-licenses'].entries()){
    await fs.writeFile(join(dir,name),data[i],{mode:i<2?0o755:0o644});
    checksums+=createHash('sha256').update(data[i]).digest('hex')+'  '+name+'\n';
  }
  const manifest=join(dir,'SHA256SUMS');
  await fs.writeFile(manifest,checksums,{mode:0o644});
  return {root,dir,data,manifest,checksums,resolve:createResolver(dir)};
}

test('standalone Node keeps its development path, packaged LLVM runs directly from extraResources',async t=>{
  assert.equal(await bundledTool('clangd'),null);
  const {dir,resolve}=await fixture(t);
  const calls=await Promise.all(Array.from({length:5},()=>resolve('clangd')));
  assert.deepEqual([...new Set(calls)],[join(dir,'clangd')]);
  assert.equal(await resolve('clang-format'),join(dir,'clang-format'));
  await assert.rejects(resolve('../external'));
  await assert.rejects(resolve('llvm-licenses'));
  assert.deepEqual((await fs.readdir(dir)).sort(),['SHA256SUMS','clang-format','clangd','llvm-licenses']);
});

test('reject damaged, missing or replaced tools and invalid manifests even after a successful query',async t=>{
  const {dir,data,manifest,checksums,resolve}=await fixture(t);
  const file=await resolve('clangd');
  for(const corrupt of [Buffer.alloc(0),randomBytes(data[0].length),data[0].subarray(1)]){
    await fs.writeFile(file,corrupt);
    await assert.rejects(resolve('clangd'));
  }
  await fs.unlink(file);
  await assert.rejects(resolve('clangd'));
  await fs.writeFile(file,data[0],{mode:0o755});
  assert.equal(await resolve('clangd'),join(dir,'clangd'));
  for(const malformed of ['',checksums.repeat(2),'x'.repeat(4100),checksums.replace('clangd','clang++')]){
    await fs.writeFile(manifest,malformed);
    await assert.rejects(resolve('clangd'));
  }
  await fs.writeFile(manifest,checksums);
  assert.equal(await resolve('clangd'),file);
});

test('AppImage rejects unsafe permissions, symlinked resources and non-executables',async t=>{
  const {root,dir,resolve,manifest}=await fixture(t);
  const file=join(dir,'clang-format');
  for(const mode of [0o644,0o777]){
    await fs.chmod(file,mode);
    await assert.rejects(resolve('clang-format'));
  }
  await fs.chmod(file,0o755);
  await fs.chmod(dir,0o777);
  await assert.rejects(resolve('clang-format'));
  await fs.chmod(dir,0o755);
  assert.equal(await resolve('clang-format'),file);
  for(const path of [file,manifest,dir]){
    const target=join(root,'external');
    await fs.rename(path,target);
    await fs.symlink(target,path);
    await assert.rejects(resolve('clang-format'));
    await fs.unlink(path);
    await fs.rename(target,path);
  }
});

test('Linux Electron always resolves its own resources and cannot fall back to system LLVM',async t=>{
  const {root}=await fixture(t);
  // Only override the child process, never the active test runner.
  execFileSync(process.execPath,['-e',`
    const assert=require('node:assert/strict');
    const {join}=require('node:path');
    const fs=require('node:fs/promises');
    Object.defineProperty(process,'platform',{value:'linux'});
    process.versions.electron='45';
    process.resourcesPath=process.argv[1];
    const {packaged,bundledTool}=require(process.argv[2]);
    (async()=>{
      assert.equal(packaged,true);
      const path=join(process.resourcesPath,'llvm','clangd');
      assert.equal(await bundledTool('clangd'),path);
      await fs.unlink(path);
      await assert.rejects(bundledTool('clangd'));
    })().catch(error=>{console.error(error);process.exitCode=1});
  `,join(root,'resources with spaces'),require.resolve('../../dist/analysis/bundled-llvm.cjs')]);
});
