'use strict';
// Linux guest. No shell, patch utility, project configuration or paths to
// external executables are accepted over the wire.
const fs=require('node:fs/promises');
const {O_WRONLY,O_CREAT,O_EXCL,O_NOFOLLOW,O_RDONLY,O_DIRECTORY}=require('node:fs').constants;
const {createHash,randomUUID}=require('node:crypto');
const {execFile}=require('node:child_process');
const {isDeepStrictEqual}=require('node:util');
const {join,extname}=require('node:path');
const {type}=require('node:os');
const {relativeParts,isSource,sourceText,openEntry,readSource,maxSourceBytes}=require('./project.cjs');
const {readEditState,applyEditBatch,projectIdentity,ChangeError}=require('./project-change.cjs');
const {identifierTokens}=require('./c-outline.cjs');
const {validateAdvancedEdit}=require('./edit-tools.cjs');
const {bundledTool}=require('./bundled-llvm.cjs');

const cSource=/\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|inl|inc|ipp)$/i;
const inaccessible='Проверь относительный путь к исходнику и доступ к папке на Ubuntu.';
const stale='Файлы изменились. Запроси актуальное содержимое и проверь изменения заново.';
const oversized='Объём текста превышает возможности Node.js. Раздели изменения на части.';
const narrow='Список изменённых путей не помещается в ответ MCP. Раздели запрос.';
const reportBytes=28000;
const hash=text=>createHash('sha256').update(text).digest('hex');
const normalized=text=>text.replaceAll('\r\n','\n');
const check=(ok,message=inaccessible)=>{if(!ok)throw new EditError(message)};
class EditError extends Error {}
function safeFile(path){
  const parts=relativeParts(path);
  check(parts.length&&isSource(parts.at(-1)));
  return parts;
}
function safeText(value){
  check(typeof value==='string'&&value.isWellFormed()&&sourceText(normalized(value)));
  check(Buffer.byteLength(value)<=maxSourceBytes,oversized);
  return value;
}
function verify(state,expected){
  if(expected)check(state.content!==null&&hash(normalized(state.content))===expected.toLowerCase(),stale);
}
function consistentEol(text,before){
  return before.includes('\r\n')&&!before.replaceAll('\r\n','').includes('\n')?
    normalized(text).replaceAll('\n','\r\n'):text;
}

async function multiple(args,read){
  const rows=new Map();
  for(const {path,expected_sha256,old_text,new_text} of args.edits){
    if(!rows.has(path)){
      const state=await read(path);
      check(state.content!==null);
      rows.set(path,{state,content:state.content});
    }
    const row=rows.get(path);
    verify(row.state,expected_sha256);
    const before=row.content,old=consistentEol(old_text,before),after=consistentEol(new_text,before);
    const at=before.indexOf(old);
    check(at>=0&&before.indexOf(old,at+1)<0,'Искомый фрагмент должен встречаться ровно один раз.');
    row.content=safeText(before.slice(0,at)+after+before.slice(at+old.length));
  }
  return [...rows.values()];
}

