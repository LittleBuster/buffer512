// Linux guest only. A fixed command vocabulary, no shell, user-supplied
// command lines, environment overrides, credentials or URLs from MCP.
import * as fs from 'node:fs/promises';
import {basename,join} from 'node:path';
import {spawn} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';
import {projectIdentity,readEditState,applyEditBatch,ChangeError} from '../edits/project-change.cjs';
import {type ProjectEntry,relativeParts,isSource,sourceText,openEntry,readSource,maxSourceBytes} from '../project/project.cjs';
import {type GitArgs,type GitRequest,historyOffset,parseGit,validateGit} from './git-tools.cjs';
import {diffPage,diffVersion,reviewPatch,selectedPatch} from './git-hunks.cjs';
import {displayLines,secret} from './git-display.cjs';

interface CommandOptions {
  input?:string;
  network?:boolean;
  max?:number;
  partial?:boolean;
  message?:string;
  allowMissing?:boolean;
  globalIdentity?:boolean;
  checkDiff?:boolean;
  indexFile?:string;
  consume?:(chunks:AsyncIterable<Buffer>)=>Promise<boolean>;
}
type Git=(args:string[],options?:CommandOptions)=>Promise<string>;
type Config=ReadonlyMap<string,string>;
type Signal=AbortSignal|undefined;
interface TreeBlob {mode:string;hash:string}
interface StagedBlob extends TreeBlob {allowed:boolean;status?:string}
interface DiffRow extends StagedBlob {path:string;status:string}
interface BranchInfo {
  branch:string;
  head:string;
  current:boolean;
  upstream:string|null;
  ahead:number|null;
  behind:number|null;
}
type Display=(text:string)=>{text:string};
class GitError extends Error {}
const denied='Укажи корень обычной рабочей копии Git без ссылок в служебных путях.';
const failed='Git не выполнил операцию. Проверь состояние репозитория на Ubuntu.';
const unsafe='Операция недоступна с текущими настройками Git. Проверь конфигурацию на Ubuntu.';
const restricted='Доступны только обычные файлы исходников без секретов и скрытых путей.';
const oversized='Слишком большой объём данных Git. Уточни путь или проверь репозиторий на Ubuntu.';
const conflict='Rebase остановлен. Проверь конфликтующие файлы через git_status, подготовь исправления и вызови git_rebase_continue или git_rebase_abort.';
const pickConflict='Перенос коммита остановлен. Проверь git_review, подготовь исправления и вызови git_cherry_pick_continue или git_cherry_pick_abort.';
const mergeConflict='Слияние остановлено. Проверь git_review, разреши конфликты, подготовь файлы через git_stage и вызови git_merge_continue или git_merge_abort.';
const noBranch='Нужна активная локальная ветка.';
const remoteError='Проверь SSH-доступ к origin, известные ключи хостов и состояние ветки на Ubuntu.';
const maxOutput=15*1024;
const defaultBuffer=4*1024*1024;
const oid=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function check(ok:unknown,message=failed):asserts ok{if(!ok)throw new GitError(message)}
const decode=(buf:Buffer)=>new TextDecoder('utf-8',{fatal:true}).decode(buf);
const fields=(text:string)=>text.split('\0').filter(Boolean);

function output(text:string,root:string,limit=maxOutput){
  const suffix='\n… Вывод сокращён.';
  const lines=[];
  let bytes=0;
  for(const line of displayLines(text,root)){
    const room=limit-Buffer.byteLength(suffix)-bytes-(lines.length?1:0);
    if(Buffer.byteLength(line)>room){
      let part='';
      if(room>0){
        const buf=Buffer.from(line);
        let end=room;
        while(end&&(buf[end]&192)===128)end--;
        part=buf.toString('utf8',0,end);
      }
      if(part)lines.push(part);
      return {text:lines.join('\n')+suffix};
    }
    bytes+=Buffer.byteLength(line)+(lines.length?1:0);
    lines.push(line);
  }
  return {text:lines.join('\n').trimEnd()||'Нет изменений.'};
}

const configArgs=[
  '--no-pager','--literal-pathspecs','--no-replace-objects','--no-optional-locks',
  '--git-dir=.git','--work-tree=.',
  ...['core.hooksPath=/dev/null','core.attributesFile=/dev/null','core.excludesFile=/dev/null',
    'core.quotePath=false','core.untrackedCache=false','color.ui=false','commit.gpgSign=false',
    'commit.template=','submodule.recurse=false','gc.auto=0','maintenance.auto=false',
    'rebase.autoStash=false','rebase.autoSquash=false','rebase.updateRefs=false',
    'rebase.rebaseMerges=false','rerere.enabled=false','merge.autoStash=false',
    'push.followTags=false','push.gpgSign=false','credential.interactive=false',
    'fetch.writeCommitGraph=false','fetch.recurseSubmodules=false','push.recurseSubmodules=no'
  ].flatMap(c=>['-c',c])
];
function environment(network:boolean){
  const env:NodeJS.ProcessEnv={PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C',HOME:process.env.HOME||'/',
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ATTR_NOSYSTEM:'1',
    GIT_ALLOW_PROTOCOL:network?'ssh':'',GIT_TERMINAL_PROMPT:'0',GIT_ASKPASS:'/usr/bin/false',
    GIT_EDITOR:'/usr/bin/true',GIT_SEQUENCE_EDITOR:'/usr/bin/true',GIT_MERGE_AUTOEDIT:'no',
    SSH_ASKPASS:'/usr/bin/false',SSH_ASKPASS_REQUIRE:'never',GIT_SSH_VARIANT:'ssh',
    GIT_SSH_COMMAND:'/usr/bin/ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -o ClearAllForwardings=yes'};
  if(network&&process.env.SSH_AUTH_SOCK)env.SSH_AUTH_SOCK=process.env.SSH_AUTH_SOCK;
  return env;
}
// Drain stderr without relaying repository-controlled diagnostics, paths or
// authentication data. Only display commands may return a truncated prefix.
function execute(cwd:string,args:string[],signal:Signal,{input,network=false,max=defaultBuffer,partial=false,
    message=failed,allowMissing=false,globalIdentity=false,checkDiff=false,indexFile,consume}:CommandOptions={}):Promise<string>{
  signal?.throwIfAborted();
  const env=environment(network);
  if(indexFile)env.GIT_INDEX_FILE=indexFile;
  if(globalIdentity)delete env.GIT_CONFIG_GLOBAL;
  return new Promise((resolve,reject)=>{
    const child=spawn('/usr/bin/git',args,{cwd,env,stdio:['pipe','pipe','ignore'],detached:true});
    const chunks:Buffer[]=[];
    let size=0,stopped:string|undefined;
    const kill=()=>{
      if(child.pid&&child.exitCode===null){
        try{process.kill(-child.pid,'SIGKILL')}catch{child.kill('SIGKILL')}
      }
    };
    const stop=(reason:string)=>{
      if(stopped)return;
      stopped=reason;
      kill();
    };
    const abort=()=>stop('Операция Git отменена.');
    // Git and SSH share their own process group. Do not orphan them if the
    // native window closes (or its stdin pipe is lost) during a command.
    process.once('exit',abort);
    const timer=setTimeout(()=>stop('Превышено время ожидания Git. Проверь состояние на Ubuntu.'),network?60000:25000);
    signal?.addEventListener('abort',abort,{once:true});
    child.stdin.on('error',()=>{});
    child.stdin.end(input);
    // Streaming consumers return true when they have a complete page and
    // the rest of the history walk can be stopped without buffering it.
    let complete=false;
    const reading=consume?.(child.stdout).then(enough=>{
      if(enough){complete=true;kill()}
    }).catch(error=>stop(error instanceof GitError?error.message:failed));
    if(!consume)child.stdout.on('data',(chunk:Buffer)=>{
      const room=max-size;
      if(room>0)chunks.push(chunk.subarray(0,room));
      size+=chunk.length;
      if(size>max&&!partial)stop(oversized);
    });
    child.on('error',()=>{stopped='Не удалось запустить системный Git на Ubuntu.'});
    child.on('close',async code=>{
      await reading;
      clearTimeout(timer);
      process.removeListener('exit',abort);
      signal?.removeEventListener('abort',abort);
      if(stopped)return reject(new GitError(stopped));
      if(complete)return resolve('');
      if(code!==0&&!(checkDiff&&code===2&&size>0)){
        if(allowMissing&&code===1)return resolve('');
        return reject(new GitError(message));
      }
      try{
        const buf=Buffer.concat(chunks);
        resolve(partial?buf.toString('utf8'):decode(buf));
      }catch{reject(new GitError('Git вернул данные не в UTF-8.'))}
    });
  });
}

