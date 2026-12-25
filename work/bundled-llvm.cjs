'use strict';
// Linux passes a read-only handle to the running ELF as fd 3. Reopen it for
// each stream so concurrent queries and failed inflates never share a cursor.
const fs=require('node:fs/promises');
const {createReadStream}=require('node:fs');
const {join,dirname,basename}=require('node:path');
const {createHash}=require('node:crypto');
const {createInflate}=require('node:zlib');
const {pipeline}=require('node:stream/promises');

const tools=Object.freeze(['clangd','clang-format']);
const magic=Buffer.from('B512LLVM');
const recordSize=40; // uint32 LE compressed, uint32 LE original, SHA-256
const footerSize=magic.length+recordSize*tools.length;
const maxBytes=256*1024*1024;
const invalid=()=>Error('Повреждены встроенные инструменты LLVM. Замени исполняемый файл Buffer512.');
const check=ok=>{if(!ok)throw invalid()};

async function directory(file){
  const fd=await fs.open(file,'r');
  try{
    const stat=await fd.stat();
    let end=stat.size-footerSize;
    check(stat.isFile()&&end>0);
    const buf=Buffer.alloc(footerSize);
    check((await fd.read(buf,0,buf.length,end)).bytesRead===buf.length);
    check(buf.subarray(-magic.length).equals(magic));
    const entries=new Map();
    for(let i=tools.length-1;i>=0;i--){
      const offset=i*recordSize;
      const packed=buf.readUInt32LE(offset),size=buf.readUInt32LE(offset+4);
      check(packed>0&&packed<=maxBytes&&size>0&&size<=maxBytes&&end>packed);
      entries.set(tools[i],{start:end-packed,end:end-1,size,digest:buf.subarray(offset+8,offset+recordSize)});
      end-=packed;
    }
    return entries;
  }finally{await fd.close()}
}

async function extract(file,dir,name){
  const parent=await fs.lstat(dir);
  check(parent.isDirectory()&&parent.uid===process.geteuid()&&!(parent.mode&0o077));
  const {start,end,size,digest}=(await directory(file)).get(name);
  const target=join(dir,name),tmp=target+'.part';
  const handle=await fs.open(tmp,'wx',0o600);
  try{
    let count=0;
    const hash=createHash('sha256');
    await pipeline(createReadStream(file,{start,end}),createInflate({chunkSize:128*1024}),
      async function* verify(source){
        for await(const chunk of source){
          count+=chunk.length;
          check(count<=size);
          hash.update(chunk);
          yield chunk;
        }
      },handle.createWriteStream());
    check(count===size&&hash.digest().equals(digest));
    await fs.chmod(tmp,0o700);
    // link is atomic and refuses to replace an unexpected existing file.
    await fs.link(tmp,target);
    return target;
  }finally{
    await handle.close();
    await fs.unlink(tmp);
  }
}

// A concurrent batch can request clangd three times while it is unpacking.
function createResolver(file,dir){
  const ready=new Map();
  return async name=>{
    check(tools.includes(name));
    if(!ready.has(name))ready.set(name,extract(file,dir,name).catch(e=>{ready.delete(name);throw e}));
    return ready.get(name);
  };
}
const packaged=process.platform==='linux'&&process.argv.includes('--gtk-native')&&process.env.B512_LLVM_FD==='3';
let local;
async function bundledTool(name){
  if(!packaged)return null;
  const dir=dirname(process.execPath);
  check(basename(dir).startsWith('buffer512-')&&await fs.realpath(process.argv[1])===join(dir,'clip512.cjs'));
  local??=createResolver('/proc/self/fd/3',dir);
  return local(name);
}
module.exports={packaged,bundledTool,createResolver,tools,magic,recordSize,footerSize,maxBytes};
