'use strict';
const fs=require('node:fs/promises');
const {O_NOFOLLOW,O_RDONLY,O_NONBLOCK}=require('node:fs').constants;
const linux=require('node:os').type()==='Linux';
const {posix:path}=require('node:path');
const {relativeParts,readSource,maxSourceBytes}=require('./project.cjs');
const {parseSource,identifierTokens}=require('./c-outline.cjs');
const {directives,expand,preprocess}=require('./analysis-pp.cjs');
const {clangd}=require('./analysis-clangd.cjs');
const cFamily=/\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|inl|inc|ipp|s)$/i;
const unavailable='Файл недоступен. Проверь путь и обнови индекс проекта.';

// .config is not part of the source index and cannot be retrieved by read_source.
// Pin its parent just like any other project directory. Never return raw text.
async function kernelConfig(ctx,file='.config'){
  const vars=new Map(),items=[];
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
      return await readSource({stat,fd,anchor:linux?'/proc/self/fd/'+fd.fd:target});
    }finally{await fd.close()}
  }).catch(()=>null);
  if(data===null)return {available:false,vars,items};
  for(const [index,line] of data.split('\n').entries()){
    const entry=/^(CONFIG_[A-Za-z0-9_]{1,120})=(.*)$/.exec(line);
    const name=entry?.[1]||/^# (CONFIG_[A-Za-z0-9_]{1,120}) is not set$/.exec(line)?.[1];
    if(!name)continue;
    const value=entry?.[2]??'n';
    const hidden=/(?:PASSW(?:OR)?D|CREDENTIAL|TOKEN|SECRET|PRIVATE_KEY|AUTH_KEY)/i.test(name)||
      !/^(?:[ymn]|-?\d{1,20}|0[xX][a-fA-F0-9]{1,16})$/.test(value);
    items.push({name,line:index+1,value:hidden?null:value,...(hidden?{redacted:true}:{})});
    if(!hidden&&value!=='n')vars.set(name+(value==='m'?'_MODULE':''),value==='m'||value==='y'?'1':value);
  }
  return {available:true,vars,items};
}

function callGraph({db,check,page},args){
  const reverse=args.direction==='callers';
  const sql='SELECT f.path,c.caller,c.callee,c.line FROM calls c JOIN files f ON f.id=c.file WHERE c.'+
    (reverse?'callee':'caller')+'=?';
  const order=' ORDER BY f.path,c.line,c.caller,c.callee LIMIT ?';
  const all=db.prepare(sql+order),scoped=db.prepare(sql+' AND f.path=?'+order);
  const items=[],queue=[[args.symbol]],seen=new Set([args.symbol]);
  const depth=args.depth??3;
  let partial=false;
  for(const chain of queue){
    check();
    const symbol=chain.at(-1),remaining=2048-items.length;
    const edges=args.path&&chain.length===1?scoped.all(symbol,args.path,remaining+1):all.all(symbol,remaining+1);
    for(const edge of edges){
      if(items.length===2048){partial=true;break}
      const next=reverse?edge.caller:edge.callee;
      items.push({...edge,depth:chain.length,...(chain.includes(next)?{cycle:true}:{})});
      if(chain.length<depth&&!seen.has(next)){seen.add(next);queue.push([...chain,next])}
    }
    if(partial)break;
  }
  return page(items.slice(args.offset??0),args,{direction:args.direction??'callees',depth,partial,analysis:'lexical'});
}

function includeResolver(db){
  const exists=db.prepare('SELECT 1 FROM files WHERE path=?');
  const cache=new Map();
  return (from,target)=>{
    if(path.isAbsolute(target)||!cFamily.test(target))return null;
    const parent=path.dirname(from),key=parent+'\0'+target;
    if(cache.has(key))return cache.get(key);
    const dirs=[parent,'.'];
    for(let d=parent;;d=path.dirname(d)){
      dirs.push(path.join(d,'include'));
      if(d==='.')break;
    }
    for(const dir of new Set(dirs)){
      const candidate=path.join(dir,target);
      try{relativeParts(candidate)}catch{continue}
      if(exists.get(candidate)){cache.set(key,candidate);return candidate}
    }
    cache.set(key,null);
    return null;
  };
}