// Read local config as data before running a command in the worktree.
// Reject include/includeIf, object alternates, URL rewrites, filters, aliases,
// remote helpers, external diff/merge drivers, sshCommand and fsmonitor.
const allowedConfig=/^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|autocrlf|eol|symlinks|safecrlf|trustctime|checkstat|abbrev|protectntfs|protecthfs|compression|untrackedcache|commitgraph|longpaths|quotepath|sharedrepository)|user\.(?:name|email|signingkey)|extensions\.objectformat|branch\..+\.(?:remote|merge|pushremote|description|rebase|vscode-merge-base|github-pr-owner-number)|remote\.[\w.-]+\.(?:url|fetch|pushurl|tagopt|prune|push|mirror)|remote\.pushdefault|pull\.(?:ff|rebase)|push\.(?:default|autosetupremote|followtags)|merge\.ff|fetch\.prune|rebase\.(?:autostash|autosquash|updaterefs)|commit\.gpgsign|diff\.(?:renames|algorithm)|status\.showuntrackedfiles|gc\.auto)$/;
async function config(root:string,signal:Signal){
  const data=await execute('/',['config','--file',join(root,'.git','config'),'--no-includes','-z','--list'],signal,
    {message:unsafe,max:262144});
  const result=new Map<string,string>();
  for(const entry of fields(data)){
    const pos=entry.indexOf('\n'),key=pos===-1?entry:entry.slice(0,pos);
    const value=pos===-1?'true':entry.slice(pos+1);
    check(allowedConfig.test(key)&&!/[\r\n\0]/.test(value),unsafe);
    if(key==='core.bare')check(/^(?:false|0|off|no)$/i.test(value),denied);
    if(key==='remote.origin.mirror')check(/^(?:false|0|off|no)$/i.test(value),unsafe);
    if(key==='remote.origin.fetch')
      check(/^\+?refs\/heads\/(?:[\w./-]+|\*):refs\/remotes\/origin\/(?:[\w./-]+|\*)$/.test(value)&&!value.includes('..'),unsafe);
    if(key.startsWith('remote.origin.')||key.startsWith('branch.'))check(!result.has(key),unsafe);
    result.set(key,value);
  }
  return result;
}

async function metadata(dir:string,signal:Signal){
  // Git follows symbolic links in its own metadata independently of pathspecs.
  let budget=250000;
  const stack=[''];
  while(stack.length){
    signal?.throwIfAborted();
    const prefix=stack.pop()!;
    for(const entry of await fs.readdir(join(dir,prefix),{withFileTypes:true})){
      const path=join(prefix,entry.name);
      if(path==='hooks'||path==='modules')continue;
      check(--budget>=0,oversized);
      check(!['commondir','config.worktree','objects/info/alternates','objects/info/http-alternates',
        'info/grafts','info/sparse-checkout','config.lock'].includes(path),unsafe);
      if(entry.isDirectory())stack.push(path);
      else{
        check(entry.isFile(),denied);
        // A local clone may share immutable objects. Files appended or
        // overwritten in place by Git must not alias an external inode.
        if(!path.startsWith('objects/'))check((await fs.lstat(join(dir,path))).nlink===1,denied);
      }
    }
  }
}

function fileAllowed(path:string){
  try{
    const parts=relativeParts(path);
    return parts.length>0&&isSource(parts.at(-1))&&!/[:*?\[\]\\]/.test(path)&&!path.startsWith('-')&&!secret.test(path);
  }catch{return false}
}
function safeText(text:string){
  check(sourceText(text.replaceAll('\r\n','\n'))&&!secret.test(text),restricted);
}
async function inspectFile(folder:ProjectEntry,path:string,stage=false,read=false){
  check(fileAllowed(path),restricted);
  const parts=relativeParts(path),opened=[];
  try{
    let parent=folder;
    for(const [i,part] of parts.entries()){
      try{await fs.lstat(join(parent.anchor,part))}
      catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error} // tracked deletion
      parent=await openEntry(parent,part);
      opened.push(parent);
      check(parent.dir===(i<parts.length-1),restricted);
    }
    check(parent.stat.size<=maxSourceBytes,oversized);
    if(stage)safeText(await readSource(parent));
    if(read)return await readSource(parent);
    return undefined;
  }finally{await Promise.all(opened.map(node=>node.fd.close()))}
}

// ls-files and ls-tree take pathspecs only on argv. Split their read-only
// queries, allowing room for the environment and argv pointers under ARG_MAX.
function* pathGroups(paths:string[]):Generator<string[]>{
  let group:string[]=[],bytes=0;
  for(const path of paths){
    const size=Buffer.byteLength(path)+1+8;
    if(bytes+size>64*1024){
      yield group;
      group=[];
      bytes=0;
    }
    group.push(path);
    bytes+=size;
  }
  if(group.length)yield group;
}

// --literal-pathspecs still recursively matches directory names. A deleted
// directory such as source.c/ must never stage or display its descendants.
async function exactFiles(git:Git,paths:string[]){
  const head=await git(['rev-parse','--quiet','--verify','HEAD'],{allowMissing:true});
  for(const group of pathGroups(paths)){
    const expected=new Set(group);
    const index=await git(['ls-files','--stage','-z','--',...group]);
    const tree=head?await git(['ls-tree','-rz','HEAD','--',...group]):'';
    for(const entry of fields(index+tree)){
      check(/^100(?:644|755) /.test(entry)&&expected.has(entry.slice(entry.indexOf('\t')+1)),restricted);
    }
  }
}
const diffArgs=(staged:boolean)=>['diff','--no-ext-diff','--no-textconv','--no-color','--no-renames',
  ...(staged?['--cached','--ignore-submodules=none','--submodule=short']:['--ignore-submodules=all'])];
function rawChanges(text:string):DiffRow[]{
  const paths=fields(text),changes=[];
  check(paths.length%2===0);
  for(let i=0;i<paths.length;i+=2){
    const [old,mode,,hash,status]=paths[i].slice(1).split(' ');
    const path=paths[i+1];
    const allowed=fileAllowed(path)&&[old,mode].every(m=>['000000','100644','100755'].includes(m));
    changes.push({path,allowed,mode,hash,status});
  }
  return changes;
}
async function changes(git:Git,staged:boolean,path?:string){
  return rawChanges(await git([...diffArgs(staged),'--raw','--no-abbrev','-z','--',...(path?[path]:[])],{max:maxSourceBytes}));
}
// Check the exact uncompressed sizes before asking Git for any contents.
async function blobSizes(git:Git,blobs:string[],includeOversized=false){
  const input=blobs.join('\n')+'\n';
  const info=(await git(['cat-file','--batch-check'],{input,max:maxSourceBytes})).trimEnd().split('\n');
  check(info.length===blobs.length);
  const sizes=new Map<string,number>();
  for(const [i,row] of info.entries()){
    const [id,type,size]=row.split(' ');
    check(id===blobs[i]&&type==='blob'&&/^\d+$/.test(size));
    check(includeOversized||Number(size)<=maxSourceBytes,oversized);
    sizes.set(id,Number(size));
  }
  return sizes;
}
async function readBlob(git:Git,hash:string,size:number|undefined){
  check(size!==undefined,restricted);
  const content=await git(['cat-file','blob',hash],{max:size});
  check(Buffer.byteLength(content)===size,restricted);
  safeText(content);
  return content;
}
async function stagedFiles(git:Git,rows:StagedBlob[]){
  check(rows.every(row=>row.allowed&&row.status!=='U'),restricted);
  const blobs=rows.filter(row=>row.mode!=='000000').map(row=>row.hash);
  if(!blobs.length)return;
  check(blobs.every(hash=>oid.test(hash)),restricted);
  const sizes=await blobSizes(git,blobs);
  // Inspect each distinct object from the index, even if the working copy
  // changed since add. Batch small objects and decode large ones individually.
  let input='',bytes=0;
  async function flush(){
    if(input)safeText(await git(['cat-file','--batch'],{input,max:bytes}));
    input='';
    bytes=0;
  }
  for(const [hash,size] of sizes){
    const record=(hash+' blob '+size+'\n').length+size+1;
    if(bytes+record>defaultBuffer)await flush();
    if(record>defaultBuffer)await readBlob(git,hash,size);
    else{
      input+=hash+'\n';
      bytes+=record;
    }
  }
  await flush();
}

