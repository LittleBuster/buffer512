'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {execFileSync}=require('node:child_process');
const {join,dirname}=require('node:path');
const {tmpdir}=require('node:os');
const {gitTools,gitReadOnly,validateGit}=require('../../dist/git/git-tools.cjs');
const {projectIdentity}=require('../../dist/edits/project-change.cjs');
const {runGit,GitError}=require('../../dist/git/git-project.cjs');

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
  const readers=['git_blame','git_branch_compare','git_branch_info','git_branches','git_conflict_details','git_diff',
    'git_diff_branches','git_diff_page','git_file_at_revision','git_log','git_reflog','git_review','git_search_history',
    'git_show','git_stash_list','git_status','git_tags'];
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
    ['git_stage',{paths:[]}],['git_unstage',{paths:['a.c','a.c']}],
    ['git_blame',{path:'a.c',start_line:10,end_line:9}],['git_blame',{path:'a.c',end_line:101}],
    ['git_blame',{path:'a.c',start_line:0}],['git_blame',{path:'a.c',commit:'main'}],
    ['git_show',{commit:'HEAD:secret.h'}],['git_show',{commit:'--all'}],
    ['git_diff_branches',{from:'main',to:'--cached'}],['git_diff_branches',{from:'main',to:'topic..next'}],
    ['git_cherry_pick',{commit:'HEAD~1'}],['git_cherry_pick',{commit:'aaaa'}],
    ['git_cherry_pick_continue',{strategy:'ours'}],['git_tag_create',{tag:'-f'}],
    ['git_tag_create',{tag:'test',force:true}],['git_tags',{tag:'not-read-only'}],
    ['git_stash',{action:'drop'}],['git_stash',{action:'save',index:0}],
    ['git_stash',{action:'apply',index:-1}],['git_stash',{action:'apply',message:'bad'}],
    ['git_stash_list',{action:'save'}],['git_restore',{paths:['a.c','b/.hidden.c']}]
  ])assert.throws(()=>validateGit(name,args));
});

test('commit inspection, blame and branch diff are independent of working tree edits',async t=>{
  const {commit,initial,git,write,call,refused}=await fixture(t);
  git('switch','-q','-c','topic');
  const next=commit('main.c','int base;\nint extra;\n','Second line\n\nA longer message');
  commit('nested/другой файл.c','int another;\n','Third file');
  write('main.c','int unsaved;\n');
  const first=await call('git_show',{commit:initial.slice(0,8)});
  assert.match(first,/Initial fixture/);
  assert.match(first,/\+int base;/);
  const show=await call('git_show',{commit:next,path:'main.c'});
  assert.match(show,/A longer message/);
  assert.match(show,/\+int extra;/);
  assert.doesNotMatch(show,/unsaved|another|example\.invalid/);
  const blame=await call('git_blame',{path:'main.c'});
  assert.ok(blame.includes(initial.slice(0,12)));
  assert.ok(blame.includes(next.slice(0,12)));
  assert.match(blame,/2 \w+ \d{4}-\d\d-\d\d Project Test .*int extra;/);
  assert.doesNotMatch(blame,/example\.invalid|unsaved/);
  const single=await call('git_blame',{path:'main.c',start_line:2,end_line:2});
  assert.match(single,/int extra;/);
  assert.doesNotMatch(single,/int base;/);
  await refused('git_blame',{path:'main.c',start_line:99});
  await refused('git_show',{commit:'abcdef01234567'});
  const args={from:'main',to:'topic'};
  const diff=await call('git_diff_branches',args);
  assert.match(diff,/\+int another;/);
  assert.match(diff,/\+int extra;/);
  assert.doesNotMatch(diff,/unsaved/);
  assert.doesNotMatch(await call('git_diff_branches',{...args,path:'main.c'}),/another/);
  assert.match(await call('git_diff_branches',{from:'topic',to:'main'}),/-int extra;/);
  assert.equal(git('status','--porcelain'),'M main.c');
});

