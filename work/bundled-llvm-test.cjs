'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {randomBytes}=require('node:crypto');
const {appendTools}=require('../scripts/pack-llvm.cjs');
const {createResolver,bundledTool,tools,footerSize,maxBytes}=require('./bundled-llvm.cjs');

async function fixture(t){
  const root=await fs.mkdtemp(join(tmpdir(),'b512-package-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir=join(root,'buffer512-private'),file=join(root,'app');
  await fs.mkdir(dir,{mode:0o700});
  await fs.writeFile(file,'synthetic launcher');
  const data=[Buffer.concat([randomBytes(300000),Buffer.alloc(500000)]),randomBytes(128*1024)];
  for(const [i,name] of tools.entries())await fs.writeFile(join(root,name),data[i]);
  await appendTools(file,root);
  return {dir,file,data,resolve:createResolver(file,dir)};
}

test('standalone development scripts use system tools, extraction is lazy, private and shared across concurrent reads',async t=>{
  assert.equal(await bundledTool('clangd'),null);
  const {dir,file,data,resolve}=await fixture(t);
  assert.deepEqual(await fs.readdir(dir),[]);
  const calls=await Promise.all(Array.from({length:5},()=>resolve('clangd')));
  assert.equal(new Set(calls).size,1);
  assert.deepEqual(await fs.readdir(dir),['clangd']);
  assert.deepEqual(await fs.readFile(calls[0]),data[0]);
  assert.equal((await fs.stat(calls[0])).mode&0o777,0o700);
  assert.deepEqual(await fs.readFile(await resolve('clang-format')),data[1]);
  await fs.unlink(file);
  assert.equal(await resolve('clangd'),calls[0]);
  await assert.rejects(resolve('../external'));
});

test('bad digest, truncated stream, size limits and a broken footer never publish an executable',async t=>{
  const {dir,file,resolve}=await fixture(t);
  const original=await fs.readFile(file);
  const off=original.length-footerSize;
  for(const corrupt of [
    b=>{b[off+8]^=1},b=>{b.writeUInt32LE(1,off+4)},b=>{b.writeUInt32LE(maxBytes+1,off+4)},
    b=>{b.writeUInt32LE(0xffffffff,off)},b=>{b[off-1-b.readUInt32LE(off+40)]^=1},
    b=>{b[b.length-1]^=1}
  ]){
    const copy=Buffer.from(original);
    corrupt(copy);
    await fs.writeFile(file,copy);
    await assert.rejects(resolve('clangd'));
    assert.deepEqual(await fs.readdir(dir),[]);
  }
  await fs.writeFile(file,original);
  assert.equal(await resolve('clangd'),join(dir,'clangd'));
});

test('never overwrite files or follow links in a tool destination, refuse a shared directory',async t=>{
  const {dir,file,resolve}=await fixture(t);
  const before=await fs.readFile(file);
  for(const leaf of ['clang-format','clang-format.part']){
    const path=join(dir,leaf);
    await fs.symlink(file,path);
    await assert.rejects(resolve('clang-format'));
    assert.equal(await fs.readlink(path),file);
    assert.deepEqual(await fs.readFile(file),before);
    await fs.unlink(path);
  }
  await fs.chmod(dir,0o755);
  await assert.rejects(resolve('clang-format'));
  assert.deepEqual(await fs.readdir(dir),[]);
});
