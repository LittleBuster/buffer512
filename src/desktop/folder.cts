import type {StudioView} from '../shared/ui-types';
import * as fs from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';

export interface Grant {rootId:string;git:boolean}
export interface StudioFolder extends Grant {id:string;path:string}
export interface Studio {active:string;folders:StudioFolder[]}
interface SavedSelection {path:string;auto?:Grant;studio?:Studio}
const {O_RDONLY,O_NONBLOCK,O_NOFOLLOW}=fs.constants;

// A legacy plain path is only a picker hint. Every auto-accept entry binds
// permissions to a directory identity, even if the same path is reused.
function validFolder(value:unknown):value is string{
  return typeof value==='string'&&isAbsolute(value)&&Buffer.byteLength(value)<=4096&&
    !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
}
const validId=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const validRoot=(value:unknown)=>typeof value==='string'&&/^\d{1,20}:\d{1,20}:\d{1,20}$/.test(value);
function studioView({active,folders}:Studio):StudioView{
  return {active,folders:folders.map(({id,path,git})=>({id,path,git}))};
}
function validStudio({active,folders}:Studio){
  if(!validId(active)||!Array.isArray(folders)||!folders.length||folders.length>100)return false;
  const ids=new Set(),paths=new Set(),roots=new Set();
  for(const entry of folders){
    if(!entry||!validId(entry.id)||!validRoot(entry.rootId)||!validFolder(entry.path)||
      typeof entry.git!=='boolean'||ids.has(entry.id)||paths.has(entry.path)||roots.has(entry.rootId))return false;
    ids.add(entry.id);
    roots.add(entry.rootId);
    paths.add(entry.path);
  }
  // Leave room for the signed request's receipt within the 32 KiB transport limit.
  return ids.has(active)&&Buffer.byteLength(JSON.stringify(studioView({active,folders})))<=30000;
}
function folderStore(home:string,config=process.env.XDG_CONFIG_HOME){
  const dir=join(config&&isAbsolute(config)?config:join(home,'.config'),'clip512');
  const file=join(dir,'mcp-folder');
  function secure(create:boolean){
    if(create)fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const st=fs.lstatSync(dir);
    if(!st.isDirectory()||st.uid!==process.geteuid?.()||st.mode&0o022)throw Error('Недоступная папка настроек.');
  }
  function read():SavedSelection|undefined{
    let fd;
    try{
      secure(false);
      fd=fs.openSync(file,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
      const st=fs.fstatSync(fd);
      if(!st.isFile()||st.uid!==process.geteuid?.()||st.nlink!==1||st.mode&0o077||st.size>48*1024)return;
      const data=Buffer.alloc(st.size+1);
      if(fs.readSync(fd,data)!==st.size)return;
      const raw=new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,st.size));
      if(validFolder(raw))return {path:raw};
      const {v,path,rootId,git,active,folders}=JSON.parse(raw);
      if(v===1&&validFolder(path)&&validRoot(rootId)&&typeof git==='boolean')
        return {path,auto:{rootId,git}};
      if(v===2&&validStudio({active,folders})){
        const current=folders.find((entry:StudioFolder)=>entry.id===active);
        return {path:current.path,auto:{rootId:current.rootId,git:current.git},studio:{active,folders}};
      }
      return undefined;
    }catch{return}
    finally{if(fd!==undefined)fs.closeSync(fd)}
  }
  function write(value:string){
    secure(true);
    if(!value){
      try{fs.unlinkSync(file)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
      return;
    }
    const tmp=join(dir,randomUUID());
    try{
      fs.writeFileSync(tmp,value,{flag:'wx',mode:0o600});
      fs.renameSync(tmp,file);
    }finally{fs.rmSync(tmp,{force:true})}
  }
  function save(path:string,auto?:Grant){
    if(path&&!validFolder(path))throw Error('Некорректный путь к проекту.');
    write(path&&auto?JSON.stringify({v:1,path,rootId:auto.rootId,git:auto.git}):path);
  }
  function saveStudio({active,folders}:Studio){
    if(!validStudio({active,folders}))throw Error('Проверь список папок Studio.');
    write(JSON.stringify({v:2,active,folders}));
  }
  return {load:()=>read()?.path||'',read,save,saveStudio};
}
export {folderStore,validFolder,studioView,validStudio};