test('historical views filter private paths, links, directory-to-file replacements and secrets',async t=>{
  const {call,refused,write,git,at,commit}=await fixture(t);
  commit('data.c/.hidden.c','NEVER_SEND_CHILD\n','Children');
  git('switch','-q','-c','topic');
  fs.rmSync(at('data.c'),{recursive:true});
  write('data.c','int valid;\n');
  write('main.c','int changed;\n');
  write('secret.h','NEVER_SEND_SECRET\n');
  write('tokenized.c','token = NEVER_SEND_TOKEN\n');
  fs.symlinkSync('NEVER_SEND_PATH',at('link.c'));
  git('add','-A');
  git('commit','-qm','Inspection');
  for(const [name,args] of [['git_show',{commit:'HEAD'}],['git_diff_branches',{from:'main',to:'topic'}]]){
    const text=await call(name,args);
    assert.match(text,/int changed;/);
    assert.doesNotMatch(text,/NEVER_SEND|secret\.h|\.hidden\.c|link\.c/);
    assert.doesNotMatch(await call(name,{...args,path:'data.c'}),/NEVER_SEND|\.hidden/);
  }
  await refused('git_blame',{path:'link.c'});
  await refused('git_blame',{path:'tokenized.c'});
});

test('lightweight and annotated tags remain local, stable and page independently',async t=>{
  const {initial,commit,git,call,refused}=await fixture(t);
  const now=commit('main.c','int later;\n','Second');
  await call('git_tag_create',{tag:'v2.0',message:'Local release'});
  await call('git_tag_create',{tag:'v1.0',commit:initial.slice(0,10)});
  assert.equal(git('cat-file','-t','v2.0'),'tag');
  assert.equal(git('cat-file','-t','v1.0'),'commit');
  assert.equal(git('rev-parse','v2.0^{}'),now);
  assert.equal(await call('git_tags',{limit:1}),'v1.0 '+initial);
  assert.equal(await call('git_tags',{offset:1}),'v2.0 '+now);
  await refused('git_tag_create',{tag:'v1.0'});
  await refused('git_tag_create',{tag:'blocked',message:'password = TEST_ONLY'});
  assert.equal(git('rev-parse','v1.0'),initial);
  assert.equal(git('tag','--list'),'v1.0\nv2.0');
});

test('cherry-pick transfers exactly one commit into a clean branch',async t=>{
  const repo=await fixture(t);
  const {call,git,write,read,refused}=repo;
  const {main,topic}=diverge(repo,false);
  const commit=main.slice(0,9);
  write('extra.c','int pending;\n');
  await refused('git_cherry_pick',{commit});
  assert.equal(git('rev-parse','HEAD'),topic);
  write('extra.c','int topic;\n');
  await call('git_cherry_pick',{commit});
  assert.equal(git('rev-parse','HEAD^'),topic);
  assert.equal(git('log','-1','--format=%s'),'Main change');
  assert.equal(read('main.c'),'int upstream;\n');
  assert.equal(read('extra.c'),'int topic;\n');
  assert.equal(git('status','--porcelain'),'');
  await refused('git_cherry_pick_continue');
  await refused('git_cherry_pick_abort');
});

for(const abort of [true,false])test('single cherry-pick conflict can be '+(abort?'aborted':'resolved and continued'),async t=>{
  const repo=await fixture(t);
  const {call,review,refused,read,write,git}=repo;
  const {main,topic}=diverge(repo,true);
  await assert.rejects(call('git_cherry_pick',{commit:main}),e=>e instanceof GitError&&/git_cherry_pick_continue/.test(e.message));
  assert.match(await review(false),/cherry-pick/);
  assert.match(await call('git_status'),/UU main\.c/);
  await refused('git_cherry_pick_continue');
  if(abort){
    await call('git_cherry_pick_abort');
    assert.equal(git('rev-parse','HEAD'),topic);
    assert.equal(read('main.c'),'int topic;\n');
  }else{
    write('main.c','int resolved;\n');
    await call('git_stage',{paths:['main.c']});
    await call('git_cherry_pick_continue');
    assert.equal(git('rev-parse','HEAD^'),topic);
    assert.equal(read('main.c'),'int resolved;\n');
    assert.equal(git('log','-1','--format=%s'),'Main change');
  }
  assert.equal(git('status','--porcelain'),'');
});

