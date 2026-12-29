'use strict';
// Local Linux index. SQLite stores names, signatures, positions and change
// metadata. A function body is re-read through a pinned file on each request.
const fs=require('node:fs/promises');
const {join,basename}=require('node:path');
const {homedir}=require('node:os');
const {createHash}=require('node:crypto');
const {setTimeout:pause,setImmediate:yieldToIO}=require('node:timers/promises');
const {openEntry,readSource,relativeParts,isSource,maxSourceBytes}=require('./project.cjs');
const {projectIdentity}=require('./project-change.cjs');
const {parseSource}=require('./c-outline.cjs');
const {validateIndex}=require('./index-tools.cjs');
const {isAnalysis,validateAnalysis}=require('./analysis-tools.cjs');
const {analyze}=require('./analysis.cjs');
const digest=text=>createHash('sha256').update(text).digest('hex');
const maxReply=24000;
const size=value=>Buffer.byteLength(JSON.stringify(value));
const cFamily=/\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|inl|inc|ipp|s)$/i;
const unavailable='Путь или индекс недоступен. Проверь выбранную папку.';
function databaseName(root,id){
  const prefix=Array.from(basename(root).replace(/[^\p{L}\p{N}_.-]+/gu,'_')).slice(0,44).join('');
  return prefix+'-'+digest(JSON.stringify([root,id])).slice(0,20)+'.sqlite';
}
async function database(root,id,home){
  const {DatabaseSync}=require('node:sqlite');
  let dir=home;
  for(const name of ['.cache','buffer512','indexes']){
    dir=join(dir,name);
    try{await fs.mkdir(dir,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
    const st=await fs.lstat(dir);
    if(!st.isDirectory()||st.uid!==process.geteuid()||st.mode&(name==='.cache'?0o022:0o077))throw Error(unavailable);
  }
  const file=join(dir,databaseName(root,id));
  try{const fd=await fs.open(file,'wx',0o600);await fd.close()}catch(e){if(e.code!=='EEXIST')throw e}
  for(const suffix of ['','-journal','-wal','-shm']){
    const st=await fs.lstat(file+suffix).catch(e=>{if(e.code!=='ENOENT')throw e});
    if(st&&(!st.isFile()||st.nlink!==1||st.uid!==process.geteuid()||st.mode&0o077))throw Error(unavailable);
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
      ['deps','target TEXT,line INTEGER','target'],
      ['uses','name TEXT,line INTEGER','name']
    ]){
      db.exec('CREATE TABLE IF NOT EXISTS '+table+'(file INTEGER REFERENCES files(id) ON DELETE CASCADE,'+fields+');'+
        'CREATE INDEX IF NOT EXISTS '+table+'_file ON '+table+'(file);'+
        'CREATE INDEX IF NOT EXISTS '+table+'_key ON '+table+'('+key+');');
    }
    db.exec('CREATE INDEX IF NOT EXISTS called ON calls(callee)');
    return db;
  }catch(e){db.close();throw e}
}