async function gitDiff(git:Git,folder:ProjectEntry,args:GitArgs<'git_diff'>){
  if(args.path)await inspectFile(folder,args.path);
  const rows=await changes(git,!!args.staged,args.path);
  const paths=[...new Set(rows.filter(r=>r.allowed&&(!args.path||r.path===args.path)).map(r=>r.path))];
  if(!paths.length)return rows.length?'Нет доступных изменений.':'Нет изменений.';
  const selected=paths.slice(0,100);
  await exactFiles(git,selected);
  if(!args.staged&&!args.path)for(const path of selected)await inspectFile(folder,path);
  const text=await git([...diffArgs(!!args.staged),'--patch','--',...selected],{max:65536,partial:true});
  return (selected.length<paths.length?'Показаны первые 100 файлов. Уточни путь.\n':'')+text;
}
async function filePatch(git:Git,folder:ProjectEntry,rootId:string,path:string,staged:boolean,expected?:string){
  await inspectFile(folder,path,!staged);
  await exactFiles(git,[path]);
  const rows=await changes(git,staged,path);
  check(rows.every(row=>row.allowed&&row.path===path&&['A','M','D'].includes(row.status)),
    'Для конфликтов используй git_conflict_details и git_stage.');
  const patch=await git([...diffArgs(staged),'--patch','--full-index','--unified=3','--',path],{max:maxSourceBytes});
  check(!patch.includes('\ndiff --git '),restricted);
  safeText(patch);
  const version=diffVersion(rootId,path,staged,patch);
  check(!expected||expected===version,'Изменения устарели. Заново проверь файл через git_diff_page.');
  return {patch,version};
}

async function stageHunks(git:Git,folder:ProjectEntry,rootId:string,args:GitArgs<'git_stage_hunks'>,signal:Signal){
  // git apply can relocate a hunk to a different matching context. Hold
  // Git's real index lock from version validation through atomic publication
  // and let Git take its own lock on a private copy of that exact index.
  const dir=await openEntry(folder,'.git');
  const index=join(dir.anchor,'index'),lockPath=index+'.lock';
  let scratch:string|undefined,lock:fs.FileHandle|undefined;
  async function ownsLock(){
    const handle=await lock!.stat(),entry=await fs.lstat(lockPath);
    return entry.isFile()&&entry.nlink===1&&handle.ino===entry.ino&&handle.dev===entry.dev;
  }
  async function indexStamp(){
    const entry=await fs.lstat(index,{bigint:true});
    check(entry.isFile()&&entry.nlink===1n,denied);
    return [entry.dev,entry.ino,entry.ctimeNs,entry.size].join(':');
  }
  try{
    lock=await fs.open(lockPath,'wx',0o600).catch(()=>{throw new GitError('Не удалось заблокировать индекс Git. Проверь, не идёт ли другая операция.')});
    const {patch}=await filePatch(git,folder,rootId,args.path,false,args.expected_version);
    const review=reviewPatch(patch,folder.absolute);
    check(!args.hunk_ids.some(id=>review.redacted.has(id)),
      'Выбранный фрагмент содержит скрытые строки. Проверь его вручную на Ubuntu.');
    const input=selectedPatch(review,args.hunk_ids);
    check(input,'Фрагмент не найден. Заново проверь неподготовленные изменения через git_diff_page.');
    const before=await indexStamp();
    scratch=await fs.mkdtemp(join(dir.anchor,'buffer512-stage-'));
    const copy=join(scratch,'index');
    await fs.copyFile(index,copy,fs.constants.COPYFILE_EXCL);
    await git(['apply','--cached','--whitespace=nowarn','-'],{input,
      indexFile:join('.git',basename(scratch),'index'),
      message:'Не удалось подготовить фрагменты. Проверь индекс и повтори git_diff_page.'});
    // The working file isn't locked. Recheck it and the original index
    // before replacing anything, including after an editor's atomic save.
    await filePatch(git,folder,rootId,args.path,false,args.expected_version);
    const updated=await fs.lstat(copy);
    check(updated.isFile()&&updated.nlink===1&&await ownsLock()&&before===await indexStamp(),denied);
    signal?.throwIfAborted();
    await fs.rename(copy,index);
    return {text:'Подготовлено фрагментов: '+args.hunk_ids.length,stagedHunks:args.hunk_ids};
  }finally{
    if(scratch)await fs.rm(scratch,{recursive:true,force:true}).catch(()=>{});
    if(lock){
      if(await ownsLock().catch(()=>false))await fs.unlink(lockPath).catch(()=>{});
      await lock.close().catch(()=>{});
    }
    await dir.fd.close().catch(()=>{});
  }
}
async function feedback(git:Git,staged:boolean){
  const prefix=diffArgs(staged);
  const rows=await changes(git,staged);
  const stat=await git([...prefix,'--stat','--stat-width=110','--stat-name-width=75','--']);
  // Never transmit Git's quoted source lines from --check. Diagnostics refer
  // to file:line and are displayed before the statistics.
  const checks=await git([...prefix,'--check','--'],{checkDiff:true});
  const visible=rows.filter(r=>r.allowed).map(r=>r.path);
  const visibleNames=new Set(visible);
  const diagnostics=[];
  for(const line of checks.split('\n')){
    const match=/^(.+):(\d+): (.+)$/.exec(line);
    if(match&&visibleNames.has(match[1]))diagnostics.push(line);
  }
  // Git may abbreviate long paths. Recompute the file table for the safe
  // subset if any hidden path is present. Always report the full totals.
  let table=stat.trimEnd();
  if(visible.length<rows.length){
    const summary=await git([...prefix,'--shortstat','--']);
    table=[...visible.slice(0,120),summary.trim()].join('\n');
  }
  return {rows,table,diagnostics,issues:checks.length>0};
}
async function review(git:Git,folder:ProjectEntry,state:string){
  const conflicts=[...new Set(fields(await git(['ls-files','--unmerged','-z']))
    .map(row=>row.slice(row.indexOf('\t')+1)))];
  const staged=await feedback(git,true),unstaged=await feedback(git,false);
  const markers=[];
  for(const path of conflicts.filter(fileAllowed).slice(0,30)){
    markers.push(path);
    try{
      const data=await inspectFile(folder,path,false,true);
      if(!data)continue;
      for(const [i,line] of data.split('\n').entries()){
        const match=/^(<{7,}|\|{7,}|={7,}|>{7,})(?:\s|$)/.exec(line);
        if(match)markers.push(path+':'+(i+1)+' '+match[1].slice(0,7));
        if(markers.length>=100)break;
      }
    }catch{ /* Deleted, binary, large or linked paths have no readable markers. */ }
  }
  let safe=true;
  try{await stagedFiles(git,staged.rows)}catch{safe=false}
  const ok=!state&&!conflicts.length&&!staged.issues&&!unstaged.issues&&!!staged.rows.length&&safe;
  const lines=[
    'Состояние: '+(state||'обычное')+' · конфликтов: '+conflicts.length+
      ' · staged: '+staged.rows.length+' · unstaged: '+unstaged.rows.length,
    'git diff --cached --check: '+(staged.issues?'есть замечания':'OK')+
      ' · git diff --check: '+(unstaged.issues?'есть замечания':'OK'),
    ...(safe?[]:['В индексе Git есть недоступные или непроверенные изменения.']),
    ...markers,
    ...staged.diagnostics.map(s=>'staged '+s),
    ...unstaged.diagnostics.map(s=>'unstaged '+s),
    'Staged · git diff --cached --stat',staged.table||'—',
    'Unstaged · git diff --stat',unstaged.table||'—'
  ];
  return {...output(lines.join('\n'),folder.absolute),ok};
}

const statusArgs=['status','--porcelain=v1','--no-renames','--ignore-submodules=all','-z'];
const recoveryDirs=['.buffer512-trash','.buffer512-checkpoints'];
async function clean(git:Git){
  const entries=fields(await git([...statusArgs,'--untracked-files=normal']));
  check(entries.every(line=>recoveryDirs.some(dir=>line==='?? '+dir+'/')),
    'Нужна чистая рабочая копия без неподготовленных файлов.');
  check(!(await git(['ls-files','-z','--',...recoveryDirs])),restricted);
}
async function branchName(git:Git){
  const full=(await git(['symbolic-ref','-q','HEAD'],{message:noBranch})).trim();
  check(full.startsWith('refs/heads/'),noBranch);
  const name=full.slice(11);
  validateGit('git_switch',{branch:name});
  return name;
}
function ref(name:string){
  return (name.startsWith('origin/')?'refs/remotes/':'refs/heads/')+name;
}
async function resolve(git:Git,branch:string){
  check(branch!=='origin/HEAD','Укажи имя ветки origin, а не указатель HEAD.');
  const id=(await git(['rev-parse','--verify',ref(branch)+'^{commit}'],{message:'Ветка не найдена.'})).trim();
  check(oid.test(id));
  check(!(await git(['ls-tree','-z',id,'--',...recoveryDirs])),restricted);
  return id;
}

