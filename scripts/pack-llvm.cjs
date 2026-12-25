'use strict';
// Add two independent zlib streams after strip. A fixed-size table at EOF
// makes each tool seekable without reading the GTK or Node.js payload.
const fs=require('node:fs/promises');
const {join}=require('node:path');
const {createReadStream,createWriteStream}=require('node:fs');
const {createHash}=require('node:crypto');
const {createDeflate}=require('node:zlib');
const {pipeline}=require('node:stream/promises');
const {tools,magic,recordSize,footerSize,maxBytes}=require('../work/bundled-llvm.cjs');

async function appendTools(exe,folder){
  const footer=Buffer.alloc(footerSize);
  magic.copy(footer,footerSize-magic.length);
  for(const [i,name] of tools.entries()){
    const raw=join(folder,name);
    const {size}=await fs.stat(raw);
    if(!size||size>maxBytes)throw Error('Invalid LLVM executable size');
    const sha=createHash('sha256');
    const out=createWriteStream(exe,{flags:'a'});
    const input=createReadStream(raw);
    input.on('data',data=>sha.update(data));
    await pipeline(input,createDeflate({level:9,chunkSize:128*1024}),out);
    if(!out.bytesWritten||out.bytesWritten>maxBytes||input.bytesRead!==size)throw Error('Invalid LLVM payload');
    footer.writeUInt32LE(out.bytesWritten,i*recordSize);
    footer.writeUInt32LE(size,i*recordSize+4);
    sha.digest().copy(footer,i*recordSize+8);
    console.log(name,size,'bytes ->',out.bytesWritten,'compressed');
  }
  await fs.appendFile(exe,footer);
}
if(require.main===module)appendTools(process.argv[2],process.argv[3]).catch(e=>{console.error(e);process.exitCode=1});
module.exports={appendTools};