// Strict unified diff. A hunk must be at its stated position in both files.
// Line counts, context and newline markers are checked before the first write.
const badPatch='Проверь заголовки, диапазоны строк и формат unified diff.';
const mismatch='Контекст патча не совпадает с файлом на Ubuntu.';
function patchPaths(left,right){
  let a=left.slice(4).split('\t',1)[0],b=right.slice(4).split('\t',1)[0];
  const create=a==='/dev/null',remove=b==='/dev/null';
  check(!(create&&remove),badPatch);
  if((create||a.startsWith('a/'))&&(remove||b.startsWith('b/'))){
    if(!create)a=a.slice(2);
    if(!remove)b=b.slice(2);
  }
  check(create||remove||a===b,'Для переименования используй rename_file.');
  const path=create?b:a;
  safeFile(path);
  return {path,create,remove};
}
async function patchRows(patch,read){
  const lines=normalized(patch).split('\n'),rows=[],visited=new Set();
  if(lines.at(-1)==='')lines.pop();
  let i=0;
  while(i<lines.length){
    let git,mode;
    if(lines[i].startsWith('diff --git ')){
      git=lines[i++].slice(11);
      if(/^(?:new|deleted) file mode 100(?:644|755)$/.test(lines[i]))mode=lines[i++];
      if(/^index [0-9a-f]+\.\.[0-9a-f]+(?: 100(?:644|755))?$/.test(lines[i]))i++;
    }
    check(lines[i]?.startsWith('--- ')&&lines[i+1]?.startsWith('+++ '),badPatch);
    const {path,create,remove}=patchPaths(lines[i],lines[i+1]);
    i+=2;
    if(git!==undefined)check(git==='a/'+path+' b/'+path,badPatch);
    if(mode)check(mode.startsWith('new')?create:remove,badPatch);
    check(!visited.has(path),badPatch);
    visited.add(path);
    const state=await read(path);
    check((state.content===null)===create,mismatch);
    const before=state.content??'';
    const eol=before.match(/\r?\n/)?.[0]??'\n',out=[];
    // Keep unchanged spans as slices. A tiny patch needn't allocate arrays
    // containing every line of a large source twice.
    let cursor=0,oldLine=0,newLine=0,hunks=0;
    function advance(){
      check(cursor<before.length,badPatch);
      const end=before.indexOf('\n',cursor);
      cursor=end<0?before.length:end+1;
      oldLine++;
    }
    while(lines[i]?.startsWith('@@ ')){
      const range=/^@@ -(\d{1,8})(?:,(\d{1,8}))? \+(\d{1,8})(?:,(\d{1,8}))? @@(?: .*)?$/.exec(lines[i++]);
      check(range,badPatch);
      hunks++;
      let minus=Number(range[2]??1),plus=Number(range[4]??1);
      const oldStart=Number(range[1])-Number(minus>0),newStart=Number(range[3])-Number(plus>0);
      check((minus||plus)&&oldStart>=oldLine&&newStart===newLine+oldStart-oldLine,badPatch);
      if(oldStart>oldLine){
        const from=cursor;
        while(oldLine<oldStart)advance();
        out.push(before.slice(from,cursor));
        newLine=newStart;
      }
      while(minus||plus){
        const line=lines[i++];
        check(line&&['-','+',' '].includes(line[0]),badPatch);
        const noEnd=lines[i]==='\\ No newline at end of file';
        if(noEnd)i++;
        const value=line.slice(1);
        if(line[0]!=='+'){
          check(minus>0,badPatch);
          minus--;
          const from=cursor;
          advance();
          const old=before.slice(from,cursor);
          check(normalized(old)===value+(noEnd?'':'\n'),mismatch);
          if(line[0]===' ')out.push(old);
        }
        if(line[0]!=='-'){
          check(plus>0,badPatch);
          plus--;
          newLine++;
        }
        if(line[0]==='+')out.push(value+(noEnd?'':eol));
      }
    }
    check(hunks,badPatch);
    if(cursor<before.length)out.push(before.slice(cursor));
    check(out.every((line,index)=>index===out.length-1||line.endsWith('\n')),badPatch);
    check(!remove||out.length===0,mismatch);
    const content=remove?null:safeText(out.join(''));
    check(content!==state.content,'В патче нет изменений.');
    rows.push({state,content,mode:create&&mode?(mode.endsWith('755')?0o755:0o644):undefined});
  }
  check(rows.length,badPatch);
  return rows;
}