async function withPath(root,path,fn){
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
async function currentFile(root,path){
  return withPath(root,path,async node=>{
    if(node.dir)throw Error(unavailable);
    const text=await readSource(node);
    return {text,bytes:node.stat.size,mtime:Math.trunc(node.stat.mtimeMs),sha256:digest(text)};
  });
}
function stamp({stat:s}){
  return [s.dev,s.ino,s.ctimeMs,s.mtimeMs,s.size].join('/');
}
function page(items,args,extra={}){
  const offset=args.offset??0,limit=args.limit??30;
  let bytes=size(extra),taken=[];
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
function scanLines(text,visit){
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
function sourceRange(src,path,start,end,definition){
  const rows=[];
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
  result.end=stop;
  result.text=rows.join('\n');
  if(stop<Math.min(lines,definition?.end??lines)){
    if(definition)result.nextOffset=stop-definition.line+1;
    else result.nextLine=stop+1;
  }
  return result;
}

function createIndex(root,{rootId,signal,home=homedir()}){
  let db,revision=0,reported=0,skipped=0,processed=0,building,failed=false,closed=false;
  let phase,total,started,indexing,finished,counts;
  const check=()=>{signal?.throwIfAborted();if(closed)throw Error(unavailable)};
  // The UI can poll even during a transaction. Only expose committed totals,
  // never access SQLite from this synchronous snapshot.
  function status(){
    const now=finished??performance.now();
    const rate=indexing!==null&&now>indexing?processed*1000/(now-indexing):0;
    const eta=phase==='ready'?0:phase==='indexing'&&rate>0&&processed<total?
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
  async function walk(dir,prefix,depth,visit){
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
            if(processed>total)total=processed;
          }
        }
      }finally{await node.fd.close()}
    }
  }
  async function scan(paths){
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
    try{await apply(paths)}catch(e){db.exec('ROLLBACK');throw e}
  }
  async function apply(paths){
    const before=db.prepare('SELECT revision FROM meta').get().revision;
    const next=before+1;
    let changed=!before;
    if(!revision)reported=before;
    const missing=new Set();
    if(!paths)for(const {path} of db.prepare('SELECT path FROM files').iterate())missing.add(path);
    const find=db.prepare('SELECT id,stamp,sha FROM files WHERE path=?');
    const drop=db.prepare('DELETE FROM files WHERE path=?');
    const update=db.prepare('UPDATE files SET stamp=?,bytes=? WHERE path=?');
    const insert=db.prepare('INSERT INTO files(path,stamp,bytes,sha) VALUES (?,?,?,?)');
    const textOnly=db.prepare('INSERT INTO text_only(file) VALUES (?)');
    const sym=db.prepare('INSERT INTO symbols VALUES (?,?,?,?,?,?)');
    const call=db.prepare('INSERT INTO calls VALUES (?,?,?,?)');
    const dep=db.prepare('INSERT INTO deps VALUES (?,?,?)');
    const ref=db.prepare('INSERT INTO uses VALUES (?,?,?)');
    const change=db.prepare('INSERT INTO changes VALUES (?,?,?)');
    // Reuse committed totals on refresh and subtract only replaced/deleted
    // files. On startup include cached files without re-parsing their text.
    const reuse=counts&&revision===before;
    const pending=reuse?{...counts}:{files:0,functions:0,structs:0,macros:0};
    const symbols=db.prepare("SELECT count(*) FILTER(WHERE kind='function') functions,"+
      "count(*) FILTER(WHERE kind='struct') structs,count(*) FILTER(WHERE kind='macro') macros FROM symbols WHERE file=?");
    function cached(id,delta){
      const {functions,structs,macros}=symbols.get(id);
      pending.files+=delta;
      pending.functions+=delta*functions;
      pending.structs+=delta*structs;
      pending.macros+=delta*macros;
    }
    if(paths&&!reuse){
      // Another session may have committed between our passes.
      for(const row of db.prepare('SELECT id FROM files').iterate())cached(row.id,1);
    }
    const adjust=paths||reuse;
    function record(path,kind){
      changed=true;
      if(before)change.run(next,path,kind);
    }
    async function add(node,path){
      check();
      if(node.stat.size>maxSourceBytes){skipped++;return}
      const file=find.get(path);
      const mark=stamp(node);
      if(file?.stamp===mark){missing.delete(path);if(!adjust)cached(file.id,1);return}
      let data,outline;
      try{data=await readSource(node)}catch{skipped++;return}
      check();
      const sha=digest(data);
      missing.delete(path);
      if(file?.sha===sha){update.run(mark,node.stat.size,path);if(!adjust)cached(file.id,1);return}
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
        for(const h of outline.includes)dep.run(id,h.path,h.line);
        for(const r of outline.references)ref.run(id,r.name,r.line);
      }
      record(path,file?'modified':'added');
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
        const file=find.get(path);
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
  function update(paths){
    const previous=building;
    const task=(async()=>{
      if(previous)await previous;
      try{await scan(!revision||failed?null:paths);failed=false;phase='ready'}
      catch{failed=true;phase='error'}
      finished=performance.now();
    })().finally(()=>{if(task===building)building=undefined});
    building=task;
    return task;
  }
  update();

  function results(table,columns,where,values,args,order='f.path,t.line'){
    return db.prepare('SELECT f.path,'+columns+' FROM '+table+' t JOIN files f ON f.id=t.file WHERE '+where+
      (args.path?' AND f.path=?':'')+' ORDER BY '+order+' LIMIT ? OFFSET ?')
      .all(...values,...(args.path?[args.path]:[]),(args.limit??30)+1,args.offset??0);
  }
  async function search(args){
    const base=args.path==='.'?'':args.path||'';
    const rows=db.prepare('SELECT path FROM files WHERE ? IS NULL OR path=? OR substr(path,1,length(?)+1)=?||\'/\' ORDER BY path')
      .all(base||null,base,base,base);
    // Scan one file at a time. Stop for a slow filesystem, not because
    // earlier files in path order happened to contain many bytes.
    const deadline=performance.now()+90000;
    let offset=args.offset??0,items=[];
    for(const {path} of rows){
      check();
      if(performance.now()>=deadline)return page(items,args,{partial:true,hint:'Уточни каталог поиска.'});
      const src=await currentFile(root,path).catch(()=>null);
      if(!src)continue;
      scanLines(src.text,(number,from,to)=>{
        const line=src.text.slice(from,to),col=line.indexOf(args.query);
        if(col<0)return;
        if(offset>0){offset--;return}
        items.push({path,line:number,text:line.slice(Math.max(0,col-80),col+300)});
        return items.length<=(args.limit??30);
      });
      if(items.length>(args.limit??30))return page(items,args);
    }
    return page(items,args);
  }
  async function answer(name,args){
    const offset=args.offset??0,limit=args.limit??30;
    switch(name){
    case 'project_summary':{
      const totals=db.prepare('SELECT count(*) files,coalesce(sum(bytes),0) bytes FROM files').get();
      const {textOnly}=db.prepare('SELECT count(*) textOnly FROM text_only').get();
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
    case 'search_code':return search(args);
    case 'file_outline':
    case 'find_definition':
      return page(results('symbols','t.name,t.kind,t.signature,t.line,t.end',name==='file_outline'?'1':'t.name=?',
        name==='file_outline'?[]:[args.symbol],args),args);
    case 'get_dependencies':
      return page(results('deps','t.target,t.line','1',[],args),args);
    case 'get_callers':
    case 'get_callees':
      return page(results('calls','t.caller,t.callee,t.line',name==='get_callers'?'t.callee=?':'t.caller=?',[args.symbol],args),args);
    case 'get_references':
      return page(results('uses','t.line','t.name=?',[args.symbol],args),args);
    case 'get_function':
    case 'get_struct':{
      const kind=name==='get_function'?"t.kind='function'":"t.kind IN ('struct','union','enum','typedef')";
      const matches=results('symbols','t.kind,t.line,t.end,t.signature',
        't.name=? AND '+kind+(args.line?' AND t.line=?':''),
        args.line?[args.symbol,args.line]:[args.symbol],{path:args.path,limit:10});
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
      if(args.since===undefined&&result.nextOffset===undefined)reported=revision;
      return result;
    }
    default:throw Error(unavailable);
    }
  }
  let refreshPending=false;
  async function query(name,args={}){
    const analysis=isAnalysis(name);
    if(analysis)validateAnalysis(name,args);
    else validateIndex(name,args);
    await checkRoot();
    const refresh=(name==='get_changes'&&!args.offset)||(name==='project_summary'&&args.refresh);
    if(refresh&&!refreshPending){
      if(!building)update();
      refreshPending=true;
    }
    if(building){
      const abort=new AbortController();
      try{await Promise.race([building,pause(1000,null,{signal:abort.signal})])}finally{abort.abort()}
      if(building)return {building:true,processed,...(name==='project_summary'?{indexStatus:status()}:{})};
    }
    check();
    refreshPending=false;
    if(failed||!db)throw Error(unavailable);
    const result=analysis?await analyze({db,check,page,signal,
      file:path=>currentFile(root,path),directory:(path,fn)=>withPath(root,path,fn)},name,args):await answer(name,args);
    await checkRoot();
    return {revision,...result};
  }
  function invalidate(paths){
    if(!closed)update(paths&&new Set(paths));
  }
  async function close(){
    closed=true;
    await building;
    if(db){db.close();db=undefined}
  }
  return {query,status,invalidate,close};
}
module.exports={createIndex,databaseName};
