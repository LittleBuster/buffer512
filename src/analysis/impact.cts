import {getHeapStatistics} from 'node:v8';
import type {AnalysisContext,Args} from './analysis.cjs';
import {identifierTokens} from './c-outline.cjs';

interface Edge {path:string;line:number;target:string}
interface Impact extends Edge {via:'include'|'call';depth:number;caller?:string;cycle?:boolean}
type Resolve=(from:string,target:string,angled:boolean)=>string|null;
const limit=2048;

// Build the reverse map once per request. A basename match alone would mix
// SDK revisions and boards with identically named headers.
export function impact({db,page,check}:AnalysisContext,args:Args<'get_affected_files'>,
  resolve:Resolve,includesOnly:boolean){
  const reverse=new Map<string,Edge[]>();
  let partial=false,unresolved=0;
  if(args.path){
    let memory=Math.floor(Math.min(getHeapStatistics().total_available_size,process.availableMemory()||Infinity)/16);
    const query=db.prepare('SELECT f.path,t.target,t.line,t.angled FROM deps t JOIN files f ON f.id=t.file ORDER BY f.path,t.line');
    for(const entry of query.iterate()){
      check();
      const {angled,...row}=entry as unknown as Edge & {angled:number};
      memory-=512+(row.path.length+row.target.length)*4;
      if(memory<0){partial=true;break}
      const destination=resolve(row.path,row.target,!!angled);
      if(!destination){unresolved++;continue}
      const links=reverse.get(destination)??[];
      links.push(row);
      reverse.set(destination,links);
    }
  }
  const depth=args.depth??3;
  const items:Impact[]=[];
  const files=new Set<string>();
  if(args.path){
    const paths=[[args.path]];
    files.add(args.path);
    outer:for(const chain of paths){
      const target=chain.at(-1)!;
      for(const row of reverse.get(target)??[]){
        check();
        if(items.length===limit){partial=true;break outer}
        const visited=files.has(row.path);
        if(includesOnly||!visited)items.push({...row,via:'include',target,depth:chain.length,
          ...(chain.includes(row.path)?{cycle:true}:{})});
        if(!visited&&chain.length<depth)paths.push([...chain,row.path]);
        files.add(row.path);
      }
    }
  }
  if(!includesOnly){
    // Both traversals use breadth-first order. A direct caller can also
    // include the requested header transitively. Keep the shortest cause.
    const affected=new Map(items.map((item,index)=>[item.path,index]));
    const queue:Array<{symbol:string;level:number}>=[];
    const seen=new Set<string>();
    function enqueue(symbol:string,level:number){
      if(seen.has(symbol))return;
      if(queue.length>=limit){partial=true;return}
      seen.add(symbol);
      queue.push({symbol,level});
    }
    if(args.symbol)enqueue(args.symbol,1);
    else if(args.path){
      const functions=db.prepare('SELECT DISTINCT s.name FROM symbols s JOIN files f ON s.file=f.id '+
        "WHERE f.path=? AND s.kind IN ('function','prototype') ORDER BY s.name LIMIT ?");
      for(const row of functions.iterate(args.path,limit+1))enqueue(row.name as string,1);
    }
    const calls=db.prepare('SELECT f.path,c.line,c.caller FROM calls c JOIN files f ON c.file=f.id '+
      'WHERE c.callee=? ORDER BY f.path,c.line LIMIT ?');
    let budget=limit*4;
    outer:for(const {symbol,level} of queue){
      check();
      for(const row of calls.iterate(symbol,budget+1)){
        if(--budget<0||items.length===limit){partial=true;break outer}
        const {path,line,caller}=row as unknown as {path:string;line:number;caller:string};
        const existing=affected.get(path);
        if(path!==args.path&&(existing===undefined||level<items[existing].depth)){
          const item:Impact={path,line,via:'call',depth:level,caller,target:symbol};
          if(existing!==undefined)items[existing]=item;
          else{affected.set(path,items.length);items.push(item)}
        }
        if(level<depth)enqueue(caller,level+1);
      }
    }
    items.sort((a,b)=>a.depth-b.depth);
  }
  return page(items.slice(args.offset??0),args,{depth,partial,unresolved,total:items.length,analysis:'lexical'});
}

interface Implementation {path:string;line:number;kind:string;implementation:string;signature?:string;slot?:string}