test('stash saves only tracked changes, restores the requested index and keeps the entry',async t=>{
  const {call,git,write,read,at,refused}=await fixture(t);
  await refused('git_stash',{action:'save'});
  write('main.c','int staged;\n');
  git('add','main.c');
  write('main.c','int unstaged;\n');
  write('pending.c','int pending;\n');
  write('.buffer512-trash/old/test.c','int unchanged;\n');
  await call('git_stash',{action:'save',message:'First copy'});
  assert.equal(read('main.c'),'int base;\n');
  assert.equal(read('pending.c'),'int pending;\n');
  assert.equal(git('show',':main.c'),'int base;');
  await refused('git_stash',{action:'apply'});
  fs.unlinkSync(at('pending.c'));
  write('main.c','int later;\n');
  await call('git_stash',{action:'save',message:'Second copy'});
  assert.match(await call('git_stash_list',{limit:1}),/stash@\{0\}.*Second copy/);
  assert.match(await call('git_stash_list',{offset:1}),/stash@\{1\}.*First copy/);
  await refused('git_stash',{action:'apply',index:99});
  await call('git_stash',{action:'apply',index:1});
  assert.equal(read('main.c'),'int unstaged;\n');
  assert.equal(git('show',':main.c'),'int staged;');
  assert.equal(git('stash','list').split('\n').length,2);
  assert.equal(read('.buffer512-trash/old/test.c'),'int unchanged;\n');
});

test('stash restores staged additions and deletions, with untouched private checkpoints',async t=>{
  const {call,git,write,read,at}=await fixture(t);
  const checkpoints='.buffer512-checkpoints/checkpoint/recovery.c';
  write(checkpoints,'private\n');
  write('another file.c','int added;\n');
  git('add','--','another file.c');
  git('rm','-q','--','main.c');
  const before=git('diff','--cached');
  await call('git_stash',{action:'save'});
  assert.equal(read('main.c'),'int base;\n');
  assert.equal(fs.existsSync(at('another file.c')),false);
  assert.doesNotMatch(git('ls-tree','-r','stash@{0}'),/recovery/);
  await call('git_stash',{action:'apply'});
  assert.equal(read('another file.c'),'int added;\n');
  assert.equal(fs.existsSync(at('main.c')),false);
  assert.equal(git('diff','--cached'),before);
  assert.equal(read(checkpoints),'private\n');
});

test('pick protects ignored files and never continues an external multi-pick sequencer',async t=>{
  const {call,refused,read,write,at,git,initial,commit}=await fixture(t);
  git('switch','-q','-c','topic');
  const addition=commit('ignored.c','int from_topic;\n','Add file');
  git('switch','-q','main');
  write('.git/info/exclude','ignored.c\n');
  write('ignored.c','int local;\n');
  await refused('git_cherry_pick',{commit:addition});
  assert.equal(read('ignored.c'),'int local;\n');
  assert.equal(git('rev-parse','HEAD'),initial);
  write('.git/CHERRY_PICK_HEAD',addition+'\n');
  write('.git/sequencer/todo','pick '+addition+'\n');
  await refused('git_cherry_pick_continue');
  await refused('git_cherry_pick_abort');
  assert.equal(git('rev-parse','HEAD'),initial);
  assert.equal(read('.git/sequencer/todo'),'pick '+addition+'\n');
  assert.match(await call('git_status'),/cherry-pick/);
  assert.ok(fs.existsSync(at('.git/CHERRY_PICK_HEAD')));
});

test('stash and pick refuse out-of-scope or unsupported changes before touching the worktree',async t=>{
  const {initial,call,git,write,read,at,commit,refused}=await fixture(t);
  git('switch','-q','-c','feature');
  const hidden=commit('.hidden.c','other\n','Hidden');
  git('switch','-q','main');
  await refused('git_cherry_pick',{commit:hidden});
  assert.equal(git('rev-parse','HEAD'),initial);
  assert.ok(!fs.existsSync(at('.hidden.c')));
  write('main.c','token = REDACTED_EXAMPLE\n');
  await refused('git_stash',{action:'save'});
  assert.equal(git('stash','list'),'');
  write('main.c','int base;\n');
  write('secret.c','untracked\n');
  git('stash','push','-q','-u');
  await refused('git_stash',{action:'apply'});
  assert.ok(!fs.existsSync(at('secret.c')));
  assert.equal(read('main.c'),'int base;\n');
  assert.match(await call('git_stash_list'),/stash@\{0\}/);
});

