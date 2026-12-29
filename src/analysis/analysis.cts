import {posix as path} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {getHeapStatistics} from 'node:v8';
import type {ProjectEntry} from '../project/project.cjs';
import type {Page,SourceFile} from '../project/project-index.cjs';
import type {AnalysisRequest,AnalysisProfile} from './analysis-tools.cjs';
import {parseSource,identifierTokens,type IdentifierToken} from './c-outline.cjs';
import {directives,expand,preprocess,type SourceUnit,type Define} from './analysis-pp.cjs';
import {clangd,type Position} from './analysis-clangd.cjs';
import {impact,implementations,unusedCandidates} from './impact.cjs';
import {includeCandidates,kernelConfig} from './includes.cjs';
import {diagnosticsDiff} from './diagnostics-diff.cjs';

export interface AnalysisContext {
  db: DatabaseSync;
  check(): void;
  page: Page;
  file(path: string): Promise<SourceFile>;
  directory<T>(path: string,visit: (dir: ProjectEntry)=>Promise<T>): Promise<T>;
  signal?: AbortSignal;
}
export type Args<Name extends AnalysisRequest['name']>=Extract<AnalysisRequest,{name:Name}>['args'];
type CallRow = {path:string; caller:string; callee:string; line:number};
type IncludeRow = {target:string; line:number};
type MacroRow = {path:string; name:string; line:number};
const unavailable='Файл недоступен. Проверь путь и обнови индекс проекта.';

function callGraph({db,check,page}: AnalysisContext,args: Args<'get_call_graph'>){
  const reverse=args.direction==='callers';
  const sql='SELECT f.path,c.caller,c.callee,c.line FROM calls c JOIN files f ON f.id=c.file WHERE c.'+
    (reverse?'callee':'caller')+'=?';
  const order=' ORDER BY f.path,c.line,c.caller,c.callee LIMIT ?';
  const all=db.prepare(sql+order),scoped=db.prepare(sql+' AND f.path=?'+order);
  const items:Array<CallRow & {depth:number; cycle?:boolean}>=[],queue=[[args.symbol]],seen=new Set([args.symbol]);
  const depth=args.depth??3;
  let partial=false;
  for(const chain of queue){
    check();
    const symbol=chain[chain.length-1],remaining=2048-items.length;
    const edges=args.path&&chain.length===1?scoped.all(symbol,args.path,remaining+1):all.all(symbol,remaining+1);
    for(const edge of edges as CallRow[]){
      if(items.length===2048){partial=true;break}
      const next=reverse?edge.caller:edge.callee;
      items.push({...edge,depth:chain.length,...(chain.includes(next)?{cycle:true}:{})});
      if(chain.length<depth&&!seen.has(next)){seen.add(next);queue.push([...chain,next])}
    }
    if(partial)break;
  }
  return page(items.slice(args.offset??0),args,{direction:args.direction??'callees',depth,partial,analysis:'lexical'});
}

function includeResolver(db: DatabaseSync,profile?:AnalysisProfile){
  const exists=db.prepare('SELECT 1 FROM files WHERE path=?');
  const cache=new Map<string,string|null>();
  return (from:string,target:string,angled:boolean):string|null=>{
    const key=path.dirname(from)+'\0'+(angled?'<':'"')+target;
    const cached=cache.get(key);
    if(cached!==undefined)return cached;
    for(const candidate of includeCandidates(from,target,profile,angled)){
      if(exists.get(candidate)){cache.set(key,candidate);return candidate}
    }
    cache.set(key,null);
    return null;
  };
}

function includeGraph({db,page,check}: AnalysisContext,args: Args<'get_include_tree'>){
  const resolve=includeResolver(db,args.profile);
  const children=db.prepare('SELECT t.target,t.line,t.angled FROM deps t JOIN files f ON f.id=t.file WHERE f.path=? ORDER BY t.line LIMIT ?');
  const queue=[[args.path]],seen=new Set([args.path]);
  const items:Array<IncludeRow & {path:string; resolved:string|null; depth:number; cycle?:boolean}>=[];
  const depth=args.depth??3;
  let partial=false;
  for(const chain of queue){
    check();
    const from=chain[chain.length-1];
    for(const {target,line,angled} of children.all(from,2049-items.length) as (IncludeRow & {angled:number})[]){
      if(items.length>=2048){partial=true;break}
      const resolved=resolve(from,target,!!angled);
      items.push({path:from,line,target,resolved,depth:chain.length,...(resolved!==null&&chain.includes(resolved)?{cycle:true}:{})});
      if(resolved&&chain.length<depth&&!seen.has(resolved)){seen.add(resolved);queue.push([...chain,resolved])}
    }
    if(partial)break;
  }
  return page(items.slice(args.offset??0),args,{depth,partial,analysis:'indexed includes'});
}