function includeGraph({db,page,check},args){
  const resolve=includeResolver(db);
  const children=db.prepare('SELECT t.target,t.line FROM deps t JOIN files f ON f.id=t.file WHERE f.path=? ORDER BY t.line LIMIT ?');
  const queue=[[args.path]],seen=new Set([args.path]),items=[];
  const depth=args.depth??3;
  let partial=false;
  for(const chain of queue){
    check();
    const from=chain.at(-1);
    for(const {target,line} of children.all(from,2049-items.length)){
      if(items.length>=2048){partial=true;break}
      const resolved=resolve(from,target);
      items.push({path:from,line,target,resolved,depth:chain.length,...(chain.includes(resolved)?{cycle:true}:{})});
      if(resolved&&chain.length<depth&&!seen.has(resolved)){seen.add(resolved);queue.push([...chain,resolved])}
    }
    if(partial)break;
  }
  return page(items.slice(args.offset??0),args,{depth,partial,analysis:'indexed includes'});
}

// Re-read pinned source files rather than passing project paths to clangd.
async function sources({db,file,check},main){
  const files=new Map(),queue=new Set([main]);
  const resolve=includeResolver(db);
  // Keep the main file and its local headers within the runtime's memory
  // budget. The main file must never silently disappear from the analysis.
  let remaining=Math.floor(require('node:v8').getHeapStatistics().total_available_size/16);
  let partial=false,edges=0;
  for(const name of queue){
    check();
    const src=await file(name).catch(()=>null);
    if(!src){if(name===main)throw Error(unavailable);partial=true;continue}
    if(name!==main&&src.bytes>remaining){partial=true;continue}
    remaining-=src.bytes;
    const includes=[];
    for(const {line,path:target} of parseSource(src.text).includes){
      const resolved=++edges<=2048?resolve(name,target):null;
      if(resolved)queue.add(resolved);
      if(!resolved||!queue.has(resolved))partial=true;
      includes.push({line,resolved});
    }
    files.set(name,{text:src.text,includes});
  }
  return {files,partial};
}

async function macroList({db,file,check,page},args){
  const query=db.prepare("SELECT f.path,t.name,t.line FROM symbols t JOIN files f ON f.id=t.file WHERE t.kind='macro'"+
    (args.symbol?' AND t.name=?':'')+(args.path?' AND f.path=?':'')+' ORDER BY f.path,t.line LIMIT ? OFFSET ?');
  const rows=query.all(...(args.symbol?[args.symbol]:[]),...(args.path?[args.path]:[]),(args.limit??30)+1,args.offset??0);
  let previous,defined;
  const items=[];
  for(const row of rows){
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
      truncated:body.length!==macro.body.length||macro.params?.length>64});
  }
  return page(items,args);
}

