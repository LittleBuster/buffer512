'use strict';
// Linux guest only. A fixed command vocabulary, no shell, user-supplied
// command lines, environment overrides, credentials or URLs from MCP.
const fs=require('node:fs/promises');
const {join}=require('node:path');
const {spawn}=require('node:child_process');
const {projectIdentity}=require('./project-change.cjs');
const {relativeParts,isSource,sourceText,openEntry,readSource}=require('./project.cjs');
const {validateGit}=require('./git-tools.cjs');

class GitError extends Error {}
const denied='Укажи корень обычной рабочей копии Git без ссылок в служебных путях.';
const failed='Git не выполнил операцию. Проверь состояние репозитория на Ubuntu.';
const unsafe='Операция недоступна с текущими настройками Git. Проверь конфигурацию на Ubuntu.';
const restricted='Доступны только обычные файлы исходников без секретов и скрытых путей.';
const oversized='Слишком большой объём данных Git. Уточни путь или проверь репозиторий на Ubuntu.';
const conflict='Rebase остановлен. Проверь конфликтующие файлы через git_status, подготовь исправления и вызови git_rebase_continue или git_rebase_abort.';
const noBranch='Нужна активная локальная ветка.';
const remoteError='Проверь SSH-доступ к origin, известные ключи хостов и состояние ветки на Ubuntu.';
const maxOutput=15*1024;
const secret=/(?:-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:github_pat_|gh[pousr]_|glpat-|xox[baprs]-|sk-(?:proj-)?)[a-zA-Z0-9_-]{6,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[\w-]{8,}\.[\w-]{6,}\.|(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|authorization)["']?\s*[:=]\s*\S|\bbearer\s+\S+|\b[a-z]+:\/\/[^\s/@]+@)/i;
const oid=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const check=(ok,message=failed)=>{if(!ok)throw new GitError(message)};
const decode=buf=>new TextDecoder('utf-8',{fatal:true}).decode(buf);
const fields=text=>text.split('\0').filter(Boolean);

function output(text,root){
  const suffix='\n… Вывод сокращён.';
  const lines=[];
  let bytes=0,pem=false;
  for(let line of text.split('\n')){
    if(/-----BEGIN [^-]*PRIVATE KEY-----/.test(line))pem=true;
    const hide=pem||secret.test(line)||/^[+ -]?[A-Za-z0-9+/]{60,}={0,2}$/.test(line);
    if(/-----END [^-]*PRIVATE KEY-----/.test(line))pem=false;
    line=hide?'[скрыто]':line.replaceAll(root,'.').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ');
    const room=maxOutput-Buffer.byteLength(suffix)-bytes-(lines.length?1:0);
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
function environment(network){
  const env={PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C',HOME:process.env.HOME||'/',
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
function execute(cwd,args,signal,{input,network=false,max=4*1024*1024,partial=false,
    message=failed,allowMissing=false,globalIdentity=false,checkDiff=false}={}){
  signal?.throwIfAborted();
  const env=environment(network);
  if(globalIdentity)delete env.GIT_CONFIG_GLOBAL;
  return new Promise((resolve,reject)=>{
    const child=spawn('/usr/bin/git',args,{cwd,env,stdio:['pipe','pipe','ignore'],detached:true});
    const chunks=[];
    let size=0,stopped;
    const stop=reason=>{
      if(stopped)return;
      stopped=reason;
      if(child.pid&&child.exitCode===null){
        try{process.kill(-child.pid,'SIGKILL')}catch{child.kill('SIGKILL')}
      }
    };
    const abort=()=>stop('Операция Git отменена.');
    // Git and SSH share their own process group. Do not orphan them if the
    // native window closes (or its stdin pipe is lost) during a command.
    process.once('exit',abort);
    const timer=setTimeout(()=>stop('Превышено время ожидания Git. Проверь состояние на Ubuntu.'),network?60000:25000);
    signal?.addEventListener('abort',abort,{once:true});
    child.stdin.on('error',()=>{});
    child.stdin.end(input);
    child.stdout.on('data',chunk=>{
      const room=max-size;
      if(room>0)chunks.push(chunk.subarray(0,room));
      size+=chunk.length;
      if(size>max&&!partial)stop(oversized);
    });
    child.on('error',()=>{stopped='Не удалось запустить системный Git на Ubuntu.'});
    child.on('close',code=>{
      clearTimeout(timer);
      process.removeListener('exit',abort);
      signal?.removeEventListener('abort',abort);
      if(stopped)return reject(new GitError(stopped));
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
async function config(root,signal){
  const data=await execute('/',['config','--file',join(root,'.git','config'),'--no-includes','-z','--list'],signal,
    {message:unsafe,max:262144});
  const result=new Map();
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

async function metadata(dir,signal){
  // Git follows symbolic links in its own metadata independently of pathspecs.
  let budget=250000;
  const stack=[''];
  while(stack.length){
    signal?.throwIfAborted();
    const prefix=stack.pop();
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

function fileAllowed(path){
  try{
    const parts=relativeParts(path);
    return parts.length>0&&isSource(parts.at(-1))&&!/[:*?\[\]\\]/.test(path)&&!path.startsWith('-')&&!secret.test(path);
  }catch{return false}
}
function safeText(text){
  check(sourceText(text.replaceAll('\r\n','\n'))&&!secret.test(text),restricted);
}
async function inspectFile(folder,path,stage=false,read=false){
  check(fileAllowed(path),restricted);
  const parts=relativeParts(path),opened=[];
  try{
    let parent=folder;
    for(const [i,part] of parts.entries()){
      try{await fs.lstat(join(parent.anchor,part))}
      catch(error){if(error.code==='ENOENT')return;throw error} // tracked deletion
      parent=await openEntry(parent,part);
      opened.push(parent);
      check(parent.dir===(i<parts.length-1),restricted);
    }
    check(parent.stat.size<=1024*1024,oversized);
    if(stage)safeText(await readSource(parent));
    if(read)return await readSource(parent);
  }finally{await Promise.all(opened.map(node=>node.fd.close()))}
}

// --literal-pathspecs still recursively matches directory names. A deleted
// directory such as source.c/ must never stage or display its descendants.
async function exactFiles(git,paths){
  const expected=new Set(paths);
  const index=await git(['ls-files','--stage','-z','--',...paths]);
  const head=await git(['rev-parse','--quiet','--verify','HEAD'],{allowMissing:true});
  const tree=head?await git(['ls-tree','-rz','HEAD','--',...paths]):'';
  for(const entry of fields(index+tree)){
    check(/^100(?:644|755) /.test(entry)&&expected.has(entry.slice(entry.indexOf('\t')+1)),restricted);
  }
}
const diffArgs=staged=>['diff','--no-ext-diff','--no-textconv','--no-color','--no-renames',
  ...(staged?['--cached','--ignore-submodules=none','--submodule=short']:['--ignore-submodules=all'])];
function rawChanges(text){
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
async function changes(git,staged,path){
  return rawChanges(await git([...diffArgs(staged),'--raw','--no-abbrev','-z','--',...(path?[path]:[])]));
}
async function stagedFiles(git,rows){
  check(rows.every(row=>row.allowed&&row.status!=='U'),restricted);
  const blobs=rows.filter(row=>row.mode!=='000000').map(row=>row.hash);
  if(!blobs.length)return;
  check(blobs.length<=1024&&blobs.every(hash=>oid.test(hash)),oversized);
  const input=blobs.join('\n')+'\n';
  const info=(await git(['cat-file','--batch-check'],{input})).trimEnd().split('\n');
  check(info.length===blobs.length);
  let total=0;
  for(const [i,row] of info.entries()){
    const [id,type,size]=row.split(' ');
    check(id===blobs[i]&&type==='blob');
    total+=Number(size);
    check(Number(size)<=1048576&&total<=8*1048576,oversized);
  }
  // Inspect bytes from the index. The working copy may have changed since add.
  safeText(await git(['cat-file','--batch'],{input,max:total+100*blobs.length}));
}

async function gitDiff(git,folder,args){
  if(args.path)await inspectFile(folder,args.path);
  const rows=await changes(git,args.staged,args.path);
  const paths=[...new Set(rows.filter(r=>r.allowed&&(!args.path||r.path===args.path)).map(r=>r.path))];
  if(!paths.length)return rows.length?'Нет доступных изменений.':'Нет изменений.';
  const selected=paths.slice(0,100);
  await exactFiles(git,selected);
  if(!args.staged&&!args.path)for(const path of selected)await inspectFile(folder,path);
  const text=await git([...diffArgs(args.staged),'--patch','--',...selected],{max:65536,partial:true});
  return (selected.length<paths.length?'Показаны первые 100 файлов. Уточни путь.\n':'')+text;
}
async function feedback(git,staged){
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
async function review(git,folder,state){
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
async function clean(git){
  const entries=fields(await git([...statusArgs,'--untracked-files=normal']));
  check(entries.every(line=>line==='?? .buffer512-trash/'),'Нужна чистая рабочая копия без неподготовленных файлов.');
  check(!(await git(['ls-files','-z','--','.buffer512-trash'])),restricted);
}
async function branchName(git){
  const full=(await git(['symbolic-ref','-q','HEAD'],{message:noBranch})).trim();
  check(full.startsWith('refs/heads/'),noBranch);
  const name=full.slice(11);
  validateGit('git_switch',{branch:name});
  return name;
}
function ref(name){
  return (name.startsWith('origin/')?'refs/remotes/':'refs/heads/')+name;
}
async function resolve(git,branch){
  const id=(await git(['rev-parse','--verify',ref(branch)+'^{commit}'],{message:'Ветка не найдена.'})).trim();
  check(oid.test(id));
  check(!(await git(['ls-tree','-z',id,'--','.buffer512-trash'])),restricted);
  return id;
}
function validateOrigin(conf){
  const url=conf.get('remote.origin.url');
  const scp=/^(?:[\w][\w.-]*@)?[a-zA-Z0-9_][\w.-]*:\/?[\w.~-][\w./~-]*$/;
  const ssh=/^ssh:\/\/(?:[\w][\w.-]*@)?[a-zA-Z0-9_][\w.-]*(?::[0-9]{1,5})?\/[\w.~-][\w./~-]*$/;
  check(url&&url.length<=1024&&(scp.test(url)||ssh.test(url))&&!url.includes('..')&&
    !conf.has('remote.origin.pushurl')&&!conf.has('remote.origin.push'),
    'Разрешён только один SSH-адрес origin без дополнительных правил отправки.');
}
async function remote(git,conf,name){
  validateOrigin(conf);
  const net={network:true,message:remoteError};
  const fetch=['fetch','--no-recurse-submodules','--no-tags','origin'];
  if(name==='git_fetch'){
    await git([...fetch,'refs/heads/*:refs/remotes/origin/*'],net);
    return 'Обновлены ветки origin.';
  }
  const branch=await branchName(git);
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

async function verifyRebase(dir,abort){
  const read=async file=>{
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
async function repoState(dir){
  const files=await fs.readdir(dir);
  for(const [name,state] of [['rebase-merge','rebase'],['rebase-apply','rebase-apply'],['MERGE_HEAD','merge'],
    ['CHERRY_PICK_HEAD','cherry-pick'],['REVERT_HEAD','revert'],['sequencer','sequencer'],['BISECT_LOG','bisect']]){
    if(files.includes(name))return state;
  }
  return '';
}
async function identity(conf,signal){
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

async function action(root,name,args,folder,git,conf,signal){
  const dir=join(folder.anchor,'.git');
  const state=await repoState(dir);
  const result=text=>output(text,root);
  const pager=['--max-count='+(args.limit??15),'--skip='+(args.offset??0)];
  if(args.path)check(fileAllowed(args.path),restricted);
  switch(name){
    case 'git_status':{
      const data=fields(await git([...statusArgs,'--branch','--untracked-files=all']));
      return result([state,...data.filter(row=>row.startsWith('## ')||fileAllowed(row.slice(3)))].filter(Boolean).join('\n'));
    }
    case 'git_review':return review(git,folder,state);
    case 'git_diff':return result(await gitDiff(git,folder,args));
    case 'git_log':
    case 'git_reflog':{
      const log=name==='git_log',branch=args.branch?[await resolve(git,args.branch)]:[];
      const cmd=log?['log','--format=%h %as %s']:['reflog','show','--format=%h %gd %gs'];
      return result(await git([...cmd,...pager,'--no-color',...branch,'--',...(args.path?[args.path]:[])],
        {max:65536,partial:true,message:'Нет истории для указанной ветки или файла.'}));
    }
    case 'git_branches':
      return result(await git(['branch','--all','--no-color','--format=%(HEAD) %(refname:short) %(upstream:short)']));
    case 'git_stage':
    case 'git_unstage':{
      const stage=name==='git_stage';
      for(const path of args.paths)await inspectFile(folder,path,stage);
      await exactFiles(git,args.paths);
      await git([...(stage?['add']:['reset','-q']),'--',...args.paths]);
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
    case 'git_switch':
      await clean(git);
      if(!args.create){
        check(!args.branch.startsWith('origin/'),'Для переключения укажи локальную ветку.');
        await resolve(git,args.branch);
      }
      await git(['switch','--no-guess','--no-overwrite-ignore',...(args.create?['-c']:[]),args.branch]);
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
      return result(await remote(git,conf,name));
    default:throw new GitError(failed);
  }
}
async function runGit(root,name,args,{rootId,signal}={}){
  let folder;
  try{
    validateGit(name,args);
    check(rootId&&rootId===await projectIdentity(root),denied);
    folder=await openEntry(null,root);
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
    const git=async(argv,options)=>{
      check(rootId===await projectIdentity(root)&&before===await stamp(),denied);
      return execute(folder.anchor,[...configArgs,...argv],signal,options);
    };
    return await action(root,name,args,folder,git,conf,signal);
  }catch(error){
    if(error instanceof GitError)throw error;
    if(signal?.aborted)throw new GitError('Операция Git отменена.');
    throw new GitError(failed);
  }finally{if(folder)await folder.fd.close().catch(()=>{})}
}
module.exports={runGit,GitError};