// Re-read pinned source files rather than passing project paths to clangd.
async function sources({db,file,check}: AnalysisContext,main:string,profile?:AnalysisProfile){
  const files=new Map<string,SourceUnit>(),queue=new Set([main]);
  const resolve=includeResolver(db,profile);
  // Keep the main file and its local headers within the runtime's memory
  // budget. The main file must never silently disappear from the analysis.
  let remaining=Math.floor(getHeapStatistics().total_available_size/16);
  let partial=false,edges=0;
  for(const name of queue){
    check();
    const src=await file(name).catch(()=>null);
    if(!src){if(name===main)throw Error(unavailable);partial=true;continue}
    if(name!==main&&src.bytes>remaining){partial=true;continue}
    remaining-=src.bytes;
    const includes=[];
    for(const {line,path:target,angled} of parseSource(src.text).includes){
      const resolved=++edges<=2048?resolve(name,target,angled):null;
      if(resolved)queue.add(resolved);
      if(!resolved||!queue.has(resolved))partial=true;
      includes.push({line,resolved});
    }
    files.set(name,{text:src.text,includes});
  }
  return {files,partial};
}

async function macroList({db,file,check,page}: AnalysisContext,args: Args<'get_macros'>){
  const query=db.prepare("SELECT f.path,t.name,t.line FROM symbols t JOIN files f ON f.id=t.file WHERE t.kind='macro'"+
    (args.symbol?' AND t.name=?':'')+(args.path?' AND f.path=?':'')+' ORDER BY f.path,t.line LIMIT ? OFFSET ?');
  const rows=query.all(...(args.symbol?[args.symbol]:[]),...(args.path?[args.path]:[]),(args.limit??30)+1,args.offset??0);
  let previous:string|undefined,defined=new Map<number,Define>();
  const items=[];
  for(const row of rows as MacroRow[]){
    check();
    if(previous!==row.path){
      const src=await file(row.path);
      defined=new Map(directives(src.text).filter(d=>d.op==='define').map(d=>[d.line,d]));
      previous=row.path;
    }
    const macro=defined.get(row.line);
    if(!macro||macro.name!==row.name)return {error:'Определение изменилось. Обнови индекс через project_summary с refresh.'};
    const body=macro.body.slice(0,2000);
    items.push({...row,end:macro.end,parameters:macro.params?.slice(0,64).map(p=>p.slice(0,128))??null,body,
      truncated:body.length!==macro.body.length||(macro.params?.length??0)>64});
  }
  return page(items,args);
}

async function expandMacro(ctx: AnalysisContext,args: Args<'expand_macro'>){
  const rows=ctx.db.prepare("SELECT f.path,s.line,s.name FROM symbols s JOIN files f ON f.id=s.file WHERE s.kind='macro' AND s.name=?"+
    (args.path?' AND f.path=?':'')+(args.line?' AND s.line=?':'')+' ORDER BY f.path,s.line LIMIT 11')
    .all(args.symbol,...(args.path?[args.path]:[]),...(args.line?[args.line]:[])) as MacroRow[];
  if(rows.length!==1)return {matches:rows.slice(0,10),hint:rows.length?'Уточни path и line.':'Нет такого макроса в индексе.'};
  const {path:main,line,name}=rows[0];
  const {files,partial}=await sources(ctx,main,args.profile);
  const current=directives(files.get(main)!.text).find((row):row is Define=>row.op==='define'&&row.line===line&&row.name===name);
  if(!current)return {error:'Определение изменилось. Обнови индекс.'};
  const config=await kernelConfig(ctx,args.config,args.profile);
  const {macros,unresolved}=preprocess(files,main,config.vars);
  macros.set(name,current);
  const input=name+(current.params?'('+(args.arguments??[]).join(', ')+')':'');
  if(!current.params&&args.arguments?.length)return {error:'У этого макроса нет параметров.'};
  try{
    const text=expand(input,macros);
    if(Buffer.byteLength(JSON.stringify(text))>20000)return {error:'Результат подстановки слишком большой.'};
    return {path:main,line,name,text,analysis:'local macros',partial:partial||unresolved>0,config:config.available};
  }catch{return {error:'Проверь параметры или глубину подстановки макроса.'}}
}