async function expandMacro(ctx,args){
  const rows=ctx.db.prepare("SELECT f.path,s.line,s.name FROM symbols s JOIN files f ON f.id=s.file WHERE s.kind='macro' AND s.name=?"+
    (args.path?' AND f.path=?':'')+(args.line?' AND s.line=?':'')+' ORDER BY f.path,s.line LIMIT 11')
    .all(args.symbol,...(args.path?[args.path]:[]),...(args.line?[args.line]:[]));
  if(rows.length!==1)return {matches:rows.slice(0,10),hint:rows.length?'Уточни path и line.':'Нет такого макроса в индексе.'};
  const {path:main,line,name}=rows[0];
  const {files,partial}=await sources(ctx,main);
  const current=directives(files.get(main).text).find(row=>row.op==='define'&&row.line===line&&row.name===name);
  if(!current)return {error:'Определение изменилось. Обнови индекс.'};
  const config=await kernelConfig(ctx,args.config);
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

function coordinates(text,positions){
  let from=0,start=0;
  return positions.map(t=>{
    for(;from<t.position;from++)if(text[from]==='\n')start=from+1;
    return {...t,column:t.position-start+1};
  });
}
async function structUsage({db,check,file,page},args){
  const candidates=db.prepare('SELECT DISTINCT f.path FROM uses t JOIN files f ON f.id=t.file WHERE t.name=?'+
    (args.path?' AND f.path=?':'')+' ORDER BY f.path').all(args.field??args.symbol,...(args.path?[args.path]:[]));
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
    const variables=new Set();
    for(let i=0;i<tokens.length;i++){
      const token=tokens[i],prev=tokens[i-1];
      if(args.symbol&&prev?.value===args.symbol&&/^[\s*&]+$/.test(text.slice(prev.position+prev.value.length,token.position)))
        variables.add(token.value);
      if(args.field&&token.value!==args.field)continue;
      const prefix=text.slice(Math.max(0,token.position-256),token.position);
      const m=/(\.|->)\s*$/.exec(prefix);
      if(!m)continue;
      const owner=/([a-zA-Z_$][\w$]*)\s*$/.exec(prefix.slice(0,m.index))?.[1]??null;
      if(args.symbol&&!variables.has(owner))continue;
      if(skip){skip--;continue}
      items.push({path,line:token.line,column:token.column,owner,operator:m[1],field:token.value});
      if(items.length>(args.limit??30))break outer;
    }
  }
  return page(items,args,{analysis:'lexical',partial});
}

function positionFor(text,args){
  const lines=text.split('\n');
  if(args.column){
    if(!lines[args.line-1]||args.column>lines[args.line-1].length)return {error:'Позиция вне исходника.'};
    if(args.symbol&&!coordinates(text,identifierTokens(text)).some(t=>t.value===args.symbol&&t.line===args.line&&
      args.column>=t.column&&args.column<t.column+t.value.length))return {error:'Позиция не совпадает с именем.'};
    return {position:{line:args.line-1,character:args.column-1}};
  }
  const matches=coordinates(text,identifierTokens(text).filter(t=>t.value===args.symbol&&(!args.line||t.line===args.line)));
  if(matches.length!==1)return {matches:matches.slice(0,12).map(({line,column})=>({line,column})),
    hint:matches.length?'Уточни строку и столбец.':'Идентификатор не найден.'};
  return {position:{line:matches[0].line-1,character:matches[0].column-1}};
}

async function analyze(ctx,name,args){
  const {page}=ctx;
  switch(name){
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
  const {files,partial}=await sources(ctx,args.path);
  const config=await kernelConfig(ctx,args.config);
  ctx.check();
  if(name==='get_ifdefs'){
    const {items,unresolved}=preprocess(files,args.path,config.vars);
    return page(items.slice(args.offset??0),args,{analysis:'estimated',config:config.available,partial:partial||unresolved>0});
  }
  const language=args.language??(/\.(?:cc|cpp|cxx|hpp|hh|hxx|ipp)$/.test(args.path)||args.path.endsWith('.C')?'cpp':'c');
  const where=name==='get_type'?positionFor(files.get(args.path).text,args):{};
  if(where.error||where.matches)return where;
  const result=await clangd({main:args.path,language,files,config:config.vars,position:where.position,signal:ctx.signal});
  if(!result.available)return result;
  const info={analysis:'clangd',available:true,language,config:config.available,
    partial:partial||result.unresolved>0,unresolved:result.unresolved};
  if(name==='get_type'){
    const {line,character}=where.position;
    return {...info,line:line+1,column:character+1,type:result.hover.match(/^Type: (.+)$/m)?.[1]??null,hover:result.hover};
  }
  return page(result.diagnostics.slice(args.offset??0),args,{...info,total:result.diagnostics.length});
}
module.exports={analyze};