// Every untrusted path component is opened relative to its pinned parent.
// This includes private undo data, which is not visible to project queries.
function checkPrivate(node){
  const s=node.stat;
  check(s.uid===process.geteuid()&&(s.mode&0o7777)===(node.dir?0o700:0o600),
    'Проверь владельца и закрытые права на папку резервных копий.');
}
async function withEntry(parent,name,dir,privateCopy,fn){
  const node=await openEntry(parent,name);
  try{
    check(node.dir===dir);
    if(privateCopy)checkPrivate(node);
    return await fn(node);
  }finally{await node.fd.close()}
}
async function withRoot(root,rootId,fn){
  return withEntry(null,root,true,false,async node=>{
    const st=await node.fd.stat({bigint:true});
    check([st.dev,st.ino,st.birthtimeNs].join(':')===rootId,stale);
    const result=await fn(node);
    check(await projectIdentity(root)===rootId,stale);
    return result;
  });
}
// Keep only the newest entries that fit the response, including during
// collection when a local history contains a very large number of copies.
function recentList(key,compare,format=item=>item){
  const entries=[],result={[key]:[],changedPaths:[]};
  let bytes=0;
  return {
    add(item){
      let left=0,right=entries.length;
      while(left<right){
        const mid=(left+right)>>>1;
        if(compare(item,entries[mid].item)<0)right=mid;
        else left=mid+1;
      }
      const value=format(item),size=Buffer.byteLength(JSON.stringify(value))+1;
      entries.splice(left,0,{item,value,size});
      bytes+=size;
      while(bytes>reportBytes){
        bytes-=entries.pop().size;
        result.truncated=true;
      }
    },
    get first(){return entries[0]?.item},
    get result(){return {...result,[key]:entries.map(e=>e.value)}}
  };
}
async function restore(root,args,options,read){
  const state=await read(args.path);
  verify(state,args.expected_sha256);
  const parts=safeFile(args.path);
  const versions=recentList('versions',(a,b)=>a.mtime>b.mtime?-1:a.mtime<b.mtime?1:
    b.version.localeCompare(a.version),v=>v.version);
  async function find(node,i,version,expected){
    const dir=i<parts.length-1;
    return withEntry(node,parts[i],dir,true,async entry=>{
      if(dir)return find(entry,i+1,version,expected);
      const st=await entry.fd.stat({bigint:true});
      const metadata={version,mtime:st.mtimeNs,ctime:st.ctimeNs,dev:st.dev,ino:st.ino};
      if(!expected)return metadata;
      check(isDeepStrictEqual(metadata,expected),stale);
      return readSource(entry,true);
    });
  }
  const content=await withRoot(root,options.rootId,folder=>withEntry(folder,'.buffer512-trash',true,true,async trash=>{
    for await(const entry of await fs.opendir(trash.anchor)){
      options.signal?.throwIfAborted();
      if(args.version&&entry.name!==args.version)continue;
      try{validateAdvancedEdit('restore_file',{path:args.path,version:entry.name})}catch{continue}
      try{
        const data=await withEntry(trash,entry.name,true,true,node=>find(node,0,entry.name));
        versions.add(data);
      }catch(e){if(e.code!=='ENOENT')throw e}
    }
    // Load only the chosen file, even when the trash holds many large versions.
    const latest=versions.first;
    if(!args.list&&latest)return withEntry(trash,latest.version,true,true,
      node=>find(node,0,latest.version,latest));
  })).catch(e=>{if(e.code!=='ENOENT')throw e});
  if(args.list)return versions.result;
  check(content!==undefined,'Версия файла в .buffer512-trash не найдена.');
  return {rows:[{state,content}],version:versions.first.version};
}
const checkpoints='.buffer512-checkpoints';
const projectKey=(root,rootId)=>hash(JSON.stringify([root,rootId]));
async function saveCheckpoint(root,args,options,read){
  const rows=[],states=[];
  for(const path of args.paths){
    const state=await read(path),{content,mode}=state;
    states.push(state);
    rows.push({path,content,mode});
  }
  // Only persist a set whose versions all coexisted when collection ended.
  for(const state of states)check(isDeepStrictEqual(state,await read(state.path)),stale);
  const bytes=JSON.stringify({project:projectKey(root,options.rootId),nonce:randomUUID(),rows});
  // A checkpoint is a single UTF-8 document read back by readSource().
  check(Buffer.byteLength(bytes)<=maxSourceBytes,oversized);
  const checkpoint_id=hash(bytes);
  await withRoot(root,options.rootId,async folder=>{
    try{await fs.mkdir(join(folder.anchor,checkpoints),{mode:0o700})}
    catch(e){if(e.code!=='EEXIST')throw e}
    await withEntry(folder,checkpoints,true,true,async dir=>{
      const path=join(dir.anchor,checkpoint_id+'.txt');
      options.signal?.throwIfAborted();
      const f=await fs.open(path,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0o600);
      try{
        const st=await f.stat();
        checkPrivate({stat:st,dir:false});
        await f.writeFile(bytes);
        await f.sync();
        const live=await fs.lstat(path);
        check(live.nlink===1&&live.ino===st.ino&&live.dev===st.dev&&live.size===Buffer.byteLength(bytes));
      }finally{await f.close()}
      if(type()==='Linux'){
        const fd=await fs.open(dir.anchor,O_RDONLY|O_DIRECTORY);
        try{await fd.sync()}finally{await fd.close()}
      }
    });
  });
  return {checkpoint_id,files:rows.length,changedPaths:[]};
}
async function openCheckpoint(dir,id,project){
  return withEntry(dir,id+'.txt',false,true,async file=>{
    const bytes=await readSource(file,true);
    check(hash(bytes)===id,'Контрольная точка повреждена.');
    const {project:key,rows}=JSON.parse(bytes);
    check(key===project&&Array.isArray(rows)&&rows.length>0);
    const seen=new Set();
    for(const {path,content,mode} of rows){
      safeFile(path);
      check(!seen.has(path));
      seen.add(path);
      if(content!==null){
        safeText(content);
        check(Number.isInteger(mode)&&mode>=0&&mode<=0o777);
      }else check(mode===null);
    }
    return {rows,created:file.stat.mtime.toISOString()};
  });
}
async function listCheckpoints(root,options){
  const items=recentList('checkpoints',(a,b)=>b.created.localeCompare(a.created));
  const project=projectKey(root,options.rootId);
  await withRoot(root,options.rootId,folder=>withEntry(folder,checkpoints,true,true,async dir=>{
    for await(const entry of await fs.opendir(dir.anchor)){
      options.signal?.throwIfAborted();
      if(!entry.isFile()||!/^[a-f0-9]{64}\.txt$/.test(entry.name))continue;
      const checkpoint_id=entry.name.slice(0,64);
      try{
        const {rows,created}=await openCheckpoint(dir,checkpoint_id,project);
        items.add({checkpoint_id,created,files:rows.length});
      }catch{ /* Ignore incomplete, modified and foreign project copies. */ }
    }
  })).catch(e=>{if(e.code!=='ENOENT')throw e});
  return items.result;
}
async function rollbackRows(root,args,options,read){
  const {rows}=await withRoot(root,options.rootId,folder=>withEntry(folder,checkpoints,true,true,dir=>
    openCheckpoint(dir,args.checkpoint_id,projectKey(root,options.rootId))));
  const result=[];
  for(const {path,content,mode} of rows)result.push({state:await read(path),content,mode});
  return result;
}