function coordinates(text: string,positions: IdentifierToken[]){
  let from=0,start=0;
  return positions.map(t=>{
    for(;from<t.position;from++)if(text[from]==='\n')start=from+1;
    return {...t,column:t.position-start+1};
  });
}
async function structUsage({db,check,file,page}: AnalysisContext,args: Args<'get_struct_usage'>){
  const candidates=db.prepare('SELECT DISTINCT f.path FROM uses t JOIN files f ON f.id=t.file WHERE t.name=?'+
    (args.path?' AND f.path=?':'')+' ORDER BY f.path').all(args.field??args.symbol!,...(args.path?[args.path]:[])) as {path:string}[];
  const items=[];
  const deadline=performance.now()+90000;
  let skip=args.offset??0,partial=false;
  outer:for(const {path} of candidates){
    check();
    const src=await file(path).catch(()=>null);
    if(!src){partial=true;continue}
    if(performance.now()>=deadline){partial=true;break}
    const {text}=src;
    const tokens=coordinates(text,identifierTokens(text));
    const variables=new Set<string>();
    for(let i=0;i<tokens.length;i++){
      const token=tokens[i],prev=tokens[i-1];
      if(args.symbol&&prev?.value===args.symbol&&/^[\s*&]+$/.test(text.slice(prev.position+prev.value.length,token.position)))
        variables.add(token.value);
      if(args.field&&token.value!==args.field)continue;
      const prefix=text.slice(Math.max(0,token.position-256),token.position);
      const m=/(\.|->)\s*$/.exec(prefix);
      if(!m)continue;
      const owner=/([a-zA-Z_$][\w$]*)\s*$/.exec(prefix.slice(0,m.index))?.[1]??null;
      if(args.symbol&&(owner===null||!variables.has(owner)))continue;
      if(skip){skip--;continue}
      items.push({path,line:token.line,column:token.column,owner,operator:m[1],field:token.value});
      if(items.length>(args.limit??30))break outer;
    }
  }
  return page(items,args,{analysis:'lexical',partial});
}

function positionFor(text: string,args: Args<'get_type'>){
  const lines=text.split('\n');
  if(args.column){
    const {column,line}=args;
    if(!line||!lines[line-1]||column>lines[line-1].length)return {error:'Позиция вне исходника.'};
    if(args.symbol&&!coordinates(text,identifierTokens(text)).some(t=>t.value===args.symbol&&t.line===line&&
      column>=t.column&&column<t.column+t.value.length))return {error:'Позиция не совпадает с именем.'};
    return {position:{line:line-1,character:column-1}};
  }
  const matches=coordinates(text,identifierTokens(text).filter(t=>t.value===args.symbol&&(!args.line||t.line===args.line)));
  if(matches.length!==1)return {matches:matches.slice(0,12).map(({line,column})=>({line,column})),
    hint:matches.length?'Уточни строку и столбец.':'Идентификатор не найден.'};
  return {position:{line:matches[0].line-1,character:matches[0].column-1}};
}

