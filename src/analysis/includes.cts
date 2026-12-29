import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {type} from 'node:os';
import {posix as path} from 'node:path';
import type {AnalysisContext} from './analysis.cjs';
import type {AnalysisProfile} from './analysis-tools.cjs';
import {relativeParts,readSource,maxSourceBytes} from '../project/project.cjs';

type ConfigRow = {name:string; line:number; value:string|null; redacted?:boolean};

const {O_NOFOLLOW,O_RDONLY,O_NONBLOCK}=constants;
const linux=type()==='Linux';
const cFamily=/\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|inl|inc|ipp|s)$/i;
const unavailable='Файл недоступен. Проверь путь и обнови индекс проекта.';

// .config is not part of the source index and cannot be retrieved by read_source.
// Pin its parent just like any other project directory. Never return raw text.
export async function kernelConfig(ctx: Pick<AnalysisContext,'directory'>,file='.config',profile?:AnalysisProfile){
  const vars=new Map<string,string>(),items:ConfigRow[]=[];
  let missing=false;
  const data=await ctx.directory(path.dirname(file),async dir=>{
    if(!dir.dir)throw Error(unavailable);
    const target=path.join(dir.anchor,'.config');
    const before=await fs.lstat(target);
    if(!before.isFile()||before.nlink!==1||before.size>maxSourceBytes||before.dev!==dir.stat.dev)throw Error(unavailable);
    const fd=await fs.open(target,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
    try{
      const stat=await fd.stat();
      if(stat.ino!==before.ino||stat.dev!==before.dev||stat.nlink!==1||!stat.isFile()||
          stat.size>maxSourceBytes||await fs.realpath(target)!==path.join(dir.absolute,'.config'))throw Error(unavailable);
      return await readSource({stat,fd,anchor:linux?'/proc/self/fd/'+fd.fd:target},true);
    }finally{await fd.close()}
  }).catch((e:unknown)=>{missing=(e as NodeJS.ErrnoException)?.code==='ENOENT';return null});
  for(const [index,line] of (data??'').replace(/^\uFEFF/,'').split(/\r?\n/).entries()){
    const entry=/^(CONFIG_[A-Za-z0-9_]{1,120})=(.*)$/.exec(line);
    const name=entry?.[1]||/^# (CONFIG_[A-Za-z0-9_]{1,120}) is not set$/.exec(line)?.[1];
    if(!name)continue;
    const value=entry?.[2]??'n';
    const hidden=/(?:PASSW(?:OR)?D|CREDENTIAL|TOKEN|SECRET|PRIVATE_KEY|AUTH_KEY)/i.test(name)||
      !/^(?:[ymn]|-?\d{1,20}|0[xX][a-fA-F0-9]{1,16})$/.test(value);
    items.push({name,line:index+1,value:hidden?null:value,...(hidden?{redacted:true}:{})});
    if(!hidden&&value!=='n')vars.set(name+(value==='m'?'_MODULE':''),value==='m'||value==='y'?'1':value);
  }
  for(const define of profile?.defines??[]){
    const [key,value='1']=define.split('=');
    vars.set(key,value);
  }
  const state=data!==null?'loaded':missing?'missing':'unreadable';
  const digest=data===null?null:createHash('sha256').update(data).digest('hex');
  return {available:data!==null,state,vars,items,digest} as const;
}

// Quoted headers use the including file's directory first. Angle brackets
// start at the ordered SDK search path, even when a sibling has the same name.
export function includeCandidates(from:string,target:string,profile?:AnalysisProfile,angled=false){
  if(path.isAbsolute(from)||path.isAbsolute(target)||!cFamily.test(target))return [];
  const parent=path.dirname(from);
  const dirs=[...(profile?.include_paths??[]),'.'];
  if(!angled)dirs.unshift(parent);
  for(let d=parent;;d=path.dirname(d)){
    dirs.push(path.join(d,'include'));
    if(d==='.')break;
  }
  const candidates=[];
  for(const dir of new Set(dirs)){
    const candidate=path.join(dir,target);
    try{relativeParts(candidate)}catch{continue}
    candidates.push(candidate);
  }
  return candidates;
}