// Only an unpackaged development run uses a system copy. The formatter gets
// stdin, a synthetic extension, a built-in style and no project configuration.
async function formatter(){
  try{
    const embedded=await bundledTool('clang-format');
    if(embedded)return embedded;
  }catch{throw new EditError('Не удалось открыть встроенный clang-format. Проверь целостность AppImage и разрешение на запуск.')}
  const linux=type()==='Linux';
  const candidates=linux?['/usr/bin/clang-format',...Array.from({length:13},(_,i)=>'/usr/bin/clang-format-'+(24-i))]:
    ['/opt/homebrew/bin/clang-format','/usr/local/bin/clang-format','/usr/bin/clang-format'];
  for(const candidate of candidates){
    try{
      const path=await fs.realpath(candidate),s=await fs.stat(path);
      if(!s.isFile()||!(s.mode&0o111)||(s.mode&0o002))continue;
      if(linux&&(s.uid!==0||(s.mode&0o020)||!path.startsWith('/usr/')))continue;
      return path;
    }catch{ /* Try the next system installation. */ }
  }
  throw new EditError('Для форматирования на Ubuntu нужен системный пакет clang-format.');
}
async function formatRows(args,read,signal){
  check(cSource.test(args.path),'Укажи исходник C/C++.');
  const state=await read(args.path);
  check(state.content!==null);
  verify(state,args.expected_sha256);
  const target=await formatter();
  const output=await new Promise((resolve,reject)=>{
    const child=execFile(target,['--style='+(args.style??'LLVM'),'--assume-filename=buffer512'+extname(args.path)],
      {cwd:'/',signal,env:{LANG:'C',PATH:'/usr/bin:/bin',HOME:'/'},encoding:'utf8',timeout:10000,
       maxBuffer:maxSourceBytes,killSignal:'SIGKILL'},(err,out)=>err?
        reject(new EditError('clang-format не смог обработать файл за 10 секунд.')):resolve(out));
    child.stdin?.on('error',()=>{});
    child.stdin?.end(normalized(state.content));
  });
  check(!state.content.trim()||output.trim(),'clang-format вернул пустой результат.');
  return [{state,content:safeText(consistentEol(output,state.content))}];
}