async function analyze(ctx: AnalysisContext,{name,args}: AnalysisRequest){
  const {page}=ctx;
  const settings=name==='analysis_profile'?args:'profile' in args?args.profile:undefined;
  for(const dir of settings?.include_paths??[]){
    ctx.check();
    await ctx.directory(dir,async entry=>{if(!entry.dir)throw Error(unavailable)});
  }
  switch(name){
  case 'analysis_profile':return {profile:args,scope:'request',hint:'Передай profile в следующую команду анализа.'};
  case 'get_reverse_includes':
  case 'get_affected_files':return impact(ctx,args,includeResolver(ctx.db,args.profile),name==='get_reverse_includes');
  case 'find_implementations':return implementations(ctx,args);
  case 'find_unused':if(!args.path)return unusedCandidates(ctx,args);break;
  case 'get_macros':return macroList(ctx,args);
  case 'expand_macro':return expandMacro(ctx,args);
  case 'get_call_graph':return callGraph(ctx,args);
  case 'get_include_tree':return includeGraph(ctx,args);
  case 'get_struct_usage':return structUsage(ctx,args);
  case 'get_config':{
    const config=await kernelConfig(ctx,args.path);
    if(!config.available)return {available:false,items:[],hint:'Проверь .config в выбранной папке.'};
    const rows=config.items.filter(row=>(!args.symbol||args.symbol===row.name)&&(!args.prefix||row.name.startsWith(args.prefix)));
    return page(rows.slice(args.offset??0),args,{available:true});
  }
  }
  if(!args.path)throw Error(unavailable);
  const profile:AnalysisProfile={...args.profile};
  if(name==='get_struct_layout'&&args.arch)profile.arch=args.arch;
  const {files,partial}=await sources(ctx,args.path,profile);
  const config=await kernelConfig(ctx,args.config,profile);
  ctx.check();
  if(name==='get_ifdefs'){
    const {items,unresolved}=preprocess(files,args.path,config.vars);
    return page(items.slice(args.offset??0),args,{analysis:'estimated',config:config.available,partial:partial||unresolved>0});
  }
  const cpp=profile.standard?profile.standard.includes('++'):/\.(?:cc|cpp|cxx|hpp|hh|hxx|ipp|C)$/.test(args.path);
  const language=args.language??(cpp?'cpp':'c');
  let position:Position|undefined;
  if(name==='get_type'){
    const where=positionFor(files.get(args.path)!.text,args);
    if(!where.position)return where;
    position=where.position;
  }
  const result=await clangd({main:args.path,language,files,config:config.vars,position,signal:ctx.signal,profile,
    unused:name==='find_unused',layout:name==='get_struct_layout'?args:undefined});
  ctx.check();
  if(!result.available)return result;
  const info={analysis:'clangd',available:true,language,config:config.available,
    partial:partial||result.unresolved>0||result.diagnostics.some(d=>d.code==='fatal_too_many_errors'),
    unresolved:result.unresolved,arch:profile.arch??'host',standard:profile.standard??(language==='cpp'?'gnu++17':'gnu11')};
  if(name==='get_struct_layout'){
    if(!result.layout)throw Error(unavailable);
    const {fields,partial,...layout}=result.layout;
    return page(fields,args,{...info,...layout,symbol:args.symbol,
      partial:info.partial||!!partial||result.diagnostics.some(d=>d.severity==='error')});
  }
  if(name==='diagnostics_diff')return diagnosticsDiff(ctx,args,result.diagnostics,info,config);
  if(name==='find_unused'){
    const text=files.get(args.path)!.text.split('\n');
    const warnings=result.diagnostics.filter(d=>d.code.startsWith('-Wunused')).map(d=>({
      ...d,path:args.path,analysis:'clangd',name:/^[A-Za-z_$][\w$]*/.exec(text[d.line-1]?.slice(d.column-1)??'')?.[0],
    }));
    // clangd can omit unused macros in the preamble. Check those against
    // project references separately, without presenting them as warnings.
    const reported=new Set(warnings.map(w=>w.line+':'+w.name));
    const macros=ctx.db.prepare("SELECT t.name,t.kind,t.line,f.path FROM symbols t JOIN files f ON t.file=f.id "+
      "WHERE f.path=? AND t.kind='macro' AND NOT EXISTS (SELECT 1 FROM uses u WHERE u.name=t.name "+
      "AND (u.file<>t.file OR u.line<>t.line OR u.occurrences>1)) ORDER BY t.line").all(args.path)
      .filter(m=>!reported.has(m.line+':'+m.name)).map(m=>({...m,analysis:'lexical'}));
    const items=[...warnings,...macros];
    return page(items.slice(args.offset??0),args,{...info,candidates:true,total:items.length,
      partial:info.partial||result.diagnostics.some(d=>d.severity==='error')});
  }
  if(name==='get_type'){
    const {line,character}=position!;
    return {...info,line:line+1,column:character+1,type:result.hover.match(/^Type: (.+)$/m)?.[1]??null,hover:result.hover};
  }
  return page(result.diagnostics.slice(args.offset??0),args,{...info,total:result.diagnostics.length});
}
export {analyze};