async function listBranches(git:Git,args:GitArgs<'git_branches'>){
  const refs=[];
  if(args.scope!=='remote')refs.push('refs/heads');
  if(args.scope!=='local')refs.push('refs/remotes/origin');
  const data=await git(['for-each-ref','--sort=refname',
    '--format=%(HEAD)%09%(refname)%09%(objectname:short=12)%09%(upstream:short)%09%(symref)',...refs]);
  const rows=[];
  for(const line of data.split('\n')){
    if(!line)continue;
    const [current,full,id,upstream,symbolic]=line.split('\t');
    const branch=full.replace(/^refs\/(heads|remotes)\//,'');
    if(symbolic||!branch.startsWith(args.prefix??''))continue;
    rows.push(current+' '+branch+' '+id+(upstream?' → '+upstream:''));
  }
  const start=args.offset??0;
  return rows.slice(start,start+(args.limit??rows.length)).join('\n')||'Подходящих веток нет.';
}

async function divergence(git:Git,from:string,to:string){
  const counts=await git(['rev-list','--left-right','--count',from+'...'+to,'--']);
  const [behind,ahead]=counts.trim().split(/\s+/).map(Number);
  check(Number.isSafeInteger(ahead)&&Number.isSafeInteger(behind));
  return {ahead,behind};
}

async function branchInfo(git:Git,args:GitArgs<'git_branch_info'>,result:Display){
  const currentRef=(await git(['symbolic-ref','-q','HEAD'],{allowMissing:true})).trim();
  const branch=args.branch??await branchName(git);
  const head=await resolve(git,branch);
  const current=ref(branch)===currentRef;
  const info:BranchInfo={branch,head,current,upstream:null,ahead:null,behind:null};
  check(!secret.test(branch),restricted);
  const lines=[(current?'* ':'')+branch+' '+head];
  if(!branch.startsWith('origin/')){
    const upstream=(await git(['for-each-ref','--format=%(upstream)',ref(branch)])).trim();
    if(upstream){
      check(upstream.startsWith('refs/remotes/origin/')&&!secret.test(upstream),unsafe);
      info.upstream=upstream.slice('refs/remotes/'.length);
      validateGit('git_branch_info',{branch:info.upstream});
      const tip=(await git(['rev-parse','--verify','--quiet',upstream+'^{commit}'],{allowMissing:true})).trim();
      lines.push('Upstream '+info.upstream);
      if(tip){
        check(oid.test(tip));
        Object.assign(info,await divergence(git,tip,head));
        lines.push('Опережает на '+info.ahead+' · отстаёт на '+info.behind);
      }else lines.push('Ветка отслеживания отсутствует. Проверь git_fetch.');
    }
  }
  return {...result(lines.join('\n')),...info};
}

async function compareBranches(git:Git,args:GitArgs<'git_branch_compare'>,pager:string[],result:Display){
  const from=await resolve(git,args.from),to=await resolve(git,args.to);
  const mergeBase=(await git(['merge-base',from,to],{allowMissing:true})).trim()||null;
  check(!mergeBase||oid.test(mergeBase));
  const {ahead,behind}=await divergence(git,from,to);
  const log=await git(['log','--left-right','--no-color','--abbrev=12','--format=%m %h %s',
    ...pager,from+'...'+to,'--'],{max:65536,partial:true});
  const text=['Общий предок '+(mergeBase??'не найден'),
    '< '+args.from+' · '+behind,'> '+args.to+' · '+ahead,log].join('\n');
  return {...result(text),mergeBase,ahead,behind};
}

// Use a fully qualified remote ref only when explicitly requesting tracking.
// In all other cases create at the exact commit we inspected, including HEAD.
async function createBranch(git:Git,args:GitArgs<'git_branch_create'>,switchTo:boolean){
  const id=args.from?await resolve(git,args.from):await commitId(git,args.commit);
  if(!args.from)check(!(await git(['ls-tree','-z',id,'--',...recoveryDirs])),restricted);
  const track=args.track?'--track':'--no-track';
  const start=args.track&&args.from?ref(args.from):id;
  const cmd=switchTo?['switch','--no-guess','--no-overwrite-ignore',track,'-c']:['branch',track,'--'];
  await git([...cmd,args.branch,start],{message:'Не удалось создать ветку. Проверь имя, исходную ветку и настройки отслеживания.'});
  return (switchTo?'Создана и выбрана ветка ':'Создана ветка ')+args.branch+' · '+id.slice(0,12)+'.';
}

async function deleteBranch(git:Git,conf:Config,args:GitArgs<'git_branch_delete'>){
  const branch=args.branch,current=await branchName(git);
  check(branch!==current,'Нельзя удалить текущую ветку.');
  const id=await resolve(git,branch),head=await commitId(git);
  await git(['merge-base','--is-ancestor',id,head],{message:'Ветка содержит коммиты, которые не вошли в HEAD.'});
  if(!args.remote){
    await git(['branch','-d','--',branch],{message:'Проверь, что ветка слита и не открыта в другой рабочей копии.'});
    return 'Удалена локальная ветка '+branch+'.';
  }
  validateOrigin(conf);
  const name=branch.slice('origin/'.length),target='refs/heads/'+name;
  const key='branch.'+current+'.';
  check(name!==current&&name!=='HEAD'&&!(conf.get(key+'remote')==='origin'&&conf.get(key+'merge')===target),
    'Нельзя удалить текущую ветку или её upstream на сервере.');
  check(id===args.expected_head?.toLowerCase(),'Вершина изменилась. Обнови список веток и сверь хеш.');
  const net={network:true,message:remoteError};
  const refs=await git(['ls-remote','--symref','origin','HEAD',target],net);
  const primary=/^ref: (refs\/heads\/[^\s]+)\tHEAD$/m.exec(refs)?.[1];
  check(primary&&target!==primary,'Не удалось исключить удаление основной ветки origin.');
  check(refs.split('\n').includes(id+'\t'+target),'Ветка на сервере изменилась. Выполни git_fetch и проверь её заново.');
  // The lease pins the deletion to the reviewed tip, even if another user
  // pushes between ls-remote and receive-pack. Never force-update a branch.
  await git(['push','--no-verify','--recurse-submodules=no','--force-with-lease='+target+':'+id,'origin',':'+target],net);
  return 'Удалена ветка '+branch+' на сервере. Локальная ветка сохранена.';
}

// No free-form revision expressions cross the MCP boundary. Resolve a short
// hash once and give subsequent commands the immutable full commit ID.
async function commitId(git:Git,commit='HEAD'){
  const message='Коммит не найден или хеш неоднозначен.';
  const id=(await git(['rev-parse','--verify',commit+'^{commit}'],{message})).trim();
  check(oid.test(id)&&(commit==='HEAD'||id.startsWith(commit.toLowerCase())),message);
  return id;
}
async function parents(git:Git,id:string){
  const [head,...ids]=(await git(['rev-list','--parents','-n1',id,'--'])).trim().split(' ');
  check(head===id&&ids.every(p=>oid.test(p)));
  return ids;
}
async function treeFiles(git:Git,paths:string[],commit:string|null){
  const files=new Map<string,TreeBlob>();
  const command=commit?['ls-tree','-z',commit]:['ls-files','--stage','-z'];
  for(const group of pathGroups(paths)){
    const expected=new Set(group);
    for(const entry of fields(await git([...command,'--',...group]))){
      const [meta,path]=entry.split('\t');
      const [mode,object,stage]=meta.split(' ');
      const hash=commit?stage:object;
      check(expected.has(path)&&!files.has(path)&&/^100(?:644|755)$/.test(mode)&&
        oid.test(hash)&&(commit?object==='blob':stage==='0'),restricted);
      files.set(path,{mode,hash});
    }
  }
  check(files.size===paths.length,'Один из исходников отсутствует в выбранной версии.');
  return files;
}
const historyArgs=(from:string|undefined,to:string)=>['diff-tree','--root','-r','--no-commit-id','--no-ext-diff','--no-textconv',
  '--no-renames','--no-color','--ignore-submodules=none','--submodule=short',...(from?[from]:[]),to];
async function historicalRows(git:Git,from:string|undefined,to:string,path?:string){
  return rawChanges(await git([...historyArgs(from,to),'--raw','--no-abbrev','-z','--',...(path?[path]:[])],{max:maxSourceBytes}));
}
async function historicalDiff(git:Git,from:string|undefined,to:string,path?:string){
  const rows=await historicalRows(git,from,to,path);
  const files=rows.filter(row=>row.allowed&&(!path||path===row.path));
  // A directory can turn into an ordinary file of the same name. Filtering
  // on the name alone would also include its former (possibly hidden) children.
  const selected=files.slice(0,100).filter(row=>!rows.some(r=>r.path.startsWith(row.path+'/')));
  if(!selected.length)return rows.length?'Нет доступных изменений.':'Нет изменений.';
  const notice=selected.length<rows.length?'Показана только часть изменений доступных исходников.\n':'';
  return notice+await git([...historyArgs(from,to),'--patch','--',...selected.map(r=>r.path)],
    {max:65536,partial:true});
}
async function showCommit(git:Git,args:GitArgs<'git_show'>){
  const id=await commitId(git,args.commit);
  const [base]=await parents(git,id);
  const info=await git(['show','--no-patch','--no-notes','--format=%H %as %an%n%B',id,'--'],
    {max:65536,partial:true});
  return info.trimEnd()+'\n'+await historicalDiff(git,base,id,args.path);
}
async function blame(git:Git,args:GitArgs<'git_blame'>){
  const id=await commitId(git,args.commit),start=args.start_line??1;
  const file=(await treeFiles(git,[args.path],id)).get(args.path);
  check(file,restricted);
  await stagedFiles(git,[{...file,allowed:true}]);
  const data=await git(['blame','--no-textconv','--line-porcelain','-L',start+','+(args.end_line??start+99),id,'--',args.path],
    {message:'Проверь путь и диапазон строк для git_blame.'});
  // Porcelain also contains mail addresses, previous paths and commit
  // summaries. Only render the line, hash, author, day and selected text.
  let title='',author='',date='';
  const lines=[];
  for(const row of data.split('\n')){
    const head=/^([a-f0-9]{40,64}) \d+ (\d+)(?: \d+)?$/.exec(row);
    if(head)title=head[2]+' '+head[1].slice(0,12);
    else if(row.startsWith('author '))author=row.slice(7);
    else if(row.startsWith('author-time '))date=new Date(Number(row.slice(12))*1000).toISOString().slice(0,10);
    else if(row.startsWith('\t'))lines.push([title,date,author,'│',row.slice(1)].join(' '));
  }
  return lines.join('\n');
}

// Use immutable blob IDs from the tree or the unmerged index. No path is
// interpreted as a Git revision and no checkout is necessary.
async function excerpt(git:Git,root:string,file:TreeBlob,size:number|undefined,
    args:GitArgs<'git_conflict_details'>,limit:number){
  const data=(await readBlob(git,file.hash,size)).replaceAll('\r\n','\n');
  const start=args.start_line??1,end=args.end_line??start+99;
  const lines=[];
  let bytes=0,cursor=0,line=0,clipped=false;
  while(cursor<data.length&&line<end){
    const newline=data.indexOf('\n',cursor),stop=newline===-1?data.length:newline;
    if(line+1>=start){
      const [visible]=displayLines(data.slice(cursor,stop),root,true);
      bytes+=Buffer.byteLength(visible)+(lines.length?1:0);
      if(bytes>limit){
        if(lines.length)break;
        clipped=true;
        lines.push(output(visible,root,limit).text);
      }else lines.push(visible);
    }
    cursor=stop+1;
    line++;
  }
  return {...file,text:lines.join('\n'),startLine:start,endLine:lines.length?line:null,
    nextLine:cursor<data.length?line+1:null,clipped};
}

async function fileAtRevision(git:Git,root:string,args:GitArgs<'git_file_at_revision'>){
  const commit=args.branch?await resolve(git,args.branch):await commitId(git,args.commit);
  const file=(await treeFiles(git,[args.path],commit)).get(args.path);
  check(file,restricted);
  const sizes=await blobSizes(git,[file.hash]);
  return {commit,...await excerpt(git,root,file,sizes.get(file.hash),args,maxOutput)};
}

async function conflictDetails(git:Git,root:string,args:GitArgs<'git_conflict_details'>){
  const files=new Map<number,TreeBlob>();
  const entries=fields(await git(['ls-files','--unmerged','-z','--',args.path]));
  check(entries.length,'Для этого файла нет неразрешённого конфликта.');
  for(const entry of entries){
    const [meta,path]=entry.split('\t'),[mode,hash,stage]=meta.split(' ');
    check(path===args.path&&/^100(?:644|755)$/.test(mode)&&oid.test(hash)&&/^[123]$/.test(stage),restricted);
    files.set(Number(stage),{mode,hash});
  }
  const sizes=await blobSizes(git,[...files.values()].map(file=>file.hash));
  const read=(stage:number)=>{
    const file=files.get(stage);
    return file?excerpt(git,root,file,sizes.get(file.hash),args,4*1024):null;
  };
  return {text:'Версии конфликта в индексе Git. Отсутствующие версии обозначены null.',
    base:await read(1),ours:await read(2),theirs:await read(3)};
}

// Read --raw -z incrementally. A single initial SDK commit can have a raw
// file list much larger than the normal command buffer, even for limit=1.
async function* historyFields(chunks:AsyncIterable<Buffer>){
  let pending:Buffer=Buffer.alloc(0);
  for await(const chunk of chunks){
    let from=0;
    for(;;){
      const end=chunk.indexOf(0,from);
      const part=chunk.subarray(from,end<0?undefined:end);
      check(pending.length+part.length<=defaultBuffer,oversized);
      if(end<0){
        if(part.length)pending=Buffer.concat([pending,part]);
        break;
      }
      const field=pending.length?Buffer.concat([pending,part]):part;
      pending=Buffer.alloc(0);
      if(field.length)yield decode(field);
      from=end+1;
    }
  }
  check(!pending.length);
}

type Counts=Map<string,number|null>;
interface HistoryRow {title:string;path:string;oldHash:string;newHash:string}

// Count only readable blobs. Keep the stream binary until each individual
// object is isolated so one non-UTF-8 revision cannot hide the entire page.
async function historyCounts(git:Git,hashes:string[],query:string,counts:Counts){
  if(!hashes.length)return;
  const sizes=await blobSizes(git,hashes,true);
  let group:string[]=[],bytes=0;
  async function flush(){
    if(!group.length)return;
    const blocks:Buffer[]=[];
    let length=0;
    await git(['cat-file','--batch'],{input:group.join('\n')+'\n',consume:async chunks=>{
      for await(const chunk of chunks){
        length+=chunk.length;
        check(length<=bytes,oversized);
        blocks.push(chunk);
      }
      return false;
    }});
    check(length===bytes);
    const data=Buffer.concat(blocks);
    let at=0;
    for(const hash of group){
      const size=sizes.get(hash)!;
      const header=hash+' blob '+size+'\n';
      check(data.toString('ascii',at,at+header.length)===header);
      at+=header.length;
      const blob=data.subarray(at,at+size);
      at+=size;
      check(data[at++]===10);
      let text:string;
      try{text=decode(blob)}catch{counts.set(hash,null);continue}
      if(Buffer.byteLength(text)!==size||!sourceText(text.replaceAll('\r\n','\n'))||secret.test(text)){
        counts.set(hash,null);
        continue;
      }
      let count=0,pos=0;
      while((pos=text.indexOf(query,pos))!==-1){
        count++;
        pos+=query.length;
      }
      counts.set(hash,count);
    }
    group=[];
    bytes=0;
  }
  for(const [hash,size] of sizes){
    if(size>maxSourceBytes){counts.set(hash,null);continue}
    const record=(hash+' blob '+size+'\n').length+size+1;
    if(bytes+record>defaultBuffer)await flush();
    group.push(hash);
    bytes+=record;
  }
  await flush();
}

async function searchHistory(git:Git,args:GitArgs<'git_search_history'>,result:Display){
  const head=args.branch?await resolve(git,args.branch):await commitId(git);
  const offset=args.offset??0,limit=args.limit??15;
  const matches:HistoryRow[]=[],batch:HistoryRow[]=[];
  const counts:Counts=new Map();
  let seen=0,partial=false;
  async function flush(){
    const hashes=new Set<string>();
    for(const {oldHash,newHash} of batch)for(const hash of [oldHash,newHash]){
      if(/^0+$/.test(hash))counts.set(hash,0);
      else if(!counts.has(hash))hashes.add(hash);
    }
    await historyCounts(git,[...hashes],args.query,counts);
    for(const row of batch){
      if(counts.get(row.oldHash)===null||counts.get(row.newHash)===null){partial=true;continue}
      if(seen++<offset)continue;
      matches.push(row);
      if(matches.length>limit)return true;
    }
    batch.length=0;
    // Keep only counts needed for the result when filtering a long history.
    if(counts.size>4096){
      const keep=new Set(matches.flatMap(m=>[m.oldHash,m.newHash]));
      for(const hash of counts.keys())if(!keep.has(hash))counts.delete(hash);
    }
    return false;
  }
  // Git limits commits, while our cursor counts visible file changes. Stop
  // only after seeing one accessible record past the requested page.
  await git(['log','--no-merges','--root','--no-renames','--no-notes','--no-color',
    '--no-ext-diff','--no-textconv','--diff-filter=ADM','--format=%H %as %s','--raw','--no-abbrev','-z',
    '-S'+args.query,head,'--',...(args.path?[args.path]:[])],{consume:async chunks=>{
    let title='',meta:string[]|undefined;
    for await(const field of historyFields(chunks)){
      if(!meta){
        const row=field.trimStart();
        if(row.startsWith(':'))meta=row.slice(1).split(' ');
        else{
          check(oid.test(row.split(' ',1)[0]));
          title=row;
        }
        continue;
      }
      const [from,to,oldHash,newHash]=meta;
      meta=undefined;
      const path=field;
      check(title&&oid.test(oldHash)&&oid.test(newHash));
      if((args.path&&args.path!==path)||!fileAllowed(path)||
        ![from,to].every(mode=>['000000','100644','100755'].includes(mode)))continue;
      batch.push({title,path,oldHash,newHash});
      if(batch.length>=Math.min(64,offset+limit+1-seen)&&await flush())return true;
    }
    check(!meta);
    return batch.length>0&&await flush();
  }});
  const more=matches.length>limit;
  if(more)matches.pop();
  if(!matches.length)return {text:partial?'Доступных совпадений нет. Часть файлов пропущена.':'Совпадений на этой странице нет.',nextOffset:null,partial};
  const lines=[];
  let bytes=0;
  for(const {title,path,oldHash,newHash} of matches){
    const before=counts.get(oldHash)??0,after=counts.get(newHash)??0;
    const change=after>before?'добавлено':'удалено';
    const label=title.length>300?title.slice(0,300).toWellFormed()+'…':title;
    const line=label+' · '+path+' · '+change+' '+Math.abs(after-before)+' ('+before+' → '+after+')';
    bytes+=Buffer.byteLength(line)+1;
    if(bytes>maxOutput-100)break;
    lines.push(line);
  }
  const next=more||lines.length<matches.length?offset+lines.length:null;
  if(next&&next>historyOffset){
    lines.push('Сузь поиск по ветке или файлу.');
    return {...result(lines.join('\n')),nextOffset:null,partial};
  }
  return {...result(lines.join('\n')),nextOffset:next,partial};
}
async function listTags(git:Git,args:GitArgs<'git_tags'>){
  const start=args.offset??0,end=start+(args.limit??15);
  const format='%(refname:strip=2) %(if:equals=tag)%(objecttype)%(then)%(*objectname)%(else)%(objectname)%(end)';
  const tags=await git(['for-each-ref','--count='+end,'--sort=refname','--format='+format,'refs/tags/']);
  return tags.trimEnd().split('\n').slice(start).join('\n')||'Тегов на этой странице нет.';
}
async function createTag(git:Git,conf:Config,signal:Signal,args:GitArgs<'git_tag_create'>){
  const id=await commitId(git,args.commit);
  if(args.message)safeText(args.message);
  const opts=args.message?await identity(conf,signal):[];
  await git([...opts,'-c','tag.gpgSign=false','tag',...(args.message?['-a','-F','-']:[]),args.tag,id],
    {input:args.message,message:'Не удалось создать тег. Проверь имя и существующие теги.'});
  return 'Создан локальный тег '+args.tag+' на '+id.slice(0,12)+'.';
}

// Restore the selected blobs into the working tree only. Reuse the editor's
// preflight, private backups, exact-version checks and compensating rollback.
async function restore(root:string,rootId:string,signal:Signal,git:Git,args:GitArgs<'git_restore'>){
  const id=args.commit?await commitId(git,args.commit):null;
  const files=await treeFiles(git,args.paths,id);
  await exactFiles(git,args.paths);
  await noUntracked(git,args.paths);
  const sizes=await blobSizes(git,[...files.values()].map(file=>file.hash));
  const edits=[];
  try{
    for(const [path,{mode,hash}] of files){
      const state=await readEditState(root,path,rootId);
      const content=await readBlob(git,hash,sizes.get(hash));
      // Git tracks only the executable bit. Preserve local read/write privacy.
      const access=(state.mode??0o600)&0o666;
      const nextMode=mode==='100755'?access|((access&0o444)>>2):access;
      edits.push({state,content,mode:nextMode});
    }
    const {versions}=await applyEditBatch(root,edits,{rootId,signal});
    const count=edits.filter(e=>e.state.content!==e.content||e.state.mode!==e.mode).length;
    return ['Восстановлено файлов: '+count+'. Индекс Git не изменён.',
      ...Object.entries(versions).map(([path,stamp])=>path+' · резервная копия '+stamp)].join('\n');
  }catch(error){
    if(error instanceof ChangeError)throw new GitError(error.message);
    throw error;
  }
}
async function noUntracked(git:Git,paths:string[]){
  for(const group of pathGroups(paths)){
    check(!(await git(['ls-files','--others','-z','--',...group])),
      'В выбранных путях есть неотслеживаемые файлы. Сохрани их перед операцией.');
  }
}
async function validateChanges(git:Git,folder:ProjectEntry,rows:DiffRow[]){
  const paths=[...new Set(rows.map(r=>r.path))];
  if(!paths.length)return paths;
  check(rows.every(r=>r.allowed&&['A','M','D'].includes(r.status)),restricted);
  await exactFiles(git,paths);
  await noUntracked(git,paths);
  for(const path of paths)await inspectFile(folder,path,true);
  return paths;
}
async function cherryPick(git:Git,folder:ProjectEntry,conf:Config,signal:Signal,commit:string){
  await clean(git);
  await branchName(git);
  const id=await commitId(git,commit);
  check(id!==await commitId(git),'Выбранный коммит уже находится в HEAD.');
  const base=await parents(git,id);
  check(base.length<=1,'Нельзя автоматически переносить merge-коммит.');
  const rows=await historicalRows(git,base[0],id);
  check(rows.length,'В коммите нет изменений.');
  await validateChanges(git,folder,rows);
  await stagedFiles(git,rows);
  try{
    await git([...await identity(conf,signal),'cherry-pick','--no-gpg-sign','-Xno-renames',id]);
  }catch(e){
    if(await repoState(join(folder.anchor,'.git'))==='cherry-pick')throw new GitError(pickConflict);
    throw e;
  }
  return 'Перенесён коммит '+id.slice(0,12)+'. Новый HEAD '+(await commitId(git)).slice(0,12)+'.';
}
async function finishPick(git:Git,dir:string,conf:Config,signal:Signal,abort:boolean){
  // --continue must never execute a pre-existing series of other commits.
  check(!(await fs.readdir(dir)).some(s=>s==='sequencer'||s==='REVERT_HEAD'),unsafe);
  const file=join(dir,'CHERRY_PICK_HEAD');
  check((await fs.lstat(file)).size<=65,unsafe);
  const id=(await fs.readFile(file,'utf8')).trim();
  check(oid.test(id)&&await commitId(git,id)===id,unsafe);
  if(abort){
    await git(['cherry-pick','--abort']);
    return 'Перенос коммита отменён.';
  }
  check(!(await git(['ls-files','--unmerged','-z'])),pickConflict);
  await stagedFiles(git,await changes(git,true));
  await git([...await identity(conf,signal),'cherry-pick','--continue'],{message:pickConflict});
  return 'Перенос коммита завершён. Новый HEAD '+(await commitId(git)).slice(0,12)+'.';
}
async function stash(git:Git,folder:ProjectEntry,conf:Config,signal:Signal,args:GitArgs<'git_stash'>){
  if(args.action==='save'){
    if(args.message)safeText(args.message);
    const staged=await changes(git,true),unstaged=await changes(git,false);
    const paths=await validateChanges(git,folder,[...staged,...unstaged]);
    check(paths.length,'Нет изменений в отслеживаемых исходниках.');
    await stagedFiles(git,staged);
    const opts=await identity(conf,signal);
    // A staged deletion has no index entry left, so a pathspec naming it
    // fails. Recheck the complete, validated tracked set before stashing it.
    const current=[...await changes(git,true),...await changes(git,false)];
    check(isDeepStrictEqual(current,[...staged,...unstaged]),
      'Список изменений уже другой. Повтори проверку перед git_stash.');
    await git([...opts,'stash','push','-q',...(args.message?['-m',args.message]:[])]);
    return 'Изменения сохранены в stash@{0}. Неотслеживаемые файлы оставлены на месте.';
  }
  await clean(git);
  const number=args.index??0;
  const id=(await git(['rev-parse','--verify','refs/stash@{'+number+'}^{commit}'],{message:'Проверь номер в git_stash_list.'})).trim();
  check(oid.test(id));
  const base=await parents(git,id);
  check(base.length===2,'Для применения нужен stash без неотслеживаемых файлов.');
  const rows=[...await historicalRows(git,base[0],id),...await historicalRows(git,base[0],base[1])];
  await validateChanges(git,folder,rows);
  await stagedFiles(git,rows);
  await git(['-c','merge.renames=false','stash','apply','--index','-q',id],
    {message:'Не удалось применить stash полностью. Проверь git_status и git_review. Запись stash сохранена.'});
  return 'Применён stash@{'+number+'}. Запись оставлена в списке.';
}
function validateOrigin(conf:Config){
  const url=conf.get('remote.origin.url');
  const scp=/^(?:[\w][\w.-]*@)?[a-zA-Z0-9_][\w.-]*:\/?[\w.~-][\w./~-]*$/;
  const ssh=/^ssh:\/\/(?:[\w][\w.-]*@)?[a-zA-Z0-9_][\w.-]*(?::[0-9]{1,5})?\/[\w.~-][\w./~-]*$/;
  check(url&&url.length<=1024&&(scp.test(url)||ssh.test(url))&&!url.includes('..')&&
    !conf.has('remote.origin.pushurl')&&!conf.has('remote.origin.push'),
    'Разрешён только один SSH-адрес origin без дополнительных правил отправки.');
}
async function remote(git:Git,conf:Config,name:'git_fetch'|'git_push'|'git_pull',args:{prune?:boolean;branch?:string}){
  validateOrigin(conf);
  const net={network:true,message:remoteError};
  const fetch=['fetch','--no-recurse-submodules','--no-tags',args.prune?'--prune':'--no-prune','origin'];
  if(name==='git_fetch'){
    await git([...fetch,'refs/heads/*:refs/remotes/origin/*'],net);
    return 'Обновлены ветки origin.';
  }
  const branch=args.branch??await branchName(git);
  if(args.branch)await resolve(git,args.branch);
  const key='branch.'+branch+'.';
  const tracked=conf.get(key+'merge')||'refs/heads/'+branch;
  check((conf.get(key+'remote')||'origin')==='origin'&&tracked.startsWith('refs/heads/'),unsafe);
  const target=tracked.slice(11);
  validateGit('git_switch',{branch:target});
  if(name==='git_push'){
    check(branch===target,'Upstream указывает на другую ветку. Проверь настройки на Ubuntu.');
    await git(['push','--set-upstream','--no-verify','--recurse-submodules=no','origin',tracked+':'+tracked],net);
    return 'Ветка отправлена в origin/'+branch+'.';
  }
  await clean(git);
  await git([...fetch,tracked+':refs/remotes/origin/'+target],net);
  await clean(git);
  const id=await resolve(git,'origin/'+target);
  await git(['merge','--ff-only','--no-overwrite-ignore','--no-edit',id],
    {message:'Не удалось обновить ветку через fast-forward. Проверь расхождение истории.'});
  return 'Ветка обновлена из origin/'+target+'.';
}

async function mergeBranch(git:Git,dir:string,conf:Config,signal:Signal,args:GitArgs<'git_merge'>){
  await clean(git);
  const current=await branchName(git);
  check(current!==args.branch,'Укажи другую ветку для слияния.');
  const message=args.message??"Merge branch '"+args.branch+"' into "+current;
  safeText(message);
  const head=await resolve(git,current),source=await resolve(git,args.branch);
  const mode=args.mode??'auto';
  const base=(await git(['merge-base',head,source],{message:'У веток нет общего предка.'})).trim();
  check(oid.test(base));
  if(base===source)return 'Все коммиты уже входят в текущую ветку.';
  const fastForward=base===head&&mode!=='no-ff';
  check(fastForward||mode!=='ff-only','Ветки разошлись. Слияние fast-forward невозможно.');
  const opts=fastForward?[]:await identity(conf,signal);
  check(await branchName(git)===current&&await commitId(git)===head,'Текущая ветка изменилась. Повтори проверку.');
  try{
    await git([...opts,'merge',fastForward?'--ff-only':'--no-ff','--no-edit','--no-gpg-sign',
      '--no-overwrite-ignore',...(fastForward?[]:['-m',message]),source]);
  }catch(e){
    if(await repoState(dir)==='merge')throw new GitError(mergeConflict);
    throw e;
  }
  return 'Слияние '+args.branch+' в '+current+' завершено. Новый HEAD '+(await commitId(git)).slice(0,12)+'.';
}
async function finishMerge(git:Git,dir:string,conf:Config,signal:Signal,abort:boolean,message?:string){
  // Only a single, ordinary merge may be completed or rolled back here.
  await branchName(git);
  const entries=await fs.readdir(dir);
  check(!entries.some(s=>['MERGE_AUTOSTASH','CHERRY_PICK_HEAD','REVERT_HEAD','sequencer','BISECT_LOG'].includes(s)),unsafe);
  const file=join(dir,'MERGE_HEAD'),st=await fs.lstat(file);
  check(st.isFile()&&st.size<=65,unsafe);
  const id=(await fs.readFile(file,'utf8')).trim();
  check(oid.test(id)&&await commitId(git,id)===id,unsafe);
  if(abort){
    await git(['merge','--abort']);
    return 'Слияние отменено.';
  }
  if(message)safeText(message);
  check(!(await git(['ls-files','--unmerged','-z'])),mergeConflict);
  await stagedFiles(git,await changes(git,true));
  const diagnostics=await git([...diffArgs(true),'--check','--'],{checkDiff:true});
  check(!/:\d+: leftover conflict marker$/m.test(diagnostics),mergeConflict);
  await git([...await identity(conf,signal),'commit','-q','--no-gpg-sign','--no-verify',
    ...(message?['-F','-']:['--no-edit'])],{input:message,message:mergeConflict});
  return 'Слияние завершено. Новый HEAD '+(await commitId(git)).slice(0,12)+'.';
}

async function verifyRebase(dir:string,abort:boolean){
  const read=async (file:string)=>{
    const target=join(dir,'rebase-merge',file),st=await fs.lstat(target);
    check(st.isFile()&&st.size<=1024*1024,unsafe);
    return decode(await fs.readFile(target));
  };
  const branch=(await read('head-name')).trim();
  check(branch.startsWith('refs/heads/')&&oid.test((await read('orig-head')).trim()),unsafe);
  validateGit('git_switch',{branch:branch.slice(11)});
  const files=await fs.readdir(join(dir,'rebase-merge'));
  check(!files.some(s=>['autostash','strategy','strategy_opts','strategy-opts','gpg_sign_opt',
    'update-refs','refs-to-delete','squash-onto','rebase-merges','amend'].includes(s)),unsafe);
  if(abort)return;
  // A pre-existing interactive todo can contain arbitrary "exec" commands.
  // Continue only the regular sequence that a non-interactive rebase writes.
  for(const line of (await read('git-rebase-todo')).split('\n')){
    check(!line.trim()||line.trimStart().startsWith('#')||/^pick [a-f0-9]{7,64}(?: |$)/.test(line),unsafe);
  }
}
async function repoState(dir:string){
  const files=await fs.readdir(dir);
  for(const [name,state] of [['rebase-merge','rebase'],['rebase-apply','rebase-apply'],['MERGE_HEAD','merge'],
    ['CHERRY_PICK_HEAD','cherry-pick'],['REVERT_HEAD','revert'],['sequencer','sequencer'],['BISECT_LOG','bisect']]){
    if(files.includes(name))return state;
  }
  return '';
}
async function identity(conf:Config,signal:Signal){
  const options=[];
  for(const key of ['user.name','user.email']){
    if(conf.has(key))continue;
    const value=(await execute('/',['config','--global','--no-includes','--get',key],signal,
      {allowMissing:true,globalIdentity:true,max:4096})).trim();
    check(value&&!/[\r\n\0]/.test(value),'Настрой имя и email для Git на Ubuntu.');
    options.push('-c',key+'='+value);
  }
  return options;
}

async function action(root:string,rootId:string,{name,args}:GitRequest,folder:ProjectEntry,git:Git,conf:Config,signal:Signal){
  const dir=join(folder.anchor,'.git');
  const state=await repoState(dir);
  const result:Display=text=>output(text,root);
  const limit='limit' in args?args.limit:undefined,offset='offset' in args?args.offset:undefined;
  const pager=['--max-count='+(limit??15),'--skip='+(offset??0)];
  if('path' in args&&args.path)check(fileAllowed(args.path),restricted);
  if('paths' in args)check(args.paths.every(fileAllowed),restricted);
  switch(name){
    case 'git_status':{
      const data=fields(await git([...statusArgs,'--branch','--untracked-files=all']));
      return result([state,...data.filter(row=>row.startsWith('## ')||fileAllowed(row.slice(3)))].filter(Boolean).join('\n'));
    }
    case 'git_review':return review(git,folder,state);
    case 'git_diff':return result(await gitDiff(git,folder,args));
    case 'git_diff_page':{
      const {patch,version}=await filePatch(git,folder,rootId,args.path,!!args.staged,args.expected_version);
      const page=diffPage(reviewPatch(patch,root),args.offset,args.limit);
      check(page,'Укажи смещение nextOffset из предыдущего ответа git_diff_page.');
      return {...page,version,staged:!!args.staged};
    }
    case 'git_stage_hunks':return stageHunks(git,folder,rootId,args,signal);
    case 'git_file_at_revision':return fileAtRevision(git,root,args);
    case 'git_conflict_details':return conflictDetails(git,root,args);
    case 'git_search_history':return searchHistory(git,args,result);
    case 'git_blame':return result(await blame(git,args));
    case 'git_show':return result(await showCommit(git,args));
    case 'git_diff_branches':return result(await historicalDiff(git,await resolve(git,args.from),await resolve(git,args.to),args.path));
    case 'git_tags':return result(await listTags(git,args));
    case 'git_stash_list':return result(await git(['stash','list',...pager,'--abbrev=12','--format=%gd %h %gs','--no-color'],
      {max:65536,partial:true})||'Нет записей stash на этой странице.');
    case 'git_merge_continue':
    case 'git_merge_abort':
      check(state==='merge','Нет активного слияния.');
      return result(await finishMerge(git,dir,conf,signal,name==='git_merge_abort',name==='git_merge_continue'?args.message:undefined));
    case 'git_cherry_pick_continue':
    case 'git_cherry_pick_abort':
      check(state==='cherry-pick','Нет активного переноса одного коммита.');
      return result(await finishPick(git,dir,conf,signal,name==='git_cherry_pick_abort'));
    case 'git_log':
    case 'git_reflog':{
      const log=name==='git_log',branch=log&&args.branch?[await resolve(git,args.branch)]:[];
      const cmd=log?['log','--format=%h %as %s']:['reflog','show','--format=%h %gd %gs'];
      return result(await git([...cmd,...pager,'--abbrev=12','--no-color',...branch,'--',...(log&&args.path?[args.path]:[])],
        {max:65536,partial:true,message:'Нет истории для указанной ветки или файла.'}));
    }
    case 'git_branches':return result(await listBranches(git,args));
    case 'git_branch_info':return branchInfo(git,args,result);
    case 'git_branch_compare':return compareBranches(git,args,pager,result);
    case 'git_stage':
    case 'git_unstage':{
      const stage=name==='git_stage';
      for(const path of args.paths)await inspectFile(folder,path,stage);
      await exactFiles(git,args.paths);
      // Send every validated path to a single index transaction over stdin.
      await git([...(stage?['add']:['reset','-q']),'--pathspec-from-file=-','--pathspec-file-nul'],
        {input:args.paths.join('\0')+'\0'});
      return result((stage?'Подготовлено файлов: ':'Снято с подготовки: ')+args.paths.length);
    }
    case 'git_rebase_abort':
    case 'git_rebase_continue':{
      check(state==='rebase','Нет активного стандартного rebase.');
      const abort=name==='git_rebase_abort';
      await verifyRebase(dir,abort);
      if(abort){
        await git(['rebase','--abort']);
        return result('Rebase отменён.');
      }
      check(!(await git(['ls-files','--unmerged','-z'])),conflict);
      await stagedFiles(git,await changes(git,true));
      await git([...await identity(conf,signal),'rebase','--continue'],{message:conflict});
      return result('Rebase завершён.');
    }
  }
  check(!state,'Сначала заверши текущую операцию Git на Ubuntu.');
  switch(name){
    case 'git_restore':return result(await restore(root,rootId,signal,git,args));
    case 'git_stash':return result(await stash(git,folder,conf,signal,args));
    case 'git_cherry_pick':return result(await cherryPick(git,folder,conf,signal,args.commit));
    case 'git_tag_create':return result(await createTag(git,conf,signal,args));
    case 'git_commit':
    case 'git_amend':{
      const amend=name==='git_amend',rows=await changes(git,true);
      check(amend||rows.length,'Нет подготовленных изменений.');
      if(args.message)safeText(args.message);
      await stagedFiles(git,rows);
      const opts=await identity(conf,signal);
      await git([...opts,'commit','-q','--no-gpg-sign','--no-verify',
        ...(amend?['--amend']:[]),...(args.message?['-F','-']:['--no-edit'])],{input:args.message});
      return result((amend?'Обновлён коммит ':'Создан коммит ')+(await git(['rev-parse','--short','HEAD'])).trim());
    }
    case 'git_merge':return result(await mergeBranch(git,dir,conf,signal,args));
    case 'git_branch_create':return result(await createBranch(git,args,false));
    case 'git_branch_delete':return result(await deleteBranch(git,conf,args));
    case 'git_branch_rename':
      await resolve(git,args.branch);
      await git(['branch','-m','--',args.branch,args.new_branch],{message:'Не удалось переименовать ветку. Проверь, свободно ли новое имя.'});
      return result('Ветка '+args.branch+' переименована в '+args.new_branch+'.');
    case 'git_branch_upstream':
      await resolve(git,args.branch);
      if(args.upstream)await resolve(git,args.upstream);
      await git(['branch',args.upstream?'--set-upstream-to='+ref(args.upstream):'--unset-upstream','--',args.branch],
        {message:'Проверь локальную ветку и настройку отслеживания origin.'});
      return result(args.upstream?args.branch+' отслеживает '+args.upstream+'.':'Отслеживание для '+args.branch+' снято.');
    case 'git_switch':
      await clean(git);
      if(args.create)return result(await createBranch(git,args,true));
      await resolve(git,args.branch);
      await git(['switch','--no-guess','--no-overwrite-ignore',args.branch]);
      return result('Текущая ветка '+args.branch+'.');
    case 'git_rebase':{
      await clean(git);
      await branchName(git);
      const id=await resolve(git,args.onto);
      try{
        await git([...await identity(conf,signal),'rebase','--merge','--no-fork-point',id]);
      }catch(error){
        if(await repoState(dir)==='rebase')throw new GitError(conflict);
        throw error;
      }
      return result('Rebase завершён.');
    }
    case 'git_fetch':
    case 'git_pull':
    case 'git_push':
      return result(await remote(git,conf,name,args));
    default:throw new GitError(failed);
  }
}
async function runGit(root:string,name:string,args:unknown,{rootId,signal}:{rootId?:string;signal?:AbortSignal}={}){
  let opened:ProjectEntry|undefined;
  try{
    const request=parseGit(name,args);
    check(rootId&&rootId===await projectIdentity(root),denied);
    const folder=await openEntry(null,root);
    opened=folder;
    const pinned=await folder.fd.stat({bigint:true});
    check([pinned.dev,pinned.ino,pinned.birthtimeNs].join(':')===rootId,denied);
    const dir=join(folder.anchor,'.git');
    async function stamp(){
      const st=await fs.lstat(dir,{bigint:true});
      check(st.isDirectory()&&st.dev===BigInt(folder.stat.dev),denied);
      const cfg=await fs.lstat(join(dir,'config'),{bigint:true});
      check(cfg.isFile()&&cfg.nlink===1n&&cfg.size<=262144n,unsafe);
      return [st.dev,st.ino,st.birthtimeNs,cfg.ino,cfg.ctimeNs,cfg.size].join(':');
    }
    const before=await stamp();
    await metadata(dir,signal);
    const conf=await config(root,signal);
    const git:Git=async(argv,options)=>{
      check(rootId===await projectIdentity(root)&&before===await stamp(),denied);
      return execute(folder.anchor,[...configArgs,...argv],signal,options);
    };
    return await action(root,rootId,request,folder,git,conf,signal);
  }catch(error){
    if(error instanceof GitError)throw error;
    if(signal?.aborted)throw new GitError('Операция Git отменена.');
    throw new GitError(failed);
  }finally{if(opened)await opened.fd.close().catch(()=>{})}
}
export {runGit,GitError};
