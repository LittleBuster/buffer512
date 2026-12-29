// Linux guest. No shell, patch utility, project configuration or paths to
// external executables are accepted over the wire.
import * as fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';
import {join,extname} from 'node:path';
import {type} from 'node:os';
import {type ProjectEntry,relativeParts,isSource,sourceText,openEntry,readSource,maxSourceBytes,extensionFilter} from '../project/project.cjs';
import {type EditState,type EditOptions,type FileChange,readEditState,applyEditBatch,projectIdentity,ChangeError} from './project-change.cjs';
import {identifierTokens} from '../analysis/c-outline.cjs';
import {type EditArgs,type EditRequest,parseEdit,validateAdvancedEdit,previewDefault} from './edit-tools.cjs';
import {bundledTool} from '../analysis/bundled-llvm.cjs';
import {semanticRename,SemanticRenameError} from '../analysis/semantic-rename.cjs';
import {kernelConfig} from '../analysis/includes.cjs';

const {O_WRONLY,O_CREAT,O_EXCL,O_NOFOLLOW,O_RDONLY,O_DIRECTORY}=constants;

type Options=EditOptions & {rootId:string};
type ReadState=(path:string)=>Promise<EditState>;
interface PlannedChange extends FileChange {
  details?:{occurrences:number;first_lines:number[];target_already_used?:boolean};
}
interface Plan {
  rows:PlannedChange[];
  context?:string;
  old_name?:string;
  version?:string;
  scanned?:number;
  skipped?:number;
  replacements?:number;
}
interface Backup {
  version:string;
  mtime:bigint;
  ctime:bigint;
  dev:bigint;
  ino:bigint;
}
interface Checkpoint {checkpoint_id:string;created:string;files:number}
type CheckpointRow=Pick<EditState,'path'|'content'|'mode'>;
type Report=Omit<Plan,'rows'|'context'> & {
  checkpoint_id?:string;
  count:number;
  plan:string;
  dry_run:boolean;
  changedPaths:string[];
  versions?:Record<string,string>;
};

const cSource=/\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|inl|inc|ipp)$/i;
const inaccessible='Проверь относительный путь к исходнику и доступ к папке на Ubuntu.';
const stale='Файлы изменились. Запроси актуальное содержимое и проверь изменения заново.';
const oversized='Объём текста превышает возможности Node.js. Раздели изменения на части.';
const narrow='Список изменённых путей не помещается в ответ MCP. Раздели запрос.';
const reportBytes=28000;
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
const normalized=(text:string)=>text.replaceAll('\r\n','\n');
function check(ok:unknown,message=inaccessible):asserts ok{if(!ok)throw new EditError(message)}
class EditError extends Error {}
function safeFile(path:unknown){
  const parts=relativeParts(path);
  check(parts.length&&isSource(parts.at(-1)));
  return parts;
}
function safeText(value:unknown){
  check(typeof value==='string'&&value.isWellFormed()&&sourceText(normalized(value)));
  check(Buffer.byteLength(value)<=maxSourceBytes,oversized);
  return value;
}
function verify(state:EditState,expected?:string){
  if(expected)check(state.content!==null&&hash(normalized(state.content))===expected.toLowerCase(),stale);
}
function consistentEol(text:string,before:string){
  return before.includes('\r\n')&&!before.replaceAll('\r\n','').includes('\n')?
    normalized(text).replaceAll('\n','\r\n'):text;
}

