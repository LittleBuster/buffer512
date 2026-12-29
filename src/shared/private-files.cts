import * as fs from 'node:fs';
import {join} from 'node:path';

// On Windows userData inherits the user's ACL. POSIX permissions are only
// meaningful on systems that implement getuid().
function privateAccess(st: fs.Stats,mask:number){
  return typeof process.getuid!=='function'||(st.uid===process.getuid()&&!(st.mode&mask));
}

export function checkDirectory(st:fs.Stats|undefined,child:boolean):asserts st is fs.Stats{
  if(!st?.isDirectory()||st.isSymbolicLink()||!privateAccess(st,child?0o077:0o022))
    throw Error('Небезопасный каталог приложения.');
}

export function privateDirectory(parent:string,name:'Session'|'Logs',create:true): string;
export function privateDirectory(parent:string,name:'Session'|'Logs',create?:boolean): string|null;
export function privateDirectory(parent:string,name:'Session'|'Logs',create=false){
  const dir=join(parent,name);
  for(const path of [parent,dir]){
    if(create)try{fs.mkdirSync(path,{mode:0o700})}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
    const st=fs.lstatSync(path,{throwIfNoEntry:false});
    if(!st&&!create)return null;
    checkDirectory(st,path===dir);
  }
  return dir;
}

function checkFile(st:fs.Stats,max:number){
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||!privateAccess(st,0o077)||st.size>max)
    throw Error('Недоступный файл приложения.');
}

function privateFile(file:string,max:number){
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(st)checkFile(st,max);
  return st;
}

function readPrivate(file:string,max:number){
  const before=privateFile(file,max);
  if(!before)return null;
  const {O_RDONLY,O_NOFOLLOW=0,O_NONBLOCK=0}=fs.constants;
  const fd=fs.openSync(file,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
  try{
    const st=fs.fstatSync(fd);
    checkFile(st,max);
    if(before.dev!==st.dev||before.ino!==st.ino)throw Error('Файл приложения был заменён.');
    const bytes=Buffer.alloc(st.size);
    for(let i=0;i<bytes.length;){
      const n=fs.readSync(fd,bytes,i,bytes.length-i,i);
      if(!n)throw Error('Файл приложения был изменён.');
      i+=n;
    }
    if(fs.fstatSync(fd).size!==st.size)throw Error('Файл приложения был изменён.');
    return bytes;
  }finally{fs.closeSync(fd)}
}

export {checkFile,privateFile,readPrivate};
