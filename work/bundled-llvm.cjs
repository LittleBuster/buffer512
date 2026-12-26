'use strict';
// Electron runs the two Linux executables directly from extraResources, outside
// app.asar. Only standalone Node development tools may fall back to a system copy.
const fs=require('node:fs/promises');
const {constants,createReadStream}=require('node:fs');
const {isAbsolute,join}=require('node:path');
const {createHash}=require('node:crypto');

const tools=Object.freeze(['clangd','clang-format']);
const packaged=process.platform==='linux'&&!!process.versions.electron;
const check=ok=>{
  if(!ok)throw Error('Повреждены встроенные инструменты LLVM. Замени AppImage Buffer512.');
};

async function regular(path,max){
  const stat=await fs.lstat(path,{bigint:true});
  check(stat.isFile()&&stat.size>0&&stat.size<=max&&!(stat.mode&0o6022n));
  return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
}

async function verify(path,name,manifest){
  const lines=(await fs.readFile(manifest,'utf8')).trimEnd().split('\n');
  const hashes=new Map();
  for(const line of lines){
    const row=/^([0-9a-f]{64})  (clangd|clang-format|llvm-licenses)$/.exec(line);
    check(row&&!hashes.has(row[2]));
    hashes.set(row[2],row[1]);
  }
  check(hashes.size===tools.length+1);
  const digest=createHash('sha256');
  const flags=constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK;
  for await(const chunk of createReadStream(path,{flags,highWaterMark:1024*1024}))digest.update(chunk);
  check(digest.digest('hex')===hashes.get(name));
  return path;
}

function createResolver(dir){
  // A single index query can launch several clangd checks. Share validation of
  // an unchanged executable, but invalidate it after replacement or corruption.
  const ready=new Map();
  return async name=>{
    check(isAbsolute(dir)&&tools.includes(name));
    const folder=await fs.lstat(dir);
    check(folder.isDirectory()&&!(folder.mode&0o022));
    const path=join(dir,name),manifest=join(dir,'SHA256SUMS');
    const key=await regular(path,256*1024*1024)+'/'+await regular(manifest,4096);
    await fs.access(path,constants.X_OK);
    if(ready.get(name)?.key!==key){
      const promise=verify(path,name,manifest);
      ready.set(name,{key,promise});
      promise.catch(()=>{if(ready.get(name)?.promise===promise)ready.delete(name)});
    }
    return ready.get(name).promise;
  };
}

let local;
async function bundledTool(name){
  if(!process.versions.electron)return null;
  if(!packaged)throw Error('Инструменты LLVM доступны на стороне Linux.');
  const root=process.defaultApp?join(__dirname,'..','outputs'):process.resourcesPath;
  local??=createResolver(join(root,'llvm'));
  return local(name);
}
module.exports={packaged,bundledTool,createResolver,tools};