async function multiple(args:EditArgs<'multi_edit'>,read:ReadState){
  const rows=new Map<string,{state:EditState;content:string}>();
  for(const {path,expected_sha256,old_text,new_text} of args.edits){
    let row=rows.get(path);
    if(!row){
      const state=await read(path);
      check(state.content!==null);
      row={state,content:state.content};
      rows.set(path,row);
    }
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
function patchPaths(left:string,right:string){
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
async function patchRows(patch:string,read:ReadState){
  const lines=normalized(patch).split('\n'),rows:PlannedChange[]=[],visited=new Set<string>();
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
function checkPrivate(node:Pick<ProjectEntry,'stat'|'dir'>){
  const s=node.stat;
  check(s.uid===process.geteuid?.()&&(s.mode&0o7777)===(node.dir?0o700:0o600),
    'Проверь владельца и закрытые права на папку резервных копий.');
}
async function withEntry<T>(parent:ProjectEntry|null,name:string,dir:boolean,privateCopy:boolean,
    fn:(node:ProjectEntry)=>Promise<T>):Promise<T>{
  const node=await openEntry(parent,name);
  try{
    check(node.dir===dir);
    if(privateCopy)checkPrivate(node);
    return await fn(node);
  }finally{await node.fd.close()}
}
async function withRoot<T>(root:string,rootId:string,fn:(node:ProjectEntry)=>Promise<T>):Promise<T>{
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
function recentList<K extends string,T,V>(key:K,compare:(a:T,b:T)=>number,format:(item:T)=>V){
  const entries:{item:T;value:V;size:number}[]=[];
  let truncated=false;
  let bytes=0;
  return {
    add(item:T){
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
        bytes-=entries.pop()!.size;
        truncated=true;
      }
    },
    get first(){return entries[0]?.item},
    get result(){
      const items={[key]:entries.map(e=>e.value)} as Record<K,V[]>;
      return {...items,changedPaths:[] as string[],...(truncated?{truncated:true}:{})};
    }
  };
}
async function restore(root:string,args:EditArgs<'restore_file'>,options:Options,read:ReadState){
  const state=await read(args.path);
  verify(state,args.expected_sha256);
  const parts=safeFile(args.path);
  const versions=recentList('versions',(a:Backup,b:Backup)=>a.mtime>b.mtime?-1:a.mtime<b.mtime?1:
    b.version.localeCompare(a.version),v=>v.version);
  function find(node:ProjectEntry,i:number,version:string):Promise<Backup>;
  function find(node:ProjectEntry,i:number,version:string,expected:Backup):Promise<string>;
  function find(node:ProjectEntry,i:number,version:string,expected?:Backup):Promise<string|Backup>;
  async function find(node:ProjectEntry,i:number,version:string,expected?:Backup):Promise<string|Backup>{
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
      }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
    }
    // Load only the chosen file, even when the trash holds many large versions.
    const latest=versions.first;
    if(!args.list&&latest)return withEntry(trash,latest.version,true,true,
      node=>find(node,0,latest.version,latest));
    return undefined;
  })).catch(e=>{if(e.code!=='ENOENT')throw e});
  if(args.list)return versions.result;
  check(content!==undefined&&versions.first,'Версия файла в .buffer512-trash не найдена.');
  return {rows:[{state,content}],version:versions.first.version};
}
const checkpoints='.buffer512-checkpoints';
const projectKey=(root:string,rootId:string)=>hash(JSON.stringify([root,rootId]));
async function saveCheckpoint(root:string,args:EditArgs<'checkpoint'>,options:Options,read:ReadState){
  check(args.paths);
  const states=[];
  for(const path of args.paths)states.push(await read(path));
  return saveStates(root,states,options,read);
}
async function saveStates(root:string,states:EditState[],options:Options,read:ReadState){
  const rows=states.map(({path,content,mode})=>({path,content,mode}));
  // Only persist a set whose versions all coexisted when collection ended.
  for(const state of states)check(isDeepStrictEqual(state,await read(state.path)),stale);
  const bytes=JSON.stringify({project:projectKey(root,options.rootId),nonce:randomUUID(),rows});
  // A checkpoint is a single UTF-8 document read back by readSource().
  check(Buffer.byteLength(bytes)<=maxSourceBytes,oversized);
  const checkpoint_id=hash(bytes);
  await withRoot(root,options.rootId,async folder=>{
    try{await fs.mkdir(join(folder.anchor,checkpoints),{mode:0o700})}
    catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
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
async function openCheckpoint(dir:ProjectEntry,id:string,project:string){
  return withEntry(dir,id+'.txt',false,true,async file=>{
    const bytes=await readSource(file,true);
    check(hash(bytes)===id,'Контрольная точка повреждена.');
    const {project:key,rows}: {project:unknown;rows:unknown}=JSON.parse(bytes);
    check(key===project&&Array.isArray(rows)&&rows.length>0);
    const seen=new Set<string>(),checked:CheckpointRow[]=[];
    for(const entry of rows as unknown[]){
      check(entry&&typeof entry==='object'&&'path' in entry&&'content' in entry&&'mode' in entry);
      const {path,content,mode}=entry;
      check(typeof path==='string');
      safeFile(path);
      check(!seen.has(path));
      seen.add(path);
      if(content!==null){
        check(typeof mode==='number'&&Number.isInteger(mode)&&mode>=0&&mode<=0o777);
        checked.push({path,content:safeText(content),mode});
      }else{
        check(mode===null);
        checked.push({path,content,mode});
      }
    }
    return {rows:checked,created:file.stat.mtime.toISOString()};
  });
}
async function listCheckpoints(root:string,options:Options){
  const items=recentList('checkpoints',(a:Checkpoint,b:Checkpoint)=>b.created.localeCompare(a.created),item=>item);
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
async function rollbackRows(root:string,args:EditArgs<'rollback'>,options:Options,read:ReadState){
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
async function formatRows(args:EditArgs<'format_code'>,read:ReadState,signal?:AbortSignal){
  check(cSource.test(args.path),'Укажи исходник C/C++.');
  const state=await read(args.path);
  check(state.content!==null);
  verify(state,args.expected_sha256);
  const target=await formatter();
  const input=normalized(state.content);
  const output=await new Promise<string>((resolve,reject)=>{
    const child=execFile(target,['--style='+(args.style??'LLVM'),'--assume-filename=buffer512'+extname(args.path)],
      {cwd:'/',signal,env:{LANG:'C',PATH:'/usr/bin:/bin',HOME:'/'},encoding:'utf8',timeout:10000,
       maxBuffer:maxSourceBytes,killSignal:'SIGKILL'},(err,out)=>err?
        reject(new EditError('clang-format не смог обработать файл за 10 секунд.')):resolve(out));
    child.stdin?.on('error',()=>{});
    child.stdin?.end(input);
  });
  check(!state.content.trim()||output.trim(),'clang-format вернул пустой результат.');
  return [{state,content:safeText(consistentEol(output,state.content))}];
}

interface Transform {content:string;details:NonNullable<PlannedChange['details']>}
async function collectEdits(root:string,args:{paths?:string[];path?:string},options:Options,read:ReadState,
    accepts:(path:string)=>boolean,transform:(source:string)=>Transform|undefined){
  const rows:PlannedChange[]=[];
  let scanned=0,skipped=0,pathBytes=1,replacements=0;
  const deadline=Date.now()+90000;
  const budget=()=>{
    options.signal?.throwIfAborted();
    check(Date.now()<deadline,'Сканирование заняло больше 90 секунд. Укажи конкретные файлы в paths.');
  };
  async function inspect(path:string,source:string,known?:EditState){
    scanned++;
    const change=transform(source);
    if(!change||change.content===source)return;
    // Fail before holding more content than the final change report can name.
    pathBytes+=Buffer.byteLength(JSON.stringify(path))+1;
    check(pathBytes<=reportBytes,narrow);
    const state=known??await read(path);
    check(state.content===source,stale);
    replacements+=change.details.occurrences;
    rows.push({state,content:safeText(change.content),details:change.details});
  }
  async function walk(dir:ProjectEntry,prefix:string):Promise<void>{
    for await(const entry of await fs.opendir(dir.anchor)){
      budget();
      const path=prefix+entry.name;
      try{relativeParts(path)}catch{continue}
      const childDir=entry.isDirectory();
      if(!childDir&&(!entry.isFile()||!isSource(entry.name)||!accepts(path)))continue;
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
      budget();
      if(!accepts(path))continue;
      const state=await read(path);
      check(state.content!==null);
      await inspect(path,state.content,state);
    }
  }else{
    const parts=relativeParts(args.path??'.');
    async function descend(node:ProjectEntry,i:number):Promise<void>{
      if(i===parts.length){
        const path=parts.join('/');
        if(node.dir)return walk(node,path?path+'/':'');
        if(accepts(path))await inspect(path,await readSource(node,true));
        return;
      }
      check(node.dir);
      const child=await openEntry(node,parts[i]);
      try{await descend(child,i+1)}finally{await child.fd.close()}
    }
    await withRoot(root,options.rootId,folder=>descend(folder,0));
  }
  rows.sort((a,b)=>a.state.path<b.state.path?-1:a.state.path>b.state.path?1:0);
  return {rows,scanned,skipped,replacements};
}

async function renameRows(root:string,args:EditArgs<'rename_symbol'>,options:Options,read:ReadState){
  check(identifierTokens(args.old_name).length&&identifierTokens(args.new_name).length,
    'Для замены нужны два идентификатора C/C++, не ключевые слова.');
  check(!args.paths?.some(path=>!cSource.test(path)),'Укажи исходник C/C++.');
  return collectEdits(root,args,options,read,path=>cSource.test(path),source=>{
    if(!source.includes(args.old_name))return;
    const tokens=identifierTokens(source),hits=tokens.filter(t=>t.value===args.old_name);
    if(!hits.length)return;
    const pieces=[];
    let cursor=0;
    for(const hit of hits){
      pieces.push(source.slice(cursor,hit.position),args.new_name);
      cursor=hit.position+args.old_name.length;
    }
    pieces.push(source.slice(cursor));
    return {content:pieces.join(''),details:{
      occurrences:hits.length,first_lines:hits.slice(0,8).map(hit=>hit.line),
      ...(tokens.some(t=>t.value===args.new_name)?{target_already_used:true}:{})
    }};
  });
}

async function replaceRows(root:string,args:EditArgs<'replace_all'>,options:Options,read:ReadState){
  return collectEdits(root,args,options,read,extensionFilter(args.extensions),source=>{
    const before=consistentEol(args.old_text,source),after=consistentEol(args.new_text,source);
    const search=args.case_sensitive===false?new RegExp(before.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&'),'giu'):before;
    let occurrences=0,from=0,line=1,length=source.length;
    const first_lines:number[]=[];
    // A callback keeps $&, $1 and other dollar sequences literal.
    const content=source.replaceAll(search,(matched:string,at:number)=>{
      if(matched===after)return matched;
      if(++occurrences<=8){
        for(;from<at;from++)if(source[from]==='\n')line++;
        first_lines.push(line);
      }
      length+=after.length-matched.length;
      check(length<=maxSourceBytes,oversized);
      return after;
    });
    if(!occurrences)return;
    return {content,details:{occurrences,first_lines}};
  });
}

async function semanticRows(root:string,args:EditArgs<'semantic_rename'>,read:ReadState,options:Options):Promise<Plan>{
  const {path,line,column,new_name,language,profile}=args;
  const {rootId,signal}=options;
  function entry<T>(name:string,visit:(node:ProjectEntry)=>Promise<T>){
    const parts=relativeParts(name);
    async function descend(node:ProjectEntry,i:number):Promise<T>{
      signal?.throwIfAborted();
      if(i===parts.length)return visit(node);
      check(node.dir);
      const child=await openEntry(node,parts[i]);
      try{return await descend(child,i+1)}finally{await child.fd.close()}
    }
    return withRoot(root,rootId,node=>descend(node,0));
  }
  const missing=new Set<string>();
  async function exists(name:string){
    try{return await entry(name,async()=>true)}
    catch(e){
      if((e as NodeJS.ErrnoException)?.code!=='ENOENT')throw e;
      missing.add(name);
      return false;
    }
  }
  async function configuration(){
    for(const dir of profile?.include_paths??[])await entry(dir,async node=>check(node.dir));
    const config=await kernelConfig({directory:entry},args.config,profile);
    check(config.available||(!args.config&&config.state==='missing'),'Проверь доступ к .config и путь к профилю.');
    return config;
  }
  const config=await configuration();
  const inputs=new Map<string,EditState>(),files=new Map<string,string>();
  for(const name of [path,...(args.paths??[])]){
    check(cSource.test(name),'Укажи исходник или заголовок C/C++.');
    const state=await read(name);
    check(state.content!==null);
    inputs.set(name,state);
    if(name!==path)files.set(name,state.content);
  }
  const main=inputs.get(path)!;
  verify(main,args.expected_sha256);
  const {changes,old_name}=await semanticRename({path,text:main.content!,line,column,new_name,language,files,signal,
    profile,config:config.vars,exists});
  // An unselected, higher-priority header or a changed .config can change
  // symbol binding while clangd is running. Do not approve stale snapshots.
  for(const name of missing)check(!await exists(name),stale);
  check(config.digest===(await configuration()).digest,stale);
  const context=hash(JSON.stringify([path,line,column,language,args.config,config.digest,
    profile?.standard,profile?.arch,profile?.defines,profile?.include_paths]));
  const edits=new Map(changes.map(item=>[item.path,item]));
  check(edits.size===changes.length&&edits.has(path)&&changes.every(item=>inputs.has(item.path)));
  let replacements=0;
  const rows:PlannedChange[]=[];
  for(const name of [...inputs.keys()].sort()){
    const state=inputs.get(name)!,edit=edits.get(name);
    // A declaration in an unchanged header can affect the resolved symbol.
    // Keep every input in the plan hash and in the preflight version checks.
    if(!edit){rows.push({state,content:state.content});continue}
    const {occurrences,first_lines}=edit;
    check(occurrences>0&&edit.content!==state.content);
    replacements+=occurrences;
    rows.push({state,content:safeText(edit.content),details:{occurrences,first_lines:first_lines.slice(0,8)}});
  }
  return {rows,context,scanned:inputs.size,replacements,old_name};
}

async function commit(root:string,name:EditRequest['name'],args:{dry_run?:boolean;expected_plan?:string},
    options:Options,planned:Plan,read:ReadState){
  const {rows,context,...extra}=planned;
  const changes=rows.filter(({state,content,mode})=>content!==state.content||(mode!==undefined&&mode!==state.mode));
  const dry_run=args.dry_run??previewDefault(name);
  const inputs=name==='semantic_rename'?rows:changes;
  const h=createHash('sha256').update(JSON.stringify([options.rootId,name]));
  if(context)h.update(context);
  const files=[];
  for(const {state,content,mode} of inputs){
    // Hash source strings individually instead of materializing a JSON copy
    // of both whole files and their escaped line breaks for each change.
    h.update(JSON.stringify([{...state,content:state.content===null?null:hash(state.content)},
      content===null?null:hash(content),mode],(_,v)=>typeof v==='bigint'?v.toString():v));
  }
  for(const {state,content,details} of changes){
    files.push({path:state.path,action:content===null?'delete':state.content===null?'create':'edit',...details});
  }
  const plan=h.digest('hex');
  if(name==='rollback'&&!dry_run)check(args.expected_plan,'Для отката сначала проверь план и передай expected_plan.');
  if(args.expected_plan)check(plan===args.expected_plan.toLowerCase(),stale);
  const result:Report={...extra,dry_run,plan,count:changes.length,changedPaths:[]};
  if(dry_run){
    check(Buffer.byteLength(JSON.stringify(files))<=reportBytes,narrow);
    return {...result,files};
  }
  const paths=files.map(f=>f.path);
  check(Buffer.byteLength(JSON.stringify(paths))<=reportBytes,narrow);
  options.signal?.throwIfAborted();
  if(name==='replace_all'&&paths.length){
    const checkpoint=await saveStates(root,changes.map(change=>change.state),options,read);
    result.checkpoint_id=checkpoint.checkpoint_id;
  }
  const {versions}=await applyEditBatch(root,inputs,options);
  result.changedPaths=paths;
  if(Buffer.byteLength(JSON.stringify({result,versions}))<29500)result.versions=versions;
  return result;
}

async function runEdit(root:string,tool:string,input:unknown,settings:EditOptions={}){
  const {name,args}=parseEdit(tool,input);
  const {rootId,signal}=settings;
  try{
    signal?.throwIfAborted();
    check(typeof rootId==='string'&&await projectIdentity(root)===rootId,stale);
    const options={rootId,signal};
    const read:ReadState=async path=>{
      signal?.throwIfAborted();
      return readEditState(root,path,rootId);
    };
    let planned:Plan;
    switch(name){
      case 'apply_patch':planned={rows:await patchRows(args.patch,read)};break;
      case 'multi_edit':planned={rows:await multiple(args,read)};break;
      case 'rename_symbol':planned=await renameRows(root,args,options,read);break;
      case 'replace_all':planned=await replaceRows(root,args,options,read);break;
      case 'semantic_rename':planned=await semanticRows(root,args,read,options);break;
      case 'format_code':planned={rows:await formatRows(args,read,signal)};break;
      case 'restore_file':{
        const result=await restore(root,args,options,read);
        if(!('rows' in result))return result;
        planned=result;
        break;
      }
      case 'checkpoint':return args.list?await listCheckpoints(root,options):await saveCheckpoint(root,args,options,read);
      case 'rollback':planned={rows:await rollbackRows(root,args,options,read)};break;
    }
    return await commit(root,name,args,options,planned,read);
  }catch(e){
    if(e instanceof EditError)throw e;
    if(e instanceof ChangeError||e instanceof SemanticRenameError)throw new EditError(e.message);
    if(signal?.aborted)throw new EditError('Операция отменена.');
    const code=(e as NodeJS.ErrnoException)?.code;
    if(code==='ERR_STRING_TOO_LONG'||code==='ERR_BUFFER_TOO_LARGE'||e instanceof RangeError)
      throw new EditError(oversized);
    throw new EditError(inaccessible);
  }
}
export {runEdit,EditError};
