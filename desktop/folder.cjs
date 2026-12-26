'use strict';
const fs=require('node:fs');
const {join,isAbsolute}=require('node:path');
const {randomUUID}=require('node:crypto');
const {O_RDONLY,O_NONBLOCK,O_NOFOLLOW}=fs.constants;

// Keep the Linux application's existing XDG profile. A saved path is a
// suggestion for the picker, never a saved grant or a command from a peer.
function validFolder(value){
  return typeof value==='string'&&isAbsolute(value)&&Buffer.byteLength(value)<=4096&&
    !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
}
function folderStore(home,config=process.env.XDG_CONFIG_HOME){
  const dir=join(config&&isAbsolute(config)?config:join(home,'.config'),'clip512');
  const file=join(dir,'mcp-folder');
  function secure(create){
    if(create)fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const st=fs.lstatSync(dir);
    if(!st.isDirectory()||st.uid!==process.geteuid()||st.mode&0o022)throw Error('Недоступная папка настроек.');
  }
  function load(){
    let fd;
    try{
      secure(false);
      fd=fs.openSync(file,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
      const st=fs.fstatSync(fd);
      if(!st.isFile()||st.uid!==process.geteuid()||st.nlink!==1||st.mode&0o077||st.size>4096)return '';
      const data=Buffer.alloc(st.size+1);
      if(fs.readSync(fd,data)!==st.size)return '';
      const path=new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,st.size));
      return validFolder(path)?path:'';
    }catch{return ''}
    finally{if(fd!==undefined)fs.closeSync(fd)}
  }
  function save(path){
    secure(true);
    if(!path){
      try{fs.unlinkSync(file)}catch(e){if(e.code!=='ENOENT')throw e}
      return;
    }
    if(!validFolder(path))throw Error('Некорректный путь к проекту.');
    const tmp=join(dir,randomUUID());
    try{
      fs.writeFileSync(tmp,path,{flag:'wx',mode:0o600});
      fs.renameSync(tmp,file);
    }finally{fs.rmSync(tmp,{force:true})}
  }
  return {load,save};
}
module.exports={folderStore,validFolder};
