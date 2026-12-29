// Local Linux index. SQLite stores names, signatures, positions and change
// metadata. A function body is re-read through a pinned file on each request.
import fs from 'node:fs/promises';
import {join,basename} from 'node:path';
import {homedir} from 'node:os';
import {createHash} from 'node:crypto';
import type {DatabaseSync,SQLInputValue} from 'node:sqlite';
import {setTimeout as pause,setImmediate as yieldToIO} from 'node:timers/promises';
import {openEntry,readSource,relativeParts,isSource,maxSourceBytes,type ProjectEntry} from './project.cjs';
import {projectIdentity} from '../edits/project-change.cjs';
import {parseSource} from '../analysis/c-outline.cjs';
import {parseIndex,type IndexRequest} from './index-tools.cjs';
import {searchRegex} from './regex-search.cjs';
import {isAnalysis,parseAnalysis} from '../analysis/analysis-tools.cjs';
import {analyze} from '../analysis/analysis.cjs';
import type {IndexStatus as UiIndexStatus} from '../shared/ui-types';

import type {ErrorSink} from '../shared/exchange-log.cjs';

export interface ProjectOptions {rootId:string; signal?:AbortSignal; home?:string; onError?:ErrorSink}
interface Counts {files:number; functions:number; structs:number; macros:number}
// The local database always has these counts. Across IPC an unavailable counter can be null.
export interface IndexStatus extends UiIndexStatus {
  rate:number;
  skipped:number;
  revision:number;
}
export interface SourceFile {text:string; bytes:number; mtime:number; sha256:string}
type SymbolRow = {path:string; kind:string; line:number; end:number; signature:string};
type StoredFile = {id:number; stamp:string; sha:string};
type FilePaths = ReadonlySet<string>|null|undefined;
interface PageOptions {offset?:number; limit?:number}
type Visitor = (entry:ProjectEntry,path:string)=>Promise<void>;
export type Page = typeof page;
export type ProjectIndex = ReturnType<typeof createIndex>;

const digest=(text: string)=>createHash('sha256').update(text).digest('hex');
const maxReply=24000;
const size=(value: unknown)=>Buffer.byteLength(JSON.stringify(value));
const cFamily=/\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|inl|inc|ipp|s)$/i;
const unavailable='Путь или индекс недоступен. Проверь выбранную папку.';
function databaseName(root: string,id: string){
  const prefix=Array.from(basename(root).replace(/[^\p{L}\p{N}_.-]+/gu,'_')).slice(0,44).join('');
  return prefix+'-'+digest(JSON.stringify([root,id])).slice(0,20)+'.sqlite';
}
async function database(root: string,id: string,home: string){
  const {DatabaseSync}:typeof import('node:sqlite')=require('node:sqlite');
  let dir=home;
  for(const name of ['.cache','buffer512','indexes']){
    dir=join(dir,name);
    try{await fs.mkdir(dir,{mode:0o700})}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
    const st=await fs.lstat(dir);
    if(!st.isDirectory()||st.uid!==process.geteuid?.()||st.mode&(name==='.cache'?0o022:0o077))throw Error(unavailable);
  }
  const file=join(dir,databaseName(root,id));
  try{const fd=await fs.open(file,'wx',0o600);await fd.close()}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
  for(const suffix of ['','-journal','-wal','-shm']){
    const st=await fs.lstat(file+suffix).catch(e=>{if(e.code!=='ENOENT')throw e});
    if(st&&(!st.isFile()||st.nlink!==1||st.uid!==process.geteuid?.()||st.mode&0o077))throw Error(unavailable);
  }
  const db=new DatabaseSync(file,{allowExtension:false});
  try{
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000; PRAGMA temp_store=MEMORY;');
    db.exec([
      'CREATE TABLE IF NOT EXISTS meta(revision INTEGER NOT NULL)',
      'INSERT INTO meta SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM meta)',
      'CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY,path TEXT UNIQUE,stamp TEXT,bytes INTEGER,sha TEXT)',
      'CREATE TABLE IF NOT EXISTS text_only(file INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE)',
      'CREATE TABLE IF NOT EXISTS changes(revision INTEGER,path TEXT,kind TEXT)',
      'CREATE INDEX IF NOT EXISTS change_order ON changes(revision,path)'
    ].join(';'));
    for(const [table,fields,key] of [
      ['symbols','name TEXT,kind TEXT,line INTEGER,end INTEGER,signature TEXT','name'],
      ['calls','caller TEXT,callee TEXT,line INTEGER','caller'],
      ['deps','target TEXT,line INTEGER,angled INTEGER NOT NULL DEFAULT 0','target'],
      ['uses','name TEXT,line INTEGER,occurrences INTEGER NOT NULL DEFAULT 1','name']
    ]){
      db.exec('CREATE TABLE IF NOT EXISTS '+table+'(file INTEGER REFERENCES files(id) ON DELETE CASCADE,'+fields+');'+
        'CREATE INDEX IF NOT EXISTS '+table+'_file ON '+table+'(file);'+
        'CREATE INDEX IF NOT EXISTS '+table+'_key ON '+table+'('+key+');');
    }
    db.exec('CREATE INDEX IF NOT EXISTS called ON calls(callee)');
    return db;
  }catch(e){db.close();throw e}
}

