'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {execFileSync}=require('node:child_process');
const {join,dirname}=require('node:path');
const {tmpdir}=require('node:os');
const {gitTools,gitReadOnly,validateGit}=require('./git-tools.cjs');
const {projectIdentity}=require('./project-change.cjs');
const {runGit,GitError}=require('./git-project.cjs');

// Each test owns a new repository. Never reuse the checkout, global identity,
// hooks, remotes or credentials of the person running the tests.
async function fixture(t){
  const tmp=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-git-')));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const root=join(tmp,'project');
  fs.mkdirSync(root);
  const at=file=>join(root,file);
  const write=(file,text)=>{
    fs.mkdirSync(dirname(at(file)),{recursive:true});
    fs.writeFileSync(at(file),text);
  };
  const read=file=>fs.readFileSync(at(file),'utf8');
  const env={PATH:'/usr/bin:/bin',HOME:tmp,LANG:'C',GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_GLOBAL:'/dev/null',GIT_ATTR_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0'};
  const git=(...args)=>execFileSync('git',args,{cwd:root,env,encoding:'utf8',timeout:10000}).trim();
  git('init','-q','-b','main');
  git('config','user.name','Project Test');
  git('config','user.email','project@example.invalid');
  function commit(file,text,message){
    write(file,text);
    git('add','--',file);
    git('commit','-qm',message);
    return git('rev-parse','HEAD');
  }
  const initial=commit('main.c','int base;\n','Initial fixture');
  const rootId=await projectIdentity(root);
  const run=async(name,args={},extra={})=>{
    const result=await runGit(root,name,args,{rootId,...extra});
    assert.equal(typeof result.text,'string');
    assert.ok(!result.text.includes(tmp),'unexpected local path in result');
    return result;
  };
  const call=async(...args)=>(await run(...args)).text;
  const review=async expected=>{
    const result=await run('git_review');
    assert.equal(result.ok,expected,result.text);
    return result.text;
  };
  const refused=async(name,args={},extra={})=>assert.rejects(call(name,args,extra),e=>{
    assert.ok(e instanceof GitError,e.stack);
    assert.ok(!e.message.includes(tmp),'unexpected local path in error');
    return true;
  });
  return {tmp,root,at,write,read,git,commit,initial,call,refused,review};
}

test('Git tools restrict read-only mode and reject unapproved arguments, branches and paths',()=>{
  const readers=['git_branches','git_diff','git_log','git_reflog','git_review','git_status'];
  assert.deepEqual(gitTools.filter(t=>gitReadOnly(t.name)).map(t=>t.name).sort(),readers);
  for(const tool of gitTools){
    assert.equal(tool.annotations.readOnlyHint,readers.includes(tool.name));
    assert.equal(tool.inputSchema.additionalProperties,false);
    assert.throws(()=>validateGit(tool.name,{unexpected:1}));
  }
  const paths=['src/тест.c','hello world.h'];
  assert.ok(validateGit('git_stage',{paths}));
  assert.ok(validateGit('git_rebase',{onto:'origin/feature/x'}));
  assert.ok(validateGit('git_amend',{}));
  assert.ok(!validateGit('git_commit',{message:'private phrase'}).includes('private phrase'));
  for(const branch of ['--force','HEAD','../x','refs/heads/main','x..y','x/.git','x.lock','x:y','x@{1}']){
    assert.throws(()=>validateGit('git_switch',{branch}));
    assert.throws(()=>validateGit('git_rebase',{onto:branch}));
  }
  for(const path of ['.git/config','../outside.c','/tmp/x.c','-x.c','.buffer512-trash/demo.c','secret.h']){
    assert.throws(()=>validateGit('git_stage',{paths:[path]}));
    assert.throws(()=>validateGit('git_diff',{path}));
  }
  for(const [name,args] of [
    ['git_reset',{}],['git_push',{force:true}],['git_fetch',{remote:'upstream'}],
    ['git_commit',{message:'   '}],['git_amend',{message:'bad\0message'}],
    ['git_log',{limit:51}],['git_reflog',{offset:-1}],['git_diff',{staged:1}],
    ['git_stage',{paths:[]}],['git_unstage',{paths:['a.c','a.c']}]
  ])assert.throws(()=>validateGit(name,args));
});

test('Git status, diff, stages, commits and history use the selected repository only',async t=>{
  const {call,git,initial,read,write}=await fixture(t);
  write('main.c','int modified;\n');
  write('extra.c','int separate;\n');
  const state=await call('git_status');
  assert.match(state,/main/);
  assert.match(state,/main\.c/);
  assert.match(state,/extra\.c/);
  assert.match(await call('git_diff',{path:'main.c'}),/\+int modified;/);
  const paths=['main.c'];
  await call('git_stage',{paths});
  assert.equal(git('diff','--cached','--name-only'),'main.c');
  assert.match(await call('git_diff',{staged:true}),/\+int modified;/);
  await call('git_unstage',{paths});
  assert.equal(git('diff','--cached','--name-only'),'');
  assert.equal(read('main.c'),'int modified;\n');
  await call('git_stage',{paths});
  await call('git_commit',{message:'Изменение main.c'});
  assert.equal(git('rev-parse','HEAD^'),initial);
  assert.equal(git('show','HEAD:main.c'),'int modified;');
  assert.equal(git('ls-files'),'main.c');
  assert.match(await call('git_log',{path:'main.c',limit:1}),/Изменение main\.c/);
  assert.match(await call('git_log',{branch:'main',limit:1,offset:1}),/Initial fixture/);
  assert.match(await call('git_reflog',{limit:3}),/Изменение main\.c/);
});

test('large diffs respect the UTF-8 byte limit and cancelled commands leave the index clean',async t=>{
  const {call,refused,write,git}=await fixture(t);
  write('main.c','// Привет, мир! 🌍\n'.repeat(3000));
  const text=await call('git_diff');
  assert.ok(Buffer.byteLength(text)<=15*1024);
  assert.match(text,/Привет/);
  assert.doesNotMatch(text,/\uFFFD/);
  assert.ok(text.isWellFormed());
  await refused('git_stage',{paths:['main.c']},{signal:AbortSignal.abort()});
  assert.equal(git('diff','--cached','--name-only'),'');
});

test('first commit supports unstage and an identity read from an isolated home',async t=>{
  const {tmp,call,git,write,refused,review}=await fixture(t);
  git('switch','-q','--orphan','blank');
  git('config','--unset','user.name');
  git('config','--unset','user.email');
  write('first.c','int first;\n');
  const paths=['first.c'];
  await call('git_stage',{paths});
  await call('git_unstage',{paths});
  assert.equal(git('ls-files'),'');
  await call('git_stage',{paths});
  await review(true);
  const home=process.env.HOME;
  try{
    process.env.HOME=tmp;
    await refused('git_commit',{message:'First'});
    fs.writeFileSync(join(tmp,'.gitconfig'),'[user]\nname = Temporary Author\nemail = user@example.invalid\n');
    await call('git_commit',{message:'First'});
  }finally{
    if(home===undefined)delete process.env.HOME;
    else process.env.HOME=home;
  }
  assert.equal(git('rev-list','--count','HEAD'),'1');
  assert.equal(git('log','-1','--format=%an <%ae>'),'Temporary Author <user@example.invalid>');
});

test('git_review checks staged and unstaged whitespace separately without changing the index',async t=>{
  const {git,write,review,initial}=await fixture(t);
  await review(false); // clean tree, no staged changes
  write('main.c','int staged;\n');
  assert.match(await review(false),/main\.c/);
  git('add','--','main.c');
  assert.match(await review(true),/main\.c/);
  write('main.c','int unstaged;  \n');
  const unstaged=await review(false);
  assert.match(unstaged,/main\.c:1/);
  assert.equal(git('show',':main.c'),'int staged;');
  git('add','--','main.c');
  const staged=await review(false);
  assert.match(staged,/main\.c:1/);
  assert.notEqual(staged,unstaged);
  write('main.c','int fixed;\n');
  assert.match(await review(false),/main\.c:1/); // staged warning still present
  git('add','--','main.c');
  await review(true);
  assert.equal(git('show',':main.c'),'int fixed;');
  assert.equal(git('rev-parse','HEAD'),initial);
  write('main.c','<<<<<<< ours\nint ours;\n=======\nint theirs;\n>>>>>>> theirs\n');
  git('add','--','main.c');
  assert.match(await review(false),/main\.c/);
});

test('amend preserves the message by default and replaces only the most recent local commit',async t=>{
  const {call,git,initial,write}=await fixture(t);
  await call('git_switch',{branch:'feature/test',create:true});
  assert.equal(git('branch','--show-current'),'feature/test');
  assert.match(await call('git_branches'),/feature\/test/);
  for(const [value,name,args,message] of [
    ['first','git_commit',{message:'First message'},'First message'],
    ['second','git_amend',{},'First message'],
    ['third','git_amend',{message:'Revised message'},'Revised message']
  ]){
    const head=git('rev-parse','HEAD');
    write('main.c',value+'\n');
    await call('git_stage',{paths:['main.c']});
    await call(name,args);
    assert.notEqual(git('rev-parse','HEAD'),head);
    assert.equal(git('rev-parse','HEAD^'),initial);
    assert.equal(git('show','HEAD:main.c'),value);
    assert.equal(git('log','-1','--format=%s'),message);
  }
  await call('git_switch',{branch:'main'});
  assert.equal(git('rev-parse','HEAD'),initial);
});

function diverge({git,commit},conflict){
  git('switch','-q','-c','topic');
  const topic=commit(conflict?'main.c':'extra.c','int topic;\n','Topic change');
  git('switch','-q','main');
  const main=commit('main.c','int upstream;\n','Main change');
  git('switch','-q','topic');
  return {topic,main};
}

test('rebase rejects dirty state, preserves local data and replays a clean branch',async t=>{
  const repo=await fixture(t);
  const {git,call,refused,read,write}=repo;
  const {topic,main}=diverge(repo,false);
  write('main.c','pending\n');
  await refused('git_rebase',{onto:'main'});
  assert.equal(git('rev-parse','HEAD'),topic);
  assert.equal(read('main.c'),'pending\n');
  write('main.c','int base;\n');
  await call('git_rebase',{onto:'main'});
  assert.equal(git('rev-parse','HEAD^'),main);
  assert.equal(read('main.c'),'int upstream;\n');
  assert.equal(read('extra.c'),'int topic;\n');
  assert.equal(git('branch','--show-current'),'topic');
  assert.equal(git('status','--porcelain'),'');
  await refused('git_rebase_continue');
  await refused('git_rebase_abort');
});

for(const abort of [true,false])test('rebase conflict can be '+(abort?'aborted':'resolved and continued without an editor'),async t=>{
  const repo=await fixture(t);
  const {git,call,refused,read,write}=repo;
  const {topic,main}=diverge(repo,true);
  await assert.rejects(call('git_rebase',{onto:'main'}),e=>e instanceof GitError&&/конфликт/i.test(e.message));
  assert.match(git('status','--porcelain'),/UU main\.c/);
  assert.match(await call('git_status'),/main\.c/);
  const report=await repo.review(false);
  assert.match(report,/main\.c:1 <<<<<<</);
  assert.match(report,/main\.c:3 =======/);
  assert.match(report,/main\.c:5 >>>>>>>/);
  if(abort){
    await call('git_rebase_abort');
    assert.equal(git('rev-parse','HEAD'),topic);
    assert.equal(read('main.c'),'int topic;\n');
  }else{
    await refused('git_rebase_continue');
    write('main.c','int resolved;\n');
    await call('git_stage',{paths:['main.c']});
    await repo.review(false); // rebase is active even after resolving the conflict
    await call('git_rebase_continue');
    assert.equal(git('rev-parse','HEAD^'),main);
    assert.equal(git('show','HEAD:main.c'),'int resolved;');
    assert.equal(git('log','-1','--format=%s'),'Topic change');
  }
  assert.equal(git('branch','--show-current'),'topic');
  assert.equal(git('status','--porcelain'),'');
});

test('rebase continuation refuses a todo containing non-pick commands',async t=>{
  const repo=await fixture(t);
  const {call,refused,write,read,git}=repo;
  diverge(repo,true);
  await refused('git_rebase',{onto:'main'});
  write('main.c','int resolved;\n');
  await call('git_stage',{paths:['main.c']});
  const todo='.git/rebase-merge/git-rebase-todo',before=git('rev-parse','HEAD');
  write(todo,'exec true\n');
  await refused('git_rebase_continue');
  assert.equal(git('rev-parse','HEAD'),before);
  assert.equal(read(todo),'exec true\n');
});

test('Git accepts literal filenames with spaces or Unicode but never evaluates patterns',async t=>{
  const {call,refused,write,git}=await fixture(t);
  const file='src/моя версия.c';
  write(file,'int example;\n');
  write('src/other.c','int other;\n');
  for(const path of ['*.c',':(glob)src/*.c','src/o?her.c','src/[o]ther.c','src/other.c\n']){
    await refused('git_stage',{paths:[file,path]});
  }
  assert.equal(git('diff','--cached','--name-only'),'');
  await call('git_stage',{paths:[file]});
  assert.equal(git('diff','--cached','--name-only','-z'),file+'\0');
  assert.match(await call('git_diff',{path:file,staged:true}),/\+int example;/);
  await call('git_unstage',{paths:[file]});
  assert.equal(git('diff','--cached','--name-only'),'');
});

test('untrusted Git filters and object alternates disable operations',async t=>{
  const {git,write,at,refused,call}=await fixture(t);
  git('config','filter.sample.clean','cat');
  await refused('git_status');
  await refused('git_stage',{paths:['main.c']});
  git('config','--unset','filter.sample.clean');
  for(const name of ['alternates','http-alternates']){
    const file='.git/objects/info/'+name;
    write(file,'');
    await refused('git_log');
    fs.unlinkSync(at(file));
  }
  assert.match(await call('git_status'),/main/);
});

test('secret-like source and commit messages are refused and redacted in Git output',async t=>{
  const {write,git,call,review,refused,initial}=await fixture(t);
  const sample='token = TEST_PLACEHOLDER_ONLY';
  write('main.c','int ok;\n// '+sample+'\n');
  const diff=await call('git_diff');
  assert.match(diff,/int ok/);
  assert.doesNotMatch(diff,/TEST_PLACEHOLDER_ONLY/);
  await refused('git_stage',{paths:['main.c']});
  assert.equal(git('diff','--cached','--name-only'),'');
  git('add','--','main.c');
  write('main.c','int fixed;\n'); // the unsafe version remains staged
  assert.doesNotMatch(await review(false),/TEST_PLACEHOLDER_ONLY/);
  assert.doesNotMatch(await call('git_diff',{staged:true}),/TEST_PLACEHOLDER_ONLY/);
  await refused('git_commit',{message:'Test commit'});
  await call('git_stage',{paths:['main.c']});
  await refused('git_commit',{message:sample});
  await refused('git_amend',{message:sample});
  assert.equal(git('rev-parse','HEAD'),initial);
});

test('Git refuses stale root identities, nested non-repositories and redirected files',async t=>{
  const {root,tmp,at,write,git,refused}=await fixture(t);
  await refused('git_status',{},{rootId:'wrong'});
  const outside=join(tmp,'outside.c');
  fs.writeFileSync(outside,'outside');
  fs.symlinkSync(outside,at('link.c'));
  await refused('git_stage',{paths:['link.c']});
  assert.equal(git('diff','--cached','--name-only'),'');
  write('nested/part.c','int nested;\n');
  const nested=at('nested');
  await assert.rejects(runGit(nested,'git_status',{},{rootId:await projectIdentity(nested)}));
  fs.renameSync(root,join(tmp,'old'));
  fs.mkdirSync(root);
  fs.symlinkSync(join(tmp,'old/.git'),at('.git'));
  await assert.rejects(runGit(root,'git_status',{},{rootId:await projectIdentity(root)}));
});

test('hidden paths and recovery files stay out of status and diff',async t=>{
  const {write,git,call}=await fixture(t);
  write('.hidden.c','original\n');
  git('add','--','.hidden.c');
  git('commit','-qm','Initial hidden file');
  write('.hidden.c','NEVER_SEND_CONTENT\n');
  write('.buffer512-trash/old/main.c','NEVER_SEND_CONTENT\n');
  write('main.c','int public_value;\n');
  for(const name of ['git_status','git_diff','git_review']){
    const result=await call(name);
    assert.match(result,/main\.c/);
    assert.doesNotMatch(result,/hidden|buffer512-trash|NEVER_SEND_CONTENT/);
  }
});

test('switch ignores only untracked recovery copies and leaves them intact',async t=>{
  const {write,call,git,read,refused,at}=await fixture(t);
  const recovery='.buffer512-trash/old/test.c';
  write(recovery,'prior version\n');
  await call('git_switch',{branch:'feature',create:true});
  assert.equal(git('branch','--show-current'),'feature');
  write('pending.c','new\n');
  await refused('git_switch',{branch:'main'});
  assert.equal(git('branch','--show-current'),'feature');
  fs.unlinkSync(at('pending.c'));
  await call('git_switch',{branch:'main'});
  assert.equal(git('branch','--show-current'),'main');
  assert.equal(read(recovery),'prior version\n');
  git('add','--',recovery);
  git('commit','-qm','Tracked backup');
  await refused('git_switch',{branch:'feature'});
  assert.equal(read(recovery),'prior version\n');
});

test('a removed directory ending in .c cannot stage hidden descendants',async t=>{
  const {commit,git,refused,at,call}=await fixture(t);
  const hidden='data.c/.hidden.c';
  commit(hidden,'hidden\n','Hidden file inside data directory');
  fs.rmSync(at('data.c'),{recursive:true});
  await refused('git_stage',{paths:['data.c']});
  assert.equal(git('diff','--cached','--name-only'),'');
  assert.equal(git('diff','--name-only'),hidden);
  fs.unlinkSync(at('main.c'));
  await call('git_stage',{paths:['main.c']});
  assert.equal(git('diff','--cached','--name-only'),'main.c');
  await call('git_unstage',{paths:['main.c']});
  assert.equal(git('diff','--cached','--name-only'),'');
});

test('project Git hooks cannot run on commit',async t=>{
  const {write,git,call,at}=await fixture(t);
  write('main.c','new\n');
  git('add','--','main.c');
  write('.git/hooks/pre-commit','#!/bin/sh\necho unexpected > hook-ran.txt\nexit 1\n');
  fs.chmodSync(at('.git/hooks/pre-commit'),0o700);
  try{await call('git_commit',{message:'No hooks'})}
  catch(e){assert.ok(e instanceof GitError,e.stack)}
  assert.ok(!fs.existsSync(at('hook-ran.txt')));
});

test('fetch, pull and push reject a local file remote without opening any network connection',async t=>{
  const {tmp,git,refused,initial}=await fixture(t);
  const origin=join(tmp,'origin.git');
  git('init','--bare','-q','-b','main',origin);
  git('remote','add','origin','file://'+origin);
  for(const op of ['git_fetch','git_pull','git_push'])await refused(op);
  assert.equal(git('rev-parse','HEAD'),initial);
  assert.equal(git('--git-dir='+origin,'for-each-ref'),'');
});

test('Git pushes, fetches and pulls with an isolated local transport, including mismatched upstream names',async t=>{
  const {tmp,root,git,commit,read,initial}=await fixture(t);
  const origin=join(tmp,'origin.git'),peer=join(tmp,'peer'),fakeSSH=join(tmp,'ssh');
  git('init','--bare','-q','-b','main',origin);
  git('remote','add','origin','git@host.invalid:fixture.git');
  // Never run an SSH client. The fixture accepts only two exact invocations
  // and uses local upload-pack/receive-pack with a fresh environment.
  fs.writeFileSync(fakeSSH,[
    '#!/bin/sh','set -eu','for cmd; do :; done','case "$cmd" in',
    '  "git-upload-pack \'fixture.git\'") tool=upload-pack;;',
    '  "git-receive-pack \'fixture.git\'") tool=receive-pack;;',
    '  *) exit 76;;',
    'esac',
    'exec /usr/bin/env -i PATH=/usr/bin:/bin HOME="$HOME" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null /usr/bin/git "$tool" "$BARE_REPO"',''
  ].join('\n'),{mode:0o700});
  const cp=require('node:child_process'),spawn=cp.spawn;
  const seen=[];
  t.mock.method(cp,'spawn',(command,args,options)=>{
    assert.equal(command,'/usr/bin/git');
    const env=options.env;
    if(env.GIT_ALLOW_PROTOCOL==='ssh'){
      assert.match(env.GIT_SSH_COMMAND,/BatchMode=yes/);
      assert.match(env.GIT_SSH_COMMAND,/StrictHostKeyChecking=yes/);
      assert.equal(env.SSH_AUTH_SOCK,process.env.SSH_AUTH_SOCK||undefined);
      assert.ok(args.includes('origin'));
      assert.ok(!args.some(a=>a.startsWith('--force')||a.startsWith('+')));
      seen.push(args.includes('push')?'push':'fetch');
      delete env.SSH_AUTH_SOCK;
      delete env.GIT_SSH_COMMAND;
      env.HOME=tmp;
      env.GIT_SSH=fakeSSH;
      env.BARE_REPO=origin;
    }else assert.equal(env.GIT_ALLOW_PROTOCOL,'');
    return spawn(command,args,options);
  });
  // Load a test-only copy whose destructured spawn uses the isolated transport.
  const key=require.resolve('./git-project.cjs'),cached=require.cache[key];
  let isolated;
  try{delete require.cache[key];isolated=require(key)}
  finally{require.cache[key]=cached}
  const rootId=await projectIdentity(root);
  const call=name=>isolated.runGit(root,name,{},{rootId});
  await call('git_push');
  assert.equal(git('rev-parse','--abbrev-ref','@{upstream}'),'origin/main');
  assert.equal(git('--git-dir='+origin,'rev-parse','HEAD'),initial);
  git('clone','-q',origin,peer);
  const peerGit=(...args)=>git('-C',peer,...args);
  peerGit('config','user.name','Local peer');
  peerGit('config','user.email','peer@example.invalid');
  function publish(value){
    fs.writeFileSync(join(peer,'main.c'),value+'\n');
    peerGit('commit','-qam',value);
    peerGit('push','-q','origin','main');
    return peerGit('rev-parse','HEAD');
  }
  const next=publish('next');
  await call('git_fetch');
  assert.equal(git('rev-parse','origin/main'),next);
  assert.equal(git('rev-parse','HEAD'),initial);
  await call('git_pull');
  assert.equal(read('main.c'),'next\n');
  git('switch','-q','-c','topic');
  git('branch','--set-upstream-to=origin/main');
  await assert.rejects(call('git_push'),isolated.GitError);
  const third=publish('third');
  await call('git_pull');
  assert.equal(git('rev-parse','HEAD'),third);
  const local=commit('main.c','local\n','Local divergent change');
  publish('remote');
  await assert.rejects(call('git_pull'),isolated.GitError);
  assert.equal(git('rev-parse','HEAD'),local);
  assert.deepEqual(seen,['push','fetch','fetch','fetch','fetch']);
});