test('restore uses the index or a chosen commit, retains backups and preserves Git staging',async t=>{
  const {at,initial,git,read,write,call}=await fixture(t);
  write('main.c','int staged;\n');
  git('add','--','main.c');
  write('main.c','int current;\r\n');
  const paths=['main.c'];
  const report=await call('git_restore',{paths});
  assert.match(report,/резервная копия/);
  assert.equal(read('main.c'),'int staged;\n');
  const [backup]=fs.readdirSync(at('.buffer512-trash'));
  assert.equal(read('.buffer512-trash/'+backup+'/main.c'),'int current;\r\n');
  await call('git_restore',{paths,commit:initial});
  assert.equal(read('main.c'),'int base;\n');
  assert.equal(git('show',':main.c'),'int staged;');
  fs.unlinkSync(at('main.c'));
  await call('git_restore',{paths,commit:'HEAD'});
  assert.equal(read('main.c'),'int base;\n');
  assert.equal(git('show',':main.c'),'int staged;');
});

test('stage, restore and commit large UTF-8 blobs without truncating the source or its backup',async t=>{
  const {at,write,read,git,call}=await fixture(t);
  const paths=['main.c','empty.c'];
  const original=('// Тест '+'x'.repeat(120)+'\n').repeat(32768)+'int last;';
  assert.ok(Buffer.byteLength(original)>4*1024*1024);
  write('main.c',original);
  write('empty.c','');
  await call('git_stage',{paths});
  const staged=git('rev-parse',':main.c');
  const changed='// changed\r\n'.repeat(100000);
  write('main.c',changed);
  fs.unlinkSync(at('empty.c'));
  await call('git_restore',{paths});
  assert.equal(read('main.c'),original);
  assert.equal(read('empty.c'),'');
  const [backup]=fs.readdirSync(at('.buffer512-trash'));
  assert.equal(read('.buffer512-trash/'+backup+'/main.c'),changed);
  await call('git_commit',{message:'Large source'});
  assert.equal(git('rev-parse','HEAD:main.c'),staged);
});

test('commit checks every staged batch even when the total exceeds 8 MiB',async t=>{
  const {write,git,refused,call,initial}=await fixture(t);
  const paths=['one.c','two.c','z.c'];
  const body=('// '+'a'.repeat(124)+'\n').repeat(24576);
  for(const path of paths)write(path,'// '+path+'\n'+body+(path==='z.c'?'\0':''));
  git('add','--',...paths);
  const args={message:'Large staged batch'};
  await refused('git_commit',args);
  assert.equal(git('rev-parse','HEAD'),initial);
  write('z.c',body);
  git('add','--','z.c');
  await call('git_commit',args);
  assert.equal(git('rev-parse','HEAD^'),initial);
});

test('restore preflights every path, symlink, source text and backup permission before replacing any file',async t=>{
  const {at,write,read,commit,refused,git}=await fixture(t);
  commit('second.c','int good;\n','Second');
  write('main.c','int keep;\n');
  await refused('git_restore',{paths:['main.c','unknown.c']});
  assert.equal(read('main.c'),'int keep;\n');
  fs.unlinkSync(at('second.c'));
  fs.symlinkSync('main.c',at('second.c'));
  const paths=['main.c','second.c'];
  await refused('git_restore',{paths});
  assert.equal(read('main.c'),'int keep;\n');
  fs.unlinkSync(at('second.c'));
  write('second.c','not a text file\0');
  await refused('git_restore',{paths});
  assert.equal(read('main.c'),'int keep;\n');
  write('second.c','int keep2;\n');
  write('.buffer512-trash','not a directory\n');
  await refused('git_restore',{paths});
  assert.equal(read('main.c'),'int keep;\n');
  assert.equal(read('second.c'),'int keep2;\n');
  assert.equal(git('show',':second.c'),'int good;');
});