async function withPath<T>(root: string,path: string,fn: (node: ProjectEntry)=>Promise<T>){
  const parts=relativeParts(path);
  const stack=[];
  try{
    let node=await openEntry(null,root);
    stack.push(node);
    for(const part of parts){
      if(!node.dir)throw Error(unavailable);
      node=await openEntry(node,part);
      stack.push(node);
    }
    return await fn(node);
  }finally{for(const entry of stack.reverse())await entry.fd.close()}
}
async function currentFile(root: string,path: string): Promise<SourceFile>{
  return withPath(root,path,async node=>{
    if(node.dir)throw Error(unavailable);
    const text=await readSource(node);
    return {text,bytes:node.stat.size,mtime:Math.trunc(node.stat.mtimeMs),sha256:digest(text)};
  });
}
function stamp({stat:s}: ProjectEntry){
  return [s.dev,s.ino,s.ctimeMs,s.mtimeMs,s.size].join('/');
}
function page<T,Extra extends object=object>(items: readonly T[],args: PageOptions,extra?: Extra){
  const offset=args.offset??0,limit=args.limit??30;
  let bytes=size(extra??{}),taken:T[]=[];
  for(const item of items){
    bytes+=size(item)+1;
    if(bytes>maxReply||taken.length===limit)break;
    taken.push(item);
  }
  const more=taken.length<items.length;
  if(!taken.length&&more)return {error:'Слишком большая строка для передачи.'};
  return {...extra,items:taken,...(more?{nextOffset:offset+taken.length}:{})};
}
// Count physical lines in a single pass without allocating an array of
// every line. A callback can stop early, e.g. after collecting a search page.
function scanLines(text: string,visit?: (line:number,from:number,to:number)=>boolean|void){
  let number=0;
  for(let from=0;from<text.length;){
    const newline=text.indexOf('\n',from);
    const to=newline<0?text.length:newline;
    number++;
    if(visit?.(number,from,to)===false)break;
    from=to+1;
  }
  return number;
}
function sourceRange(src: SourceFile,path: string,start: number,end: number,definition?: SymbolRow){
  const rows:string[]=[];
  let remaining=maxReply-2; // JSON string quotes
  const lines=scanLines(src.text,(number,from,to)=>{
    if(number!==start+rows.length||number>end||to-from>remaining)return;
    const line=src.text.slice(from,to);
    const cost=size(line)-2+(rows.length?2:0); // escaped LF between lines
    if(cost<=remaining){rows.push(line);remaining-=cost}
  });
  const result={path,sha256:src.sha256,start,lines};
  if(!rows.length&&start<=lines)return {...result,error:'Строка длиннее лимита ответа.'};
  const stop=start+rows.length-1;
  const chunk={...result,end:stop,text:rows.join('\n')};
  if(stop<Math.min(lines,definition?.end??lines)){
    if(definition)return {...chunk,nextOffset:stop-definition.line+1};
    return {...chunk,nextLine:stop+1};
  }
  return chunk;
}