// Inspect the lexer stream rather than fragments of the surrounding text.
// In particular, comments, examples in literals and preprocessor directives
// cannot start a declaration. Wait for the opening brace before reporting it.
function classMatches(text:string,symbol:string){
  const derived=new Map<number,string>();
  let state:'idle'|'name'|'colon'|'bases'='idle';
  let name='',previous='',match=-1,nesting=0,base=-1;
  const tokens=identifierTokens(text,(value,_line,position)=>{
    const before=previous;
    previous=value;
    if((value==='class'||value==='struct')&&before!=='enum'){
      state='name';
      return;
    }
    if(state==='name'){
      name=value;
      state=/^[A-Za-z_$][\w$]*$/.test(value)?'colon':'idle';
    }else if(state==='colon'){
      if(value==='final')return;
      state=value===':'?'bases':'idle';
      match=-1;
      base=-1;
      nesting=0;
    }else if(state==='bases'){
      // Only a base name counts. Ignore namespace qualifiers and template
      // arguments, e.g. Device in Device::Other or Wrapper<Device>.
      if(!nesting&&(value===','||value==='{')){
        if(base>=0)match=base;
        base=-1;
      }
      if(value==='{'){
        if(match>=0)derived.set(match,name);
        state='idle';
      }else if(value===';'||value==='}'||value==='='||value==='('||value===')')state='idle';
      else if(value==='<')nesting++;
      else if(value==='>')nesting--;
      else if(!nesting&&value===':')base=-1;
      else if(!nesting&&value===symbol)base=position;
    }
  });
  return {tokens,derived};
}

export async function implementations({db,check,page,file}:AnalysisContext,args:Args<'find_implementations'>){
  const items:Implementation[]=[];
  let skip=args.offset??0,partial=false;
  function collect(row:Implementation){
    if(skip){skip--;return false}
    items.push(row);
    return items.length>(args.limit??30);
  }
  const {symbol,path}=args;
  const suffix=(path?' AND f.path=?':'')+' ORDER BY f.path,t.line';
  const params=path?[symbol,path]:[symbol];
  const direct=db.prepare('SELECT f.path,t.line,t.kind,t.signature FROM symbols t JOIN files f ON f.id=t.file '+
    "WHERE t.name=? AND t.kind='function'"+suffix);
  const candidates=db.prepare('SELECT DISTINCT f.path FROM uses t JOIN files f ON f.id=t.file WHERE t.name=?'+
    (path?' AND f.path=?':'')+' ORDER BY f.path');
  const finish=()=>page(items,args,{analysis:'lexical',partial});
  for(const entry of direct.iterate(...params)){
    check();
    const row=entry as unknown as Omit<Implementation,'implementation'>;
    if(collect({...row,implementation:symbol}))return finish();
  }
  // Match exact tokens rather than raw line text, so quoted examples and
  // comments cannot produce a binding. Only recognize simple RHS names.
  const deadline=performance.now()+30000;
  for(const entry of candidates.all(...params)){
    check();
    if(performance.now()>deadline){partial=true;break}
    const path=entry.path as string;
    const source=await file(path).catch(()=>null);
    if(!source){partial=true;continue}
    const {text}=source;
    const {tokens,derived}=classMatches(text,symbol);
    for(let i=0;i<tokens.length;i++){
      const token=tokens[i],next=tokens[i+1];
      const implementation=derived.get(token.position);
      if(implementation&&collect({kind:'derived',path,line:token.line,implementation}))return finish();
      if(!next)continue;
      const after=token.position+token.value.length;
      if(token.value!==symbol&&next.value!==symbol&&!/^\s*\)\s*\(/.test(text.slice(after,after+80)))continue;
      const rhs=text.slice(after,Math.min(text.length,after+600));
      const pointer=/^\s*\)\s*\([^;{}=]*\)\s*=\s*&?\s*([A-Za-z_]\w*)\s*[,;}]/.exec(rhs);
      const pos=pointer?after+pointer[0].lastIndexOf(pointer[1]):next.position;
      let j=i+1;
      while(j<tokens.length&&tokens[j].position<pos)j++;
      const target=tokens[j];
      if(!target||target.position!==pos||target.value==='NULL'||target.value==='nullptr'||
        (token.value!==symbol&&target.value!==symbol))continue;
      if(!pointer&&(!/^\s*=\s*&?\s*$/.test(text.slice(after,target.position))||
        !/^\s*[,;}]/.test(text.slice(target.position+target.value.length))))continue;
      if(collect({kind:'binding',slot:token.value,implementation:target.value,path,line:token.line}))return finish();
    }
  }
  return finish();
}

export function unusedCandidates({db,page,check}:AnalysisContext,args:Args<'find_unused'>){
  // The lexical index stores one reference per line, including declarations.
  // Keep the result explicitly tentative for macros and externally used APIs.
  const query=db.prepare('SELECT f.path,t.name,t.kind,t.line FROM symbols t JOIN files f ON f.id=t.file '+
    "WHERE t.kind IN ('function','macro','constant') AND t.name<>'main' "+
    'AND NOT EXISTS (SELECT 1 FROM uses u WHERE u.name=t.name AND (u.file<>t.file OR u.line<>t.line OR u.occurrences>1)) '+
    'ORDER BY f.path,t.line,t.name LIMIT ? OFFSET ?');
  check();
  return page(query.all((args.limit??30)+1,args.offset??0),args,
    {analysis:'lexical',candidates:true,partial:!!db.prepare('SELECT 1 FROM text_only LIMIT 1').get(),
      hint:'Для проверки локальных переменных через clangd укажи path. Проверь внешние вызовы и зависимости перед удалением.'});
}