async function renameRows(root,args,options,read){
  check(identifierTokens(args.old_name).length&&identifierTokens(args.new_name).length,
    'Для замены нужны два идентификатора C/C++, не ключевые слова.');
  const rows=[];
  let scanned=0,skipped=0,pathBytes=1,replacements=0;
  const deadline=Date.now()+90000;
  const budget=()=>{
    options.signal?.throwIfAborted();
    check(Date.now()<deadline,'Сканирование заняло больше 90 секунд. Укажи конкретные файлы в paths.');
  };
  async function inspect(path,source,known){
    scanned++;
    if(!source.includes(args.old_name))return;
    const tokens=identifierTokens(source),hits=tokens.filter(t=>t.value===args.old_name);
    if(!hits.length)return;
    // Fail before holding more content than the final change report can name.
    pathBytes+=Buffer.byteLength(JSON.stringify(path))+1;
    check(pathBytes<=reportBytes,narrow);
    const state=known??await read(path);
    check(state.content===source,stale);
    const pieces=[];
    let cursor=0;
    for(const hit of hits){
      pieces.push(source.slice(cursor,hit.position),args.new_name);
      cursor=hit.position+args.old_name.length;
    }
    pieces.push(source.slice(cursor));
    replacements+=hits.length;
    rows.push({state,content:safeText(pieces.join('')),details:{
      occurrences:hits.length,first_lines:hits.slice(0,8).map(hit=>hit.line),
      ...(tokens.some(t=>t.value===args.new_name)?{target_already_used:true}:{})
    }});
  }
  async function walk(dir,prefix){
    for await(const entry of await fs.opendir(dir.anchor)){
      budget();
      const path=prefix+entry.name;
      try{relativeParts(path)}catch{continue}
      const childDir=entry.isDirectory();
      if(!childDir&&(!entry.isFile()||!cSource.test(path)))continue;
      let text;
      try{
        await withEntry(dir,entry.name,childDir,false,async node=>{
          if(childDir)return walk(node,path+'/');
          text=await readSource(node,true);
        });
      }catch(e){
        if(e instanceof EditError||e instanceof ChangeError||childDir||options.signal?.aborted)throw e;
        skipped++;
      }
      if(text!==undefined)await inspect(path,text);
    }
  }
  if(args.paths){
    for(const path of args.paths){
      check(cSource.test(path),'Укажи исходник C/C++.');
      const state=await read(path);
      check(state.content!==null);
      await inspect(path,state.content,state);
    }
  }else await withRoot(root,options.rootId,folder=>walk(folder,''));
  rows.sort((a,b)=>a.state.path<b.state.path?-1:a.state.path>b.state.path?1:0);
  return {rows,scanned,skipped,replacements};
}

async function commit(root,name,args,options,planned){
  const {rows,...extra}=planned;
  const changes=rows.filter(({state,content,mode})=>content!==state.content||(mode!==undefined&&mode!==state.mode));
  const dry_run=args.dry_run??(name==='rename_symbol'||name==='rollback');
  const h=createHash('sha256').update(JSON.stringify([options.rootId,name]));
  const files=[];
  for(const {state,content,mode,details} of changes){
    // Hash source strings individually instead of materializing a JSON copy
    // of both whole files and their escaped line breaks for each change.
    h.update(JSON.stringify([{...state,content:state.content===null?null:hash(state.content)},
      content===null?null:hash(content),mode],(_,v)=>typeof v==='bigint'?v.toString():v));
    files.push({path:state.path,action:content===null?'delete':state.content===null?'create':'edit',...details});
  }
  const plan=h.digest('hex');
  if(args.expected_plan)check(plan===args.expected_plan.toLowerCase(),stale);
  const result={...extra,dry_run,plan,count:changes.length,changedPaths:[]};
  if(dry_run){
    check(Buffer.byteLength(JSON.stringify(files))<=reportBytes,narrow);
    return {...result,files};
  }
  const paths=files.map(f=>f.path);
  check(Buffer.byteLength(JSON.stringify(paths))<=reportBytes,narrow);
  options.signal?.throwIfAborted();
  const {versions}=await applyEditBatch(root,changes,options);
  result.changedPaths=paths;
  if(Buffer.byteLength(JSON.stringify({result,versions}))<29500)result.versions=versions;
  return result;
}

async function runEdit(root,name,args,options={}){
  validateAdvancedEdit(name,args);
  const {rootId,signal}=options;
  async function read(path){
    signal?.throwIfAborted();
    return readEditState(root,path,rootId);
  }
  try{
    signal?.throwIfAborted();
    check(typeof rootId==='string'&&await projectIdentity(root)===rootId,stale);
    let planned;
    switch(name){
      case 'apply_patch':planned={rows:await patchRows(args.patch,read)};break;
      case 'multi_edit':planned={rows:await multiple(args,read)};break;
      case 'rename_symbol':planned=await renameRows(root,args,options,read);break;
      case 'format_code':planned={rows:await formatRows(args,read,signal)};break;
      case 'restore_file':
        planned=await restore(root,args,options,read);
        if(args.list)return planned;
        break;
      case 'checkpoint':return args.list?await listCheckpoints(root,options):await saveCheckpoint(root,args,options,read);
      case 'rollback':planned={rows:await rollbackRows(root,args,options,read)};break;
    }
    return await commit(root,name,args,options,planned);
  }catch(e){
    if(e instanceof EditError)throw e;
    if(e instanceof ChangeError)throw new EditError(e.message);
    if(signal?.aborted)throw new EditError('Операция отменена.');
    if(e.code==='ERR_STRING_TOO_LONG'||e.code==='ERR_BUFFER_TOO_LARGE'||e instanceof RangeError)
      throw new EditError(oversized);
    throw new EditError(inaccessible);
  }
}
module.exports={runEdit,EditError};
