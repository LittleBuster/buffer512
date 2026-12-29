import {constants,type Stats} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {join} from 'node:path';
import {checkDirectory,checkFile} from './private-files.cjs';
import {record} from './tool-input.cjs';
import type {ErrorLogView,ExchangeErrorEntry} from './ui-types';

const days=14,maxLines=1000,maxBytes=2*1024*1024,maxLine=4096;
const {O_RDONLY,O_NONBLOCK=0,O_NOFOLLOW=0}=constants;
const decoder=new TextDecoder('utf-8',{fatal:true});
const text=(value:unknown):value is string=>typeof value==='string'&&value.length<=256&&
  !!value.trim()&&!/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
const count=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;

function diagnosis(value:unknown){
  if(!record(value)||!text(value.reason))return;
  const {reason,code}=value;
  if(code===undefined)return {reason};
  if(typeof code==='string'&&/^[A-Z][A-Z0-9_]{0,47}$/.test(code))return {reason,code};
  return undefined;
}

// Construct a fresh entry so unknown fields in a local file never reach the renderer.
function parse(line:Buffer,day:string):ExchangeErrorEntry|undefined{
  if(!line.length||line.length>maxLine)return;
  let value:unknown;
  try{value=JSON.parse(decoder.decode(line))}catch{return}
  if(!record(value))return;
  const {time,platform,source,action,version,id}=value;
  if(typeof time!=='string'||!time.startsWith(day+'T')||!Number.isFinite(Date.parse(time))||
     new Date(time).toISOString()!==time||!text(platform)||!text(action)||
     (source!=='mcp'&&source!=='transfer'&&source!=='ui'))return;
  const cause=diagnosis(value);
  if(!cause)return;
  const entry:ExchangeErrorEntry={time,platform,source,action,...cause};
  if(version!==undefined){
    if(!text(version))return;
    entry.version=version;
  }
  if(id!==undefined){
    if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id))return;
    entry.id=id;
  }
  if(value.underlying!==undefined){
    const underlying=diagnosis(value.underlying);
    if(!underlying)return;
    entry.underlying=underlying;
  }
  for(const key of ['elapsedMs','current','total'] as const){
    const n=value[key];
    if(n===undefined)continue;
    if(!count(n))return;
    entry[key]=n;
  }
  return entry;
}

async function inspect(path:string){
  try{return await lstat(path)}
  catch(e){
    if(e instanceof Error&&'code' in e&&e.code==='ENOENT')return;
    throw e;
  }
}
function unchanged(before:Stats,after:Stats){
  if(before.dev!==after.dev||before.ino!==after.ino)throw Error('Файл приложения был заменён.');
}

async function readTail(path:string,prior:Stats,budget:number,checkParents:()=>Promise<void>){
  const fd=await open(path,O_RDONLY|O_NONBLOCK|O_NOFOLLOW);
  try{
    const st=await fd.stat();
    checkFile(st,Number.MAX_SAFE_INTEGER);
    unchanged(prior,st);
    if(st.size<prior.size)throw Error('Файл приложения был изменён.');
    await checkParents();
    // Writers append concurrently. Read just the size seen on this descriptor.
    const data=Buffer.alloc(Math.min(st.size,budget)),offset=st.size-data.length;
    for(let i=0;i<data.length;){
      const {bytesRead}=await fd.read(data,i,data.length-i,offset+i);
      if(!bytesRead)throw Error('Файл приложения был изменён.');
      i+=bytesRead;
    }
    const after=await fd.stat();
    checkFile(after,Number.MAX_SAFE_INTEGER);
    if(after.size<st.size)throw Error('Файл приложения был изменён.');
    return {data,cut:offset>0};
  }finally{await fd.close()}
}

export async function readExchangeLog(parent:string,now=Date.now()):Promise<ErrorLogView>{
  const folder=join(parent,'Logs');
  const view:ErrorLogView={folder,entries:[],truncated:false,skipped:0};
  const parents:{path:string;st:Stats}[]=[];
  for(const path of [parent,folder]){
    const st=await inspect(path);
    if(!st)return view;
    checkDirectory(st,path===folder);
    parents.push({path,st});
  }
  async function checkParents(){
    for(const {path,st} of parents){
      const current=await lstat(path);
      checkDirectory(current,path===folder);
      unchanged(st,current);
    }
  }

  let budget=maxBytes,remaining=maxLines;
  // Only inspect the expected daily files. Avoid listing an unbounded directory.
  for(let i=0;i<days&&!view.truncated;i++){
    const day=new Date(now-i*86_400_000).toISOString().slice(0,10);
    const path=join(folder,'exchange-'+day+'.jsonl');
    const before=await inspect(path);
    if(!before)continue;
    checkFile(before,Number.MAX_SAFE_INTEGER);
    if(!before.size)continue;
    if(!budget||!remaining){view.truncated=true;break}
    const {data,cut}=await readTail(path,before,budget,checkParents);
    budget-=data.length;
    view.truncated=cut;
    // Scan backwards without allocating an array for every newline. The first
    // partial line of a bounded tail is omitted, not counted as a corrupt row.
    let end=data.length;
    if(data[end-1]===10)end--;
    while(end>=0){
      if(!remaining){view.truncated=true;break}
      const previous=end?data.lastIndexOf(10,end-1):-1;
      if(previous<0&&cut)break;
      remaining--;
      const entry=parse(data.subarray(previous+1,end),day);
      if(entry)view.entries.push(entry);
      else view.skipped++;
      end=previous;
    }
  }
  // Multiple processes can append records slightly out of timestamp order.
  // Stable sorting preserves reverse append order for equal timestamps.
  view.entries.sort((a,b)=>a.time===b.time?0:a.time>b.time?-1:1);
  return view;
}