function sourceRanges(src:SourceFile,{path,ranges}:Extract<IndexRequest,{name:'read_ranges'}>['args']){
  // Resolve overlapping and out-of-order ranges against the same snapshot.
  const wanted=new Set<number>(),selected=new Map<number,string>();
  for(const {start_line,end_line} of ranges)for(let i=start_line;i<=end_line;i++)wanted.add(i);
  let remaining=maxReply;
  const lines=scanLines(src.text,(n,from,to)=>{
    if(!wanted.has(n)||remaining<0)return;
    remaining-=to-from;
    if(remaining>=0)selected.set(n,src.text.slice(from,to));
  });
  const meta={path,sha256:src.sha256,lines};
  if(ranges.some(r=>r.end_line>lines))return {...meta,error:'Диапазон выходит за конец файла.'};
  const tooLarge={...meta,error:'Диапазоны не помещаются в ответ. Запроси меньше строк.'};
  if(remaining<0)return tooLarge;
  const result:{start:number;end:number;text:string}[]=[];
  let bytes=size(meta);
  for(const {start_line:start,end_line:end} of ranges){
    const parts=[];
    for(let i=start;i<=end;i++)parts.push(selected.get(i)!);
    const part={start,end,text:parts.join('\n')};
    bytes+=size(part)+1;
    if(bytes>maxReply)return tooLarge;
    result.push(part);
  }
  return {...meta,ranges:result};
}

