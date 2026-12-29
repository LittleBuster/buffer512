'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {execFileSync}=require('node:child_process');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {validateGit,gitReadOnly}=require('../../dist/git/git-tools.cjs');
const {projectIdentity}=require('../../dist/edits/project-change.cjs');
const {runGit,GitError}=require('../../dist/git/git-project.cjs');

// Each fixture owns its refs. Populate remote-tracking refs locally, without
// cloning, fetching, authenticating or touching the developer's checkout.
async function fixture(t){
  const tmp=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-branches-')));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const root=join(tmp,'project');
  fs.mkdirSync(root);
  const env={PATH:'/usr/bin:/bin',HOME:tmp,LANG:'C',GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_GLOBAL:'/dev/null',GIT_ATTR_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0'};
  const git=(...args)=>execFileSync('git',args,{cwd:root,env,encoding:'utf8',timeout:10000,stdio:'pipe'}).trim();
  const current=()=>git('branch','--show-current');
  const ref=name=>git('rev-parse','--verify',name);
  const heads=()=>git('for-each-ref','--format=%(refname) %(objectname) %(upstream)');
  const write=text=>fs.writeFileSync(join(root,'main.c'),text);
  function commit(value,message){
    write('int '+value+';\n');
    git('add','--','main.c');
    git('commit','-qm',message);
    return ref('HEAD');
  }
  git('init','-q','-b','main');
  git('config','user.name','Branches Test');
  git('config','user.email','branches@example.invalid');
  const base=commit('base','Common ancestor');
  git('remote','add','origin','git@host.invalid:fixture.git');
  git('update-ref','refs/remotes/origin/main',base);
  const rootId=await projectIdentity(root);
  async function run(name,args={}){
    const result=await runGit(root,name,args,{rootId});
    assert.equal(typeof result.text,'string');
    assert.ok(!JSON.stringify(result).includes(tmp));
    return result;
  }
  const refused=async(name,args)=>assert.rejects(run(name,args),GitError);
  return {root,git,current,ref,heads,write,commit,base,run,refused};
}

test('branch tools distinguish inspection from mutations and reject unsafe arguments',()=>{
  for(const name of ['git_branch_info','git_branch_compare'])assert.ok(gitReadOnly(name));
  for(const op of ['create','rename','delete','upstream'])assert.ok(!gitReadOnly('git_branch_'+op));
  const branch='demo';
  for(const [name,args] of [
    ['git_branches',{scope:'any'}],
    ['git_branches',{offset:-1}],
    ['git_branches',{limit:0}],
    ['git_branch_info',{branch:'--list'}],
    ['git_branch_compare',{from:'main',to:'topic..main'}],
    ['git_branch_create',{branch,commit:'HEAD~1'}],
    ['git_branch_create',{branch,from:'main',commit:'HEAD'}],
    ['git_branch_create',{branch,from:'main',track:true}],
    ['git_branch_create',{branch,track:true}],
    ['git_switch',{branch,from:'main'}],
    ['git_switch',{branch,create:true,from:'origin/main',commit:'HEAD'}],
    ['git_switch',{branch,create:true,commit:'HEAD',track:true}],
    ['git_branch_rename',{branch,new_branch:'--force'}],
    ['git_branch_delete',{branch,force:true}],
    ['git_branch_delete',{branch:'origin/demo',remote:true}],
    ['git_branch_delete',{branch:'origin/demo',remote:true,expected_head:'abcdef0123'}],
    ['git_branch_delete',{branch,remote:true,expected_head:'a'.repeat(40)}],
    ['git_branch_upstream',{branch,upstream:'main'}],
    ['git_branch_upstream',{branch,upstream:'origin/../other'}],
    ['git_branch_upstream',{branch,upstream:false}],
    ['git_branch_upstream',{branch}]
  ])assert.throws(()=>validateGit(name,args),name+' '+JSON.stringify(args));
});

test('branch listing filters before paging and excludes remote HEAD aliases',async t=>{
  const {git,base,run}=await fixture(t);
  for(const name of ['alpha','feature/b','feature/a'])git('branch',name);
  git('update-ref','refs/remotes/origin/feature/c',base);
  git('symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main');
  const list=async args=>(await run('git_branches',args)).text;
  const local=await list({scope:'local'});
  assert.match(local,/\* main /);
  assert.doesNotMatch(local,/origin\//);
  const remote=await list({scope:'remote'});
  assert.match(remote,/origin\/feature\/c/);
  assert.match(remote,/origin\/main/);
  assert.doesNotMatch(remote,/HEAD|alpha|feature\/[ab]/);
  assert.match(await list({prefix:'origin/feature/'}),/^\s*origin\/feature\/c [^\n]+$/);
  const page={scope:'local',prefix:'feature/',limit:1};
  assert.match(await list(page),/^\s*feature\/a [^\n]+$/);
  assert.match(await list({...page,offset:1}),/^\s*feature\/b [^\n]+$/);
  assert.doesNotMatch(await list({...page,offset:2}),/feature\//);
});

test('create branches from HEAD, a local branch or a commit, with or without checkout',async t=>{
  const {run,refused,git,current,base,commit,ref,heads}=await fixture(t);
  const tip=commit('newer','Newer main');
  await run('git_branch_create',{branch:'feature/new'});
  await run('git_branch_create',{branch:'release',commit:base.slice(0,10)});
  await run('git_branch_create',{branch:'candidate',from:'release'});
  assert.equal(current(),'main');
  assert.equal(ref('feature/new'),tip);
  for(const name of ['release','candidate'])assert.equal(ref(name),base);
  assert.equal(git('status','--porcelain'),'');
  const before=heads();
  await refused('git_branch_create',{branch:'release',from:'main'});
  await refused('git_branch_create',{branch:'bad',from:'missing'});
  await refused('git_switch',{branch:'bad',create:true,commit:'abcdef01234567'});
  assert.equal(heads(),before);
  assert.equal(current(),'main');
  await run('git_switch',{branch:'from-base',create:true,commit:base});
  assert.equal(current(),'from-base');
  assert.equal(ref('HEAD'),base);
  await run('git_switch',{branch:'from-feature',create:true,from:'feature/new'});
  assert.equal(current(),'from-feature');
  assert.equal(ref('HEAD'),tip);
  assert.equal(git('status','--porcelain'),'');
});

test('checkout from a commit ID protects the same recovery directories as checkout by branch',async t=>{
  const {root,git,current,heads,refused}=await fixture(t);
  git('switch','-q','-c','old');
  const recovery=join(root,'.buffer512-checkpoints');
  fs.mkdirSync(recovery);
  fs.writeFileSync(join(recovery,'file.c'),'int old;\n');
  git('add','--','.buffer512-checkpoints');
  git('commit','-qm','Previous checkout with a tracked checkpoint');
  const commit=git('rev-parse','HEAD');
  git('switch','-q','main');
  const before=heads();
  for(const start of [{from:'old'},{commit}]){
    await refused('git_switch',{branch:'attempt',create:true,...start});
    assert.equal(current(),'main');
    assert.equal(heads(),before);
    assert.equal(fs.existsSync(recovery),false);
  }
});

test('tracking origin is explicit and survives a rename, including the checked-out branch',async t=>{
  const {run,refused,git,current,base,commit,ref,heads}=await fixture(t);
  const tip=commit('local','Independent local change');
  git('update-ref','refs/remotes/origin/release',tip);
  const upstream=name=>git('for-each-ref','--format=%(upstream)','refs/heads/'+name);
  await run('git_branch_create',{branch:'untracked',from:'origin/main',track:false});
  assert.equal(upstream('untracked'),'');
  assert.equal(ref('untracked'),base);
  await run('git_branch_create',{branch:'tracked',from:'origin/main',track:true});
  assert.equal(upstream('tracked'),'refs/remotes/origin/main');
  assert.equal(current(),'main');
  await run('git_branch_rename',{branch:'tracked',new_branch:'other'});
  assert.equal(upstream('other'),'refs/remotes/origin/main');
  assert.equal(current(),'main');
  await run('git_switch',{branch:'dev',create:true,from:'origin/main',track:true});
  assert.equal(current(),'dev');
  assert.equal(ref('HEAD'),base);
  assert.equal(upstream('dev'),'refs/remotes/origin/main');
  await run('git_branch_rename',{branch:'dev',new_branch:'feature/next-revision'});
  assert.equal(current(),'feature/next-revision');
  assert.equal(upstream(current()),'refs/remotes/origin/main');
  await run('git_branch_upstream',{branch:current(),upstream:'origin/release'});
  assert.equal(upstream(current()),'refs/remotes/origin/release');
  const before=heads();
  await refused('git_branch_rename',{branch:current(),new_branch:'main'});
  await refused('git_branch_upstream',{branch:current(),upstream:'origin/missing'});
  await refused('git_switch',{branch:'bad',create:true,from:'origin/missing',track:true});
  assert.equal(heads(),before);
  await run('git_branch_upstream',{branch:current(),upstream:null});
  assert.equal(upstream(current()),'');
  assert.equal(ref('HEAD'),base);
  assert.equal(ref('refs/remotes/origin/release'),tip);
});

test('local deletion rejects the current branch and unmerged work even if its upstream contains it',async t=>{
  const {git,current,base,commit,run,refused,heads}=await fixture(t);
  git('switch','-q','-c','pending');
  const tip=commit('pending','Unique local commit');
  git('update-ref','refs/remotes/origin/pending',tip);
  git('branch','--set-upstream-to=origin/pending','pending');
  git('switch','-q','main');
  const before=heads();
  for(const branch of ['main','pending','origin/pending','missing'])await refused('git_branch_delete',{branch});
  assert.equal(heads(),before);
  git('merge','--ff-only','-q','pending');
  await run('git_branch_delete',{branch:'pending'});
  assert.equal(git('branch','--list','pending'),'');
  assert.equal(current(),'main');
  assert.equal(git('rev-parse','HEAD'),tip);
  assert.equal(git('rev-parse','origin/pending'),tip);
  assert.equal(git('rev-parse','origin/main'),base);
});

test('compare and inspect diverged branches without checking them out or including dirty edits',async t=>{
  const {run,refused,git,write,commit,current,heads,base}=await fixture(t);
  git('switch','-q','-c','topic');
  const left=commit('topic','Only on topic');
  git('switch','-q','main');
  commit('main1','First on main');
  const right=commit('main2','Second on main');
  git('update-ref','refs/remotes/origin/topic',left);
  git('branch','--set-upstream-to=origin/topic','main');
  write('int private_dirty_edit;\n');
  const before=heads();
  const info=await run('git_branch_info');
  assert.equal(info.branch,'main');
  assert.equal(info.current,true);
  assert.equal(info.head,right);
  assert.equal(info.upstream,'origin/topic');
  assert.equal(info.ahead,2);
  assert.equal(info.behind,1);
  const other=await run('git_branch_info',{branch:'topic'});
  assert.equal(other.branch,'topic');
  assert.equal(other.current,false);
  assert.equal(other.head,left);
  assert.equal(other.upstream,null);
  assert.equal(other.ahead,null);
  assert.equal(other.behind,null);
  const comparison=await run('git_branch_compare',{from:'origin/topic',to:'main'});
  assert.equal(comparison.mergeBase,base);
  assert.equal(comparison.ahead,2);
  assert.equal(comparison.behind,1);
  for(const title of ['Only on topic','First on main','Second on main'])assert.ok(comparison.text.includes(title));
  assert.doesNotMatch(comparison.text,/Common ancestor|private_dirty_edit/);
  const page=await run('git_branch_compare',{from:'main',to:'topic',offset:1,limit:1});
  assert.equal(page.ahead,1);
  assert.equal(page.behind,2);
  assert.equal(page.text.match(/Only on topic|First on main|Second on main/g)?.length,1);
  await refused('git_branch_info',{branch:'missing'});
  await refused('git_branch_compare',{from:'main',to:'missing'});
  await refused('git_switch',{branch:'dirty',create:true,from:'topic'});
  assert.equal(current(),'main');
  assert.equal(heads(),before);
  assert.equal(git('status','--porcelain'),'M main.c');
});

test('comparison handles unrelated histories and redacts sensitive commit subjects',async t=>{
  const {git,commit,run}=await fixture(t);
  git('switch','-q','--orphan','independent');
  commit('independent','password = NEVER_SEND_THIS');
  const result=await run('git_branch_compare',{from:'main',to:'independent'});
  assert.equal(result.mergeBase,null);
  assert.equal(result.ahead,1);
  assert.equal(result.behind,1);
  assert.match(result.text,/Common ancestor/);
  assert.doesNotMatch(result.text,/NEVER_SEND_THIS/);
});

test('upstream that disappeared after fetching has no invented divergence counts',async t=>{
  const {git,run}=await fixture(t);
  git('branch','--set-upstream-to=origin/main','main');
  git('update-ref','-d','refs/remotes/origin/main');
  const info=await run('git_branch_info');
  assert.equal(info.upstream,'origin/main');
  assert.equal(info.ahead,null);
  assert.equal(info.behind,null);
});

test('merge requires a clean branch, rejects unsupported modes and protects recovery files',async t=>{
  const {root,git,write,run,refused,base,ref}=await fixture(t);
  for(const name of ['git_merge','git_merge_continue','git_merge_abort'])assert.ok(!gitReadOnly(name));
  const branch='topic';
  for(const args of [{branch,mode:'ours'},{branch,mode:'ff-only',message:'unused'},
    {branch,force:true},{branch:'-s'},{branch,message:'token=NEVER_SEND'}])await refused('git_merge',args);
  await refused('git_merge_continue',{});
  await refused('git_merge_abort',{});
  await refused('git_merge',{branch:'main'});
  await refused('git_merge',{branch:'missing'});
  git('switch','-q','-c',branch);
  const tip=git('rev-parse','HEAD');
  const dir=join(root,'.buffer512-trash');
  fs.mkdirSync(dir);
  fs.writeFileSync(join(dir,'saved.c'),'untrusted');
  git('add','--','.buffer512-trash/saved.c');
  git('commit','-qm','Reserved folder');
  git('switch','-q','main');
  await refused('git_merge',{branch});
  git('branch','clean-topic',tip);
  write('changed locally');
  await refused('git_merge',{branch:'clean-topic'});
  assert.equal(ref('HEAD'),base);
  assert.equal(fs.readFileSync(join(root,'main.c'),'utf8'),'changed locally');
});

for(const mode of ['auto','ff-only','no-ff'])test('merge from a remote-tracking ref with '+mode,async t=>{
  const {git,base,run,commit,ref,current}=await fixture(t);
  git('switch','-q','-c','topic');
  const tip=commit('second','Topic change');
  git('update-ref','refs/remotes/origin/topic',tip);
  git('switch','-q','main');
  git('config','merge.ff',mode==='no-ff'?'only':'false');
  const message='Merge topic';
  await run('git_merge',{branch:'origin/topic',mode,...(mode==='no-ff'?{message}:{})});
  assert.equal(current(),'main');
  assert.equal(git('status','--porcelain'),'');
  if(mode==='no-ff'){
    assert.equal(git('show','-s','--format=%P'),base+' '+tip);
    assert.equal(git('show','-s','--format=%s'),message);
  }else assert.equal(ref('HEAD'),tip);
  const after=ref('HEAD');
  await run('git_merge',{branch:'origin/topic'});
  assert.equal(ref('HEAD'),after);
});

test('divergent branches fail ff-only and merge with two parents in auto mode',async t=>{
  const {root,git,run,commit,ref,refused}=await fixture(t);
  git('switch','-q','-c','topic');
  const tip=commit('topic','Topic change');
  git('switch','-q','main');
  fs.writeFileSync(join(root,'second.c'),'int second;\n');
  git('add','--','second.c');
  git('commit','-qm','Second file');
  const before=ref('HEAD');
  await refused('git_merge',{branch:'topic',mode:'ff-only'});
  assert.equal(ref('HEAD'),before);
  assert.equal(git('status','--porcelain'),'');
  await run('git_merge',{branch:'topic'});
  assert.equal(git('show','-s','--format=%P'),before+' '+tip);
  assert.equal(git('status','--porcelain'),'');
});

for(const operation of ['abort','continue','message'])test('merge conflict followed by '+operation,async t=>{
  const {root,git,write,run,refused,commit,ref}=await fixture(t);
  git('switch','-q','-c','topic');
  const tip=commit('topic','Topic change');
  git('switch','-q','main');
  const before=commit('main','Main change');
  await assert.rejects(run('git_merge',{branch:'topic',message:'Merge topic'}),/git_merge_continue/);
  assert.equal(ref('MERGE_HEAD'),tip);
  assert.match((await run('git_status')).text,/merge/);
  await refused('git_merge_continue',{});
  await refused('git_branch_delete',{branch:'topic'});
  await refused('git_switch',{branch:'topic'});
  await refused('git_merge',{branch:'topic'});
  if(operation==='abort'){
    await run('git_merge_abort');
    assert.equal(ref('HEAD'),before);
    assert.equal(fs.readFileSync(join(root,'main.c'),'utf8'),'int main;\n');
  }else{
    await run('git_stage',{paths:['main.c']});
    await refused('git_merge_continue',{});
    write('int resolved;\n');
    await run('git_stage',{paths:['main.c']});
    await refused('git_merge_continue',{message:'password=PRIVATE'});
    await run('git_merge_continue',operation==='message'?{message:'Fixed conflict'}:{});
    assert.equal(git('show','-s','--format=%P'),before+' '+tip);
    assert.equal(git('show','HEAD:main.c'),'int resolved;');
    assert.equal(git('show','-s','--format=%s'),operation==='message'?'Fixed conflict':'Merge topic');
  }
  assert.equal(git('status','--porcelain'),'');
  assert.equal(fs.existsSync(join(root,'.git','MERGE_HEAD')),false);
});