test('restore only changes the executable bit and never overwrites an untracked replacement',async t=>{
  const {git,at,write,call,refused,read}=await fixture(t);
  const paths=['main.c'];
  git('update-index','--chmod=+x','--','main.c');
  fs.chmodSync(at('main.c'),0o600);
  await call('git_restore',{paths});
  assert.equal(fs.statSync(at('main.c')).mode&0o777,0o700);
  await call('git_restore',{paths,commit:'HEAD'});
  assert.equal(fs.statSync(at('main.c')).mode&0o777,0o600);
  git('rm','-q','-f','--','main.c');
  write('main.c','int untracked;\n');
  await refused('git_restore',{paths,commit:'HEAD'});
  assert.equal(read('main.c'),'int untracked;\n');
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

test('stage and unstage complete collections and commit more than 1024 distinct blobs',async t=>{
  const {call,write,git}=await fixture(t);
  // Fits the MCP request, but needs more than one read-only argv group.
  const paths=Array.from({length:1025},(_,i)=>'x'.repeat(52)+'-'+i+'.c');
  for(const [i,path] of paths.entries())write(path,'int value_'+i+';\n');
  await call('git_stage',{paths});
  assert.equal(git('diff','--cached','--name-only').split('\n').length,paths.length);
  await call('git_unstage',{paths});
  assert.equal(git('diff','--cached','--name-only'),'');
  await call('git_stage',{paths});
  await call('git_commit',{message:'Many sources'});
  assert.equal(git('ls-tree','--name-only','HEAD').split('\n').length,paths.length+1);
});

test('stash and restore work on more than 100 files without omitting any path',async t=>{
  const {call,write,git,at,read}=await fixture(t);
  const paths=Array.from({length:101},(_,i)=>'unit-'+i+'.c');
  for(const path of paths)write(path,'// '+path+'\n');
  git('add','--',...paths);
  git('commit','-qm','Initial sources');
  for(const path of paths)write(path,'// changed\n');
  await call('git_stash',{action:'save'});
  assert.equal(git('diff','--name-only'),'');
  for(const path of paths)fs.unlinkSync(at(path));
  await call('git_restore',{paths});
  for(const path of paths)assert.equal(read(path),'// '+path+'\n');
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

for(const dir of ['.buffer512-trash','.buffer512-checkpoints'])test('switch ignores only untracked recovery copies in '+dir,async t=>{
  const {write,call,git,read,refused,at}=await fixture(t);
  const recovery=dir+'/old/test.c';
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
  git('switch','-q','feature');
  await refused('git_switch',{branch:'main'});
  assert.equal(git('branch','--show-current'),'feature');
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
  const cleanupRef='refs/heads/cleanup';
  const bare=(...args)=>git('--git-dir='+origin,...args);
  let beforeDelete;
  t.mock.method(cp,'spawn',(command,args,options)=>{
    assert.equal(command,'/usr/bin/git');
    const env=options.env;
    if(env.GIT_ALLOW_PROTOCOL==='ssh'){
      assert.match(env.GIT_SSH_COMMAND,/BatchMode=yes/);
      assert.match(env.GIT_SSH_COMMAND,/StrictHostKeyChecking=yes/);
      assert.equal(env.SSH_AUTH_SOCK,process.env.SSH_AUTH_SOCK||undefined);
      assert.ok(args.includes('origin'));
      if(args.includes(':'+cleanupRef)){
        assert.deepEqual(args.slice(args.indexOf('push')),['push','--no-verify','--recurse-submodules=no',
          '--force-with-lease='+cleanupRef+':'+initial,'origin',':'+cleanupRef]);
        seen.push('delete');
        beforeDelete?.();
      }else{
        assert.ok(!args.some(a=>a.startsWith('--force')||a.startsWith('+')||a==='-f'));
        seen.push(args.includes('push')?'push':args.includes('ls-remote')?'ls-remote':'fetch');
      }
      delete env.SSH_AUTH_SOCK;
      delete env.GIT_SSH_COMMAND;
      env.HOME=tmp;
      env.GIT_SSH=fakeSSH;
      env.BARE_REPO=origin;
    }else assert.equal(env.GIT_ALLOW_PROTOCOL,'');
    return spawn(command,args,options);
  });
  // Load a test-only copy whose destructured spawn uses the isolated transport.
  const key=require.resolve('../../dist/git/git-project.cjs'),cached=require.cache[key];
  let isolated;
  try{delete require.cache[key];isolated=require(key)}
  finally{require.cache[key]=cached}
  const rootId=await projectIdentity(root);
  const call=(name,args={})=>isolated.runGit(root,name,args,{rootId});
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
  git('update-ref','refs/remotes/origin/obsolete',initial);
  await call('git_fetch');
  assert.equal(git('rev-parse','origin/main'),next);
  assert.equal(git('rev-parse','origin/obsolete'),initial);
  await call('git_fetch',{prune:true});
  assert.equal(git('branch','--remotes','--list','origin/obsolete'),'');
  assert.equal(git('rev-parse','HEAD'),initial);
  await call('git_pull');
  assert.equal(read('main.c'),'next\n');
  git('switch','-q','-c','topic');
  git('branch','--set-upstream-to=origin/main');
  await assert.rejects(call('git_push'),isolated.GitError);
  const third=publish('third');
  await call('git_pull');
  assert.equal(git('rev-parse','HEAD'),third);
  assert.deepEqual(seen.splice(0),['push','fetch','fetch','fetch','fetch']);

  git('branch','cleanup',initial);
  await call('git_push',{branch:'cleanup'});
  assert.equal(git('branch','--show-current'),'topic');
  assert.equal(git('rev-parse','--abbrev-ref','cleanup@{upstream}'),'origin/cleanup');
  assert.equal(bare('rev-parse',cleanupRef),initial);
  assert.deepEqual(seen.splice(0),['push']);

  const remove=(branch,expected_head)=>call('git_branch_delete',{branch:'origin/'+branch,remote:true,expected_head});
  await assert.rejects(remove('cleanup',third),isolated.GitError);
  await assert.rejects(remove('main',third),isolated.GitError); // current upstream
  assert.deepEqual(seen,[]);
  git('branch','--unset-upstream');
  await assert.rejects(remove('main',third),isolated.GitError); // origin HEAD
  assert.deepEqual(seen.splice(0),['ls-remote']);
  assert.equal(bare('rev-parse','refs/heads/main'),third);
  git('branch','--set-upstream-to=origin/main');

  // The tracking ref is stale, then a second writer races the checked deletion.
  bare('update-ref',cleanupRef,third,initial);
  await assert.rejects(remove('cleanup',initial),isolated.GitError);
  assert.deepEqual(seen.splice(0),['ls-remote']);
  assert.equal(bare('rev-parse',cleanupRef),third);
  bare('update-ref',cleanupRef,initial,third);
  beforeDelete=()=>bare('update-ref',cleanupRef,third,initial);
  await assert.rejects(remove('cleanup',initial),isolated.GitError);
  beforeDelete=undefined;
  assert.deepEqual(seen.splice(0),['ls-remote','delete']);
  assert.equal(bare('rev-parse',cleanupRef),third);
  bare('update-ref',cleanupRef,initial,third);
  await remove('cleanup',initial);
  assert.deepEqual(seen.splice(0),['ls-remote','delete']);
  assert.equal(bare('branch','--list','cleanup'),'');
  assert.equal(git('rev-parse',cleanupRef),initial);

  const local=commit('main.c','local\n','Local divergent change');
  publish('remote');
  await assert.rejects(call('git_pull'),isolated.GitError);
  assert.equal(git('rev-parse','HEAD'),local);
  assert.deepEqual(seen,['fetch']);
});

test('index window follows a session switch, external refresh and reopening the same working tree',async t=>{
  const {createIndex}=require('../../dist/project/project-index.cjs');
  const {createOperations}=require('../../dist/mcp/session-operations.cjs');
  const {root,tmp,git,commit}=await fixture(t);
  git('switch','-q','-c','feature');
  commit('driver.c','#define CHIP 1\nint probe(void) { return CHIP; }\n','Add driver');
  git('switch','-q','main');
  const rootId=await projectIdentity(root);
  const signal=new AbortController().signal;
  const open=()=>createIndex(root,{rootId,home:tmp,signal});
  const execute=createOperations({runGit,projectIdentity});
  const ctx={root,rootId,signal,index:open()};
  try{
    const before=await ctx.index.query('project_summary');
    assert.equal(before.indexStatus.files,1);
    await execute(ctx,'git_switch',{branch:'feature'});
    const next=await ctx.index.query('project_summary');
    assert.equal(next.indexStatus.files,2);
    assert.equal(next.indexStatus.functions,1);
    assert.equal(next.indexStatus.macros,1);
    assert.ok(next.revision>before.revision);
    await ctx.index.close();
    ctx.index=open();
    const cached=await ctx.index.query('project_summary');
    assert.equal(cached.revision,next.revision);
    assert.equal(cached.indexStatus.functions,1);
    git('switch','-q','main');
    const refreshed=await ctx.index.query('project_summary',{refresh:true});
    assert.equal(refreshed.indexStatus.files,1);
    assert.equal(refreshed.indexStatus.functions,0);
    assert.equal(refreshed.indexStatus.macros,0);
    assert.ok(refreshed.revision>next.revision);
  }finally{await ctx.index.close()}
});