function createIndex(root: string,{rootId,signal,home=homedir(),onError}: ProjectOptions){
  let db:DatabaseSync|undefined,revision=0,reported=0,skipped=0,processed=0,failed=false,closed=false;
  let building:Promise<void>|undefined,counts:Counts|undefined;
  let phase:IndexStatus['phase']='counting',total:number|null=null,started=0,indexing:number|null=null,finished:number|null=null;
  const check=()=>{signal?.throwIfAborted();if(closed)throw Error(unavailable)};
  // The UI can poll even during a transaction. Only expose committed totals,
  // never access SQLite from this synchronous snapshot.
  function status(): IndexStatus{
    const now=finished??performance.now();
    const rate=indexing!==null&&now>indexing?processed*1000/(now-indexing):0;
    const eta=phase==='ready'?0:phase==='indexing'&&rate>0&&total!==null&&processed<total?
      Math.ceil((total-processed)/rate):null;
    return {phase,processed,total,rate:Math.round(rate*100)/100,eta,elapsed:Math.floor((now-started)/1000),
      files:counts?.files??null,functions:counts?.functions??null,structs:counts?.structs??null,
      macros:counts?.macros??null,skipped,revision};
  }
  async function checkRoot(){
    check();
    if(await projectIdentity(root)!==rootId)throw Error(unavailable);
    check();
  }
  async function walk(dir: ProjectEntry,prefix: string,depth: number,visit?: Visitor): Promise<void>{
    const entries=await fs.opendir(dir.anchor);
    for await(const entry of entries){
      check();
      if(!entry.isDirectory()&&(!entry.isFile()||!isSource(entry.name)))continue;
      const path=prefix+entry.name;
      try{relativeParts(path)}catch{continue}
      if(depth>=32){if(visit)skipped++;continue}
      // Count metadata only, relative to a pinned directory. Never follow
      // links or keep a list of candidates. Revalidate each entry on use.
      if(!visit&&entry.isFile()){
        const st=await fs.lstat(join(dir.anchor,entry.name)).catch(()=>null);
        if(st?.isFile()&&st.nlink===1&&st.dev===dir.stat.dev&&st.size<=maxSourceBytes)processed++;
        continue;
      }
      const node=await openEntry(dir,entry.name).catch(()=>null);
      if(!node){if(visit)skipped++;continue}
      try{
        if(node.dir)await walk(node,path+'/',depth+1,visit);
        else if(visit){
          await visit(node,path);
          if(node.stat.size<=maxSourceBytes){
            processed++;
            // Files can appear or disappear between the two traversals.
            if(total===null||processed>total)total=processed;
          }
        }
      }finally{await node.fd.close()}
    }
  }
  async function scan(paths: FilePaths){
    started=performance.now();
    finished=indexing=null;
    phase=paths?'indexing':'counting';
    total=paths?.size??null;
    processed=0;
    if(!paths)skipped=0;
    await checkRoot();
    db??=await database(root,rootId,home);
    check();
    if(!paths){
      await withPath(root,'.',node=>walk(node,'',0));
      await checkRoot();
      total=processed;
      processed=0;
    }
    phase='indexing';
    indexing=performance.now();
    db.exec('BEGIN IMMEDIATE');
    try{await apply(db,paths)}catch(e){db.exec('ROLLBACK');throw e}
  }
  async function apply(db: DatabaseSync,paths: FilePaths){
    // Older indexes lost the spelling of includes and coalesced references
    // on a line. Reparse once in this transaction without inventing edits.
    const oldDeps=!db.prepare('PRAGMA table_info(deps)').all().some(col=>col.name==='angled');
    const oldUses=!db.prepare('PRAGMA table_info(uses)').all().some(col=>col.name==='occurrences');
    if(oldDeps)db.exec('ALTER TABLE deps ADD COLUMN angled INTEGER NOT NULL DEFAULT 0');
    if(oldUses)db.exec('ALTER TABLE uses ADD COLUMN occurrences INTEGER NOT NULL DEFAULT 1');
    const rebuild=oldDeps||oldUses;
    if(rebuild)paths=null;
    const before=Number(db.prepare('SELECT revision FROM meta').get()!.revision);
    const next=before+1;
    let changed=!before;
    if(!revision)reported=before;
    const missing=new Set<string>();
    if(!paths)for(const {path} of db.prepare('SELECT path FROM files').iterate())missing.add(String(path));
    const find=db.prepare('SELECT id,stamp,sha FROM files WHERE path=?');
    const drop=db.prepare('DELETE FROM files WHERE path=?');
    const update=db.prepare('UPDATE files SET stamp=?,bytes=? WHERE path=?');
    const insert=db.prepare('INSERT INTO files(path,stamp,bytes,sha) VALUES (?,?,?,?)');
    const textOnly=db.prepare('INSERT INTO text_only(file) VALUES (?)');
    const sym=db.prepare('INSERT INTO symbols VALUES (?,?,?,?,?,?)');
    const call=db.prepare('INSERT INTO calls VALUES (?,?,?,?)');
    const dep=db.prepare('INSERT INTO deps VALUES (?,?,?,?)');
    const ref=db.prepare('INSERT INTO uses VALUES (?,?,?,?)');
    const change=db.prepare('INSERT INTO changes VALUES (?,?,?)');
    // Reuse committed totals on refresh and subtract only replaced/deleted
    // files. On startup include cached files without re-parsing their text.
    const reuse=counts&&revision===before;
    const pending:Counts=reuse&&counts?{...counts}:{files:0,functions:0,structs:0,macros:0};
    const symbols=db.prepare("SELECT count(*) FILTER(WHERE kind='function') functions,"+
      "count(*) FILTER(WHERE kind='struct') structs,count(*) FILTER(WHERE kind='macro') macros FROM symbols WHERE file=?");
    function cached(id: number,delta: 1|-1){
      const {functions,structs,macros}=symbols.get(id) as Omit<Counts,'files'>;
      pending.files+=delta;
      pending.functions+=delta*functions;
      pending.structs+=delta*structs;
      pending.macros+=delta*macros;
    }
    if(paths&&!reuse){
      // Another session may have committed between our passes.
      for(const row of db.prepare('SELECT id FROM files').iterate())cached(Number(row.id),1);
    }
    const adjust=paths||reuse;
    function record(path: string,kind: 'modified'|'added'|'deleted'){
      changed=true;
      if(before)change.run(next,path,kind);
    }
    async function add(node: ProjectEntry,path: string){
      check();
      if(node.stat.size>maxSourceBytes){skipped++;return}
      const file=find.get(path) as StoredFile|undefined;
      const mark=stamp(node);
      if(!rebuild&&file?.stamp===mark){missing.delete(path);if(!adjust)cached(file.id,1);return}
      let data,outline;
      try{data=await readSource(node)}catch{skipped++;return}
      check();
      const sha=digest(data);
      missing.delete(path);
      if(!rebuild&&file?.sha===sha){update.run(mark,node.stat.size,path);if(!adjust)cached(file.id,1);return}
      // Complex C sources can exceed the parser's available memory or
      // nesting depth. Keep them searchable, with no partial symbol data.
      if(cFamily.test(path)){
        try{outline=parseSource(data)}catch(e){if(!(e instanceof RangeError))throw e}
      }
      if(file){
        if(adjust)cached(file.id,-1);
        drop.run(path);
      }
      const id=insert.run(path,mark,node.stat.size,sha).lastInsertRowid;
      pending.files++;
      if(!outline&&cFamily.test(path))textOnly.run(id);
      if(outline){
        for(const s of outline.symbols){
          sym.run(id,s.name,s.kind,s.line,s.end,s.signature);
          if(s.kind==='function')pending.functions++;
          if(s.kind==='struct')pending.structs++;
          if(s.kind==='macro')pending.macros++;
        }
        for(const c of outline.calls)call.run(id,c.caller,c.callee,c.line);
        for(const h of outline.includes)dep.run(id,h.path,h.line,Number(h.angled));
        for(const r of outline.references)ref.run(id,r.name,r.line,r.occurrences);
      }
      if(file?.sha!==sha)record(path,file?'modified':'added');
    }
    if(paths){
      for(const path of paths){
        check();
        missing.add(path);
        let found=false;
        try{
          await withPath(root,path,async node=>{found=true;if(!node.dir)await add(node,path)});
        }catch(e){if(found)throw e}
        processed++;
      }
    }else await withPath(root,'.',node=>walk(node,'',0,add));
    phase='finalizing';
    total=processed;
    let removed=0;
    for(const path of missing){
      if(++removed%256===0){await yieldToIO();check()}
      if(adjust){
        const file=find.get(path) as StoredFile|undefined;
        if(file)cached(file.id,-1);
      }
      if(drop.run(path).changes)record(path,'deleted');
    }
    await checkRoot();
    if(changed){
      db.prepare('UPDATE meta SET revision=?').run(next);
      db.prepare('DELETE FROM changes WHERE revision<=?').run(next-100);
    }
    db.exec('COMMIT');
    counts=pending;
    revision=changed?next:before;
    if(!before)reported=revision;
  }
  function update(paths?: FilePaths){
    const previous=building;
    const task:Promise<void>=(async()=>{
      if(previous)await previous;
      try{await scan(!revision||failed?null:paths);failed=false;phase='ready'}
      catch(cause){
        failed=true;phase='error';
        if(!closed&&!signal?.aborted)onError?.({source:'mcp',action:'indexWatch',cause,
          current:processed,total:total??undefined,elapsedMs:Math.round(performance.now()-started)});
      }
      finished=performance.now();
    })().finally(()=>{if(task===building)building=undefined});
    building=task;
    return task;
  }
  update();

  function results(db: DatabaseSync,table: 'symbols'|'deps'|'calls'|'uses',columns: string,where: string,
    values: SQLInputValue[],args: PageOptions & {path?: string},order='f.path,t.line'){
    return db.prepare('SELECT f.path,'+columns+' FROM '+table+' t JOIN files f ON f.id=t.file WHERE '+where+
      (args.path?' AND f.path=?':'')+' ORDER BY '+order+' LIMIT ? OFFSET ?')
      .all(...values,...(args.path?[args.path]:[]),(args.limit??30)+1,args.offset??0);
  }
  // Indexed files can disappear or cease to be readable UTF-8 before a search.
  // Report only a count, never the underlying filesystem errors or paths.
  function searchFiles(){
    let unreadable=0;
    async function read(path:string){
      try{return (await currentFile(root,path)).text}
      catch{check();unreadable++;return null}
    }
    function summary(expired=false){
      if(!expired&&!unreadable)return;
      return {partial:true,skipped:unreadable,hint:[
        expired?'Время поиска истекло. Уточни каталог.':'',
        unreadable?'Не удалось прочитать часть файлов. Проверь доступ и обнови индекс.':''
      ].filter(Boolean).join(' ')};
    }
    return {read,summary};
  }
  async function search(db: DatabaseSync,args: Extract<IndexRequest,{name:'search_code'}>['args']){
    const base=args.path==='.'?'':args.path||'';
    const rows=db.prepare('SELECT path FROM files WHERE ? IS NULL OR path=? OR substr(path,1,length(?)+1)=?||\'/\' ORDER BY path')
      .all(base||null,base,base,base);
    // Scan one file at a time. Stop for a slow filesystem, not because
    // earlier files in path order happened to contain many bytes.
    const deadline=performance.now()+90000;
    let offset=args.offset??0;
    const items:{path:string;line:number;text:string}[]=[];
    const files=searchFiles();
    for(const {path} of rows as {path:string}[]){
      check();
      if(performance.now()>=deadline)return page(items,args,files.summary(true));
      const text=await files.read(path);
      if(text===null)continue;
      scanLines(text,(number,from,to)=>{
        const line=text.slice(from,to),col=line.indexOf(args.query);
        if(col<0)return;
        if(offset>0){offset--;return}
        items.push({path,line:number,text:line.slice(Math.max(0,col-80),col+300)});
        return items.length<=(args.limit??30);
      });
      if(items.length>(args.limit??30))break;
    }
    return page(items,args,files.summary());
  }
  async function answer(db: DatabaseSync,{name,args}: IndexRequest){
    const offset=('offset' in args?args.offset:undefined)??0,limit=('limit' in args?args.limit:undefined)??30;
    switch(name){
    case 'project_summary':{
      const totals=db.prepare('SELECT count(*) files,coalesce(sum(bytes),0) bytes FROM files').get();
      const {textOnly}=db.prepare('SELECT count(*) textOnly FROM text_only').get()!;
      const kinds=db.prepare('SELECT kind,count(*) count FROM symbols GROUP BY kind ORDER BY kind').all();
      const directories=db.prepare("SELECT CASE WHEN instr(path,'/')=0 THEN '.' ELSE substr(path,1,instr(path,'/')-1) END folder,count(*) files FROM files GROUP BY folder ORDER BY files DESC,folder LIMIT 20").all();
      return {project:basename(root),...totals,kinds,directories,skipped,textOnly,analysis:'C/C++ lexical',indexStatus:status()};
    }
    case 'project_tree':{
      const prefix=!args.path||args.path==='.'?'':args.path+'/';
      const rows=db.prepare("WITH sub AS (SELECT substr(path,length(?)+1) rest FROM files WHERE substr(path,1,length(?))=?) SELECT CASE WHEN instr(rest,'/') THEN substr(rest,1,instr(rest,'/')) ELSE rest END name, count(*) files FROM sub GROUP BY name ORDER BY name LIMIT ? OFFSET ?")
        .all(prefix,prefix,prefix,limit+1,offset);
      return page(rows,args,{path:args.path||'.'});
    }
    case 'file_info':
    case 'read_source':{
      const src=await currentFile(root,args.path);
      if(name==='file_info'){
        const {text,...meta}=src;
        const fallback=db.prepare('SELECT 1 FROM text_only t JOIN files f ON f.id=t.file WHERE f.path=? AND f.sha=?').get(args.path,src.sha256);
        return {path:args.path,...meta,lines:scanLines(text),...(fallback?{textOnly:true}:{})};
      }
      const start=args.start_line??1;
      return sourceRange(src,args.path,start,args.end_line??start+99);
    }
    case 'read_ranges':return sourceRanges(await currentFile(root,args.path),args);
    case 'search_code':return search(db,args);
    case 'search_regex':{
      const paths=db.prepare('SELECT path FROM files ORDER BY path').all() as {path:string}[];
      const files=searchFiles();
      const {items,partial}=await searchRegex(paths,args,files.read,check,signal);
      return page(items,args,files.summary(partial));
    }
    case 'file_outline':
    case 'find_definition':
      return page(results(db,'symbols','t.name,t.kind,t.signature,t.line,t.end',name==='file_outline'?'1':'t.name=?',
        name==='file_outline'?[]:[args.symbol],args),args);
    case 'get_dependencies':
      return page(results(db,'deps','t.target,t.line','1',[],args),args);
    case 'get_callers':
    case 'get_callees':
      return page(results(db,'calls','t.caller,t.callee,t.line',name==='get_callers'?'t.callee=?':'t.caller=?',[args.symbol],args),args);
    case 'get_references':
      return page(results(db,'uses','t.line','t.name=?',[args.symbol],args),args);
    case 'get_function':
    case 'get_struct':{
      const kind=name==='get_function'?"t.kind='function'":"t.kind IN ('struct','union','enum','typedef')";
      const matches=results(db,'symbols','t.kind,t.line,t.end,t.signature',
        't.name=? AND '+kind+(args.line?' AND t.line=?':''),
        args.line?[args.symbol,args.line]:[args.symbol],{path:args.path,limit:10}) as SymbolRow[];
      if(!matches.length)return {items:[],hint:'Нет определения. Проверь имя или обнови индекс.'};
      if(matches.length>1)return {matches:matches.slice(0,10),hint:'Уточни path и line или вызови find_definition.'};
      const definition=matches[0];
      const src=await currentFile(root,definition.path);
      if(src.sha256!==db.prepare('SELECT sha FROM files WHERE path=?').get(definition.path)?.sha){
        update(new Set([definition.path]));
        return {building:true,hint:'Файл изменён. Повтори запрос.'};
      }
      const start=definition.line+offset;
      if(start>definition.end)return {items:[]};
      return {...definition,...sourceRange(src,definition.path,start,Math.min(definition.end,start+(args.limit??100)-1),definition)};
    }
    case 'get_changes':{
      const since=args.since??reported;
      const rows=db.prepare('SELECT revision,path,kind FROM changes WHERE revision>? ORDER BY revision,path LIMIT ? OFFSET ?')
        .all(since,limit+1,offset);
      const result=page(rows,args,{since,truncatedHistory:since<revision-100});
      if(args.since===undefined&&!('nextOffset' in result))reported=revision;
      return result;
    }
    default:throw Error(unavailable);
    }
  }
  let refreshPending=false;
  async function query(name: string,input: unknown={}){
    const request=isAnalysis(name)
      ? {analysis:true as const,command:parseAnalysis(name,input)}
      : {analysis:false as const,command:parseIndex(name,input)};
    await checkRoot();
    const {name:action,args}=request.command;
    const refresh=(action==='get_changes'&&!args.offset)||(action==='project_summary'&&args.refresh);
    if(refresh&&!refreshPending){
      if(!building)update();
      refreshPending=true;
    }
    const currentBuild=building;
    if(currentBuild){
      const abort=new AbortController();
      try{await Promise.race([currentBuild,pause(1000,null,{signal:abort.signal})])}finally{abort.abort()}
      if(building)return {building:true,processed,...(name==='project_summary'?{indexStatus:status()}:{})};
    }
    check();
    refreshPending=false;
    if(failed||!db)throw Error(unavailable);
    const result=request.analysis?await analyze({db,check,page,signal,
      file:path=>currentFile(root,path),directory:(path,fn)=>withPath(root,path,fn)},request.command):await answer(db,request.command);
    await checkRoot();
    return {revision,...result};
  }
  function invalidate(paths?: Iterable<string>){
    if(!closed)update(paths&&new Set(paths));
  }
  async function close(){
    closed=true;
    await building;
    if(db){db.close();db=undefined}
  }
  return {query,status,invalidate,close};
}
export {createIndex,databaseName};
