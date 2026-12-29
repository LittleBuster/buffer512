import {createHash,randomBytes} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {AnalysisContext,Args} from './analysis.cjs';

interface Diagnostic {line:number;column:number;severity:string;code:string;message:string}
interface Snapshot {settings:string;diagnostics:Diagnostic[];partial:boolean}
interface Diff extends Diagnostic {change:'added'|'resolved'}

// A baseline belongs to exactly one open project index, never to the process
// as a whole. Store diagnostic text only, not copies of source files.
const snapshots=new WeakMap<DatabaseSync,Map<string,Snapshot>>();
const key=(d:Diagnostic)=>JSON.stringify([d.severity,d.code,d.message]);

export function diagnosticsDiff({db,page}:AnalysisContext,args:Args<'diagnostics_diff'>,
  diagnostics:Diagnostic[],info:{partial:boolean;language:string},
  config:{state:string;vars:ReadonlyMap<string,string>}){
  // Compare effective compiler inputs without retaining raw .config values.
  const macros=createHash('sha256');
  for(const name of [...config.vars.keys()].sort())macros.update(JSON.stringify([name,config.vars.get(name)]));
  const settings=JSON.stringify([args.path,info.language,args.config??'.config',args.profile?.standard,
    args.profile?.arch,args.profile?.defines??[],args.profile?.include_paths??[],config.state,macros.digest('hex')]);
  let store=snapshots.get(db);
  if(!store){store=new Map();snapshots.set(db,store)}
  if(!args.baseline){
    const baseline=randomBytes(16).toString('hex');
    if(store.size>=16)store.delete(store.keys().next().value!);
    store.set(baseline,{settings,diagnostics,partial:info.partial});
    return {...info,baseline,path:args.path,total:diagnostics.length,errors:diagnostics.filter(d=>d.severity==='error').length};
  }
  const previous=store.get(args.baseline);
  if(!previous||previous.settings!==settings)return {error:'Базовая диагностика не найдена или настройки отличаются. Создай baseline для этого файла заново.'};
  // Reserve exact locations before pairing moved diagnostics. Otherwise
  // identical messages on two lines may report the wrong one as resolved.
  const before=previous.diagnostics;
  const matchedBefore=new Set<number>(),matchedNow=new Set<number>();
  for(const locate of [(d:Diagnostic)=>key(d)+':'+d.line+':'+d.column,key]){
    const remaining=new Map<string,number[]>();
    for(let i=before.length-1;i>=0;i--){
      if(matchedBefore.has(i))continue;
      const k=locate(before[i]);
      const rows=remaining.get(k)??[];
      rows.push(i);
      remaining.set(k,rows);
    }
    for(const [i,finding] of diagnostics.entries()){
      if(matchedNow.has(i))continue;
      const index=remaining.get(locate(finding))?.pop();
      if(index!==undefined){matchedBefore.add(index);matchedNow.add(i)}
    }
  }
  const changes:Diff[]=[];
  for(const [i,finding] of diagnostics.entries())
    if(!matchedNow.has(i))changes.push({...finding,change:'added'});
  const added=changes.length;
  for(const [i,finding] of before.entries())
    if(!matchedBefore.has(i))changes.push({...finding,change:'resolved'});
  return page(changes.slice(args.offset??0),args,{...info,baseline:args.baseline,path:args.path,
    partial:info.partial||previous.partial,added,resolved:changes.length-added,unchanged:diagnostics.length-added});
}
