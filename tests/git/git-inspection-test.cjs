'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const childProcess=require('node:child_process');
const {execFileSync,spawnSync}=childProcess;
const {join,dirname}=require('node:path');
const {tmpdir}=require('node:os');
const {projectIdentity}=require('../../dist/edits/project-change.cjs');
const {runGit,GitError}=require('../../dist/git/git-project.cjs');
const {reviewPatch,diffPage,selectedPatch}=require('../../dist/git/git-hunks.cjs');
const {validateGit,gitReadOnly}=require('../../dist/git/git-tools.cjs');

async function fixture(t){
  const tmp=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-inspection-')));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const root=join(tmp,'repo'),at=path=>join(root,path);
  fs.mkdirSync(root);
  const write=(path,data)=>{
    fs.mkdirSync(dirname(at(path)),{recursive:true});
    fs.writeFileSync(at(path),data);
  };
  const env={PATH:'/usr/bin:/bin',HOME:tmp,LANG:'C',GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_GLOBAL:'/dev/null',GIT_ATTR_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0'};
  const options={cwd:root,env,encoding:'utf8',timeout:10000};
  const git=(...args)=>execFileSync('/usr/bin/git',args,options);
  git('init','-q','-b','main');
  git('config','user.name','Git fixture');
  git('config','user.email','git@example.invalid');
  const commit=message=>{
    git('add','-A');
    git('commit','-qm',message);
    return git('rev-parse','HEAD').trim();
  };
  const rootId=await projectIdentity(root);
  const run=async(name,args)=>{
    const result=await runGit(root,name,args,{rootId});
    assert.ok(Buffer.byteLength(JSON.stringify(result))<=32000);
    return result;
  };
  return {at,write,git,commit,run,options};
}

test('only staging hunks requires writes and only reviewed IDs are accepted',()=>{
  const path='src/flash.c',expected_version='a'.repeat(64),hunk_ids=['h1','h2'];
  assert.equal(gitReadOnly('git_stage_hunks'),false);
  assert.ok(validateGit('git_stage_hunks',{path,expected_version,hunk_ids}));
  for(const name of ['git_diff_page','git_file_at_revision','git_conflict_details','git_search_history']){
    assert.equal(gitReadOnly(name),true);
    for(const path of ['../main.c','.private.c','-foo.c','/tmp/main.c','passwords.h','src/*.c']){
      assert.throws(()=>validateGit(name,name==='git_search_history'?{path,query:'needle'}:{path}));
    }
  }
  assert.doesNotMatch(validateGit('git_search_history',{query:'private phrase'}),/private/);
  for(const [name,args] of [
    ['git_stage_hunks',{path,hunk_ids}],['git_stage_hunks',{path,expected_version,hunk_ids,patch:'git'}],
    ['git_stage_hunks',{path,expected_version,hunk_ids:['h1','h1']}],
    ['git_stage_hunks',{path,expected_version,hunk_ids:['--unsafe-paths']}],
    ['git_stage_hunks',{path,expected_version,hunk_ids:[]}],
    ['git_diff_page',{path,offset:1}],['git_diff_page',{path,expected_version:'abc'}],
    ['git_file_at_revision',{path,commit:'HEAD:main.c'}],['git_file_at_revision',{path,commit:'HEAD',branch:'main'}],
    ['git_conflict_details',{path,start_line:3,end_line:2}],['git_search_history',{query:'x\ny'}],
    ['git_search_history',{query:'expr',regex:true}],
  ])assert.throws(()=>validateGit(name,args));
});

test('partial staging checks the reviewed version, retains prior staging, mode and worktree',async t=>{
  const {at,write,git,commit,run}=await fixture(t);
  const path='src/имя файла.c',base=Array.from({length:50},(_,i)=>'line '+i);
  const render=lines=>lines.join('\n')+'\n';
  write(path,render(base));
  commit('start');
  base[0]='already staged';
  write(path,render(base));
  git('add','--',path);
  const edited=[...base];
  edited[35]='third';
  edited[20]='second';
  edited.splice(5,0,'extra','lines');
  write(path,render(edited));
  fs.chmodSync(at(path),0o755);
  const page=await run('git_diff_page',{path,limit:1});
  assert.equal(page.totalHunks,3);
  assert.deepEqual(page.hunks.map(h=>h.id),['h1']);
  assert.match(page.text,/\+extra/);
  assert.doesNotMatch(page.text,/second/);
  const expected_version=page.version;
  const next=await run('git_diff_page',{path,offset:page.nextOffset,expected_version});
  assert.deepEqual(next.hunks.map(h=>h.id),['h2','h3']);
  assert.equal(next.nextOffset,null);
  assert.match(next.text,/\+second/);
  const stage=(...hunk_ids)=>run('git_stage_hunks',{path,expected_version,hunk_ids});
  await assert.rejects(stage('h2','h42'),/Фрагмент/);
  assert.equal(git('show',':'+path),render(base));
  await stage('h2');
  base[20]='second';
  assert.equal(git('show',':'+path),render(base));
  assert.match(git('ls-files','--stage','--',path),/^100644/);
  assert.equal(fs.readFileSync(at(path),'utf8'),render(edited));
  const staged=await run('git_diff_page',{path,staged:true});
  assert.match(staged.text,/\+already staged/);
  assert.match(staged.text,/\+second/);
  assert.doesNotMatch(staged.text,/third/);
  await assert.rejects(stage('h1'),/устарели/);
  await assert.rejects(run('git_stage_hunks',{path,expected_version:staged.version,hunk_ids:['h1']}),/устарели/);
  const more=await run('git_diff_page',{path});
  write(path,render(edited)+'later\n');
  await assert.rejects(run('git_diff_page',{path,expected_version:more.version}),/устарели/);
  await assert.rejects(run('git_stage_hunks',{path,expected_version:more.version,hunk_ids:['h1']}),/устарели/);
  assert.equal(git('show',':'+path),render(base));
});

test('pages preserve even a single large UTF-8 hunk and a missing final newline',async t=>{
  const {write,git,commit,run}=await fixture(t);
  const path='main.c';
  write(path,'old');
  commit('start');
  const data='привет ☀️ 🚀 '.repeat(4000)+'\n'+'"\\"'.repeat(15000);
  write(path,data);
  let page=await run('git_diff_page',{path}),text=page.text;
  assert.ok(page.hunks[0].more);
  while(page.nextOffset!==null){
    const offset=page.nextOffset;
    page=await run('git_diff_page',{path,offset,expected_version:page.version});
    assert.ok(page.nextOffset===null||page.nextOffset>offset);
    assert.equal(page.hunks[0].id,'h1');
    assert.ok(page.hunks[0].continued);
    text+=page.text;
  }
  assert.equal(text,git('diff','--full-index','--',path));
  await run('git_stage_hunks',{path,expected_version:page.version,hunk_ids:['h1']});
  assert.equal(git('show',':'+path),data);
});

test('selected non-adjacent hunks are applied together in file order with no fallback to whole-file staging',async t=>{
  const {at,write,git,commit,run}=await fixture(t);
  const path='main.c',base=Array.from({length:80},(_,i)=>'line '+i);
  write(path,base.join('\n'));
  commit('start');
  const edited=[...base];
  edited.splice(68,2);
  edited.splice(31,0,'skip this insertion');
  edited.splice(7,0,'reviewed','addition');
  write(path,edited.join('\n'));
  const {version,totalHunks}=await run('git_diff_page',{path});
  assert.equal(totalHunks,3);
  const args={path,expected_version:version,hunk_ids:['h3','h1']};
  write('.git/index.lock','busy');
  await assert.rejects(run('git_stage_hunks',args),GitError);
  assert.equal(git('show',':'+path),base.join('\n'));
  assert.equal(fs.readFileSync(at('.git/index.lock'),'utf8'),'busy');
  fs.unlinkSync(at('.git/index.lock'));
  await run('git_stage_hunks',args);
  assert.equal(git('show',':'+path),edited.filter(line=>!line.includes('skip')).join('\n'));
  assert.equal(fs.readFileSync(at(path),'utf8'),edited.join('\n'));
});

test('revision and diff readers refuse private, redirected, or recursive file selections',async t=>{
  const {at,write,git,commit,run}=await fixture(t);
  write('main.c','int base;\n');
  write('nested.c/.hidden.c','private\n');
  write('auth.c','password = NEVER_SEND\n');
  commit('start');
  fs.rmSync(at('nested.c'),{recursive:true});
  fs.unlinkSync(at('main.c'));
  fs.symlinkSync('auth.c',at('main.c'));
  await assert.rejects(run('git_file_at_revision',{path:'auth.c'}),GitError);
  for(const path of ['main.c','nested.c']){
    await assert.rejects(run('git_diff_page',{path}),GitError);
    await assert.rejects(run('git_stage_hunks',{path,expected_version:'1'.repeat(64),hunk_ids:['h1']}),GitError);
  }
  assert.equal(git('diff','--cached','--name-only'),'');
});

test('a concurrent git add cannot relocate a selected hunk into another matching function',async t=>{
  const {at,write,git,commit,run,options}=await fixture(t);
  const path='main.c',base=Array.from({length:24},(_,i)=>'line '+i);
  base[12]='return 10;';
  const render=lines=>lines.join('\n')+'\n';
  write(path,render(base));
  commit('base');
  const view=base.slice();
  view[12]='return 11;';
  write(path,render(view));
  const {version}=await run('git_diff_page',{path});
  const spawn=childProcess.spawn;
  let concurrent;
  t.mock.method(childProcess,'spawn',(cmd,args,opts)=>{
    if(args.includes('apply')&&args.includes('--cached')){
      const competing=['new function',...base.slice(9,16),'end new function',...base];
      competing[21]='return 32;';
      write(path,render(competing));
      concurrent=spawnSync('/usr/bin/git',['add','--',path],options);
      write(path,render(view));
    }
    return spawn(cmd,args,opts);
  });
  await run('git_stage_hunks',{path,expected_version:version,hunk_ids:['h1']});
  assert.notEqual(concurrent.status,0);
  assert.match(concurrent.stderr,/index\.lock/);
  assert.equal(git('show',':'+path),render(view));
  assert.equal(fs.readFileSync(at(path),'utf8'),render(view));
  assert.ok(!fs.existsSync(at('.git/index.lock')));
  assert.ok(!fs.readdirSync(at('.git')).some(name=>name.startsWith('buffer512-stage-')));
});

test('an editor save during apply discards the private index and releases the lock',async t=>{
  const {at,write,git,commit,run}=await fixture(t);
  const path='main.c';
  write(path,'int original;\n');
  commit('start');
  write(path,'int reviewed;\n');
  const {version}=await run('git_diff_page',{path});
  const spawn=childProcess.spawn;
  t.mock.method(childProcess,'spawn',(cmd,args,opts)=>{
    if(args.includes('apply')&&args.includes('--cached'))write(path,'int saved;\n');
    return spawn(cmd,args,opts);
  });
  await assert.rejects(run('git_stage_hunks',{path,expected_version:version,hunk_ids:['h1']}),/устарели/);
  assert.equal(git('show',':'+path),'int original;\n');
  assert.equal(fs.readFileSync(at(path),'utf8'),'int saved;\n');
  assert.ok(!fs.existsSync(at('.git/index.lock')));
  assert.ok(!fs.readdirSync(at('.git')).some(name=>name.startsWith('buffer512-stage-')));
});

test('hidden context headers preserve IDs and redaction spans skipped hunks',()=>{
  const patch=[
    'diff --git a/main.c b/main.c','--- a/main.c','+++ b/main.c',
    '@@ -1 +1 @@ int token=1;', '-a','+b',
    '@@ -10 +10 @@ visible', '-x','+y',
    '@@ -20 +20 @@', '-old','+-----BEGIN PRIVATE KEY-----',
    '@@ -30 +30 @@ hidden', '-inside','+still inside',
    '@@ -40 +40 @@', '-old','+-----END PRIVATE KEY-----',
    '@@ -50 +50 @@ visible again', '-left','+right','',
  ].join('\n');
  const review=reviewPatch(patch,'/project');
  const page=diffPage(review);
  assert.equal(page.totalHunks,6);
  assert.deepEqual(page.hunks.filter(h=>h.redacted).map(h=>h.id),['h1','h3','h4','h5']);
  assert.match(page.text,/@@ -1 \+1 @@ \[скрыто\]/);
  assert.doesNotMatch(page.text,/token|inside|PRIVATE KEY/);
  assert.equal(selectedPatch(review,['h1']),undefined);
  assert.equal(selectedPatch(review,['h4']),undefined);
  assert.match(selectedPatch(review,['h2']),/\n-x\n\+y\n/);
  assert.match(selectedPatch(review,['h6']),/\n-left\n\+right\n/);
});

test('hidden hunks cannot be staged, including from earlier pages of the same hunk',async t=>{
  const {write,git,commit,run}=await fixture(t);
  const path='main.c',gap=Array.from({length:15},(_,i)=>'line '+i);
  const initial=['A'.repeat(62),...gap,'before'].join('\n')+'\n';
  write(path,initial);
  commit('start');
  write(path,['int visible;\n'.repeat(1200),'B'.repeat(62),...gap,'after'].join('\n')+'\n');
  const page=await run('git_diff_page',{path});
  assert.equal(page.hunks[0].redacted,true);
  assert.equal(page.hunks[0].more,true);
  const expected_version=page.version;
  const next=await run('git_diff_page',{path,expected_version,offset:page.nextOffset});
  assert.equal(next.hunks[0].redacted,true);
  assert.ok(!next.hunks[1].redacted);
  assert.doesNotMatch(page.text+next.text,/A{62}|B{62}/);
  await assert.rejects(run('git_stage_hunks',{path,expected_version,hunk_ids:['h1','h2']}),/скрытые/);
  assert.equal(git('show',':'+path),initial);
  await run('git_stage_hunks',{path,expected_version,hunk_ids:['h2']});
  assert.equal(git('show',':'+path),initial.replace('before','after'));
});

test('history skips inaccessible blob pairs before applying the page offset',async t=>{
  const {write,commit,run}=await fixture(t);
  const query='duplicate';
  write('main.c','int duplicate;\n');
  const original=commit('introduction');
  write('other.c','int duplicate;\nint token=1;\n');
  commit('filtered source');
  write('binary.c',Buffer.from([100,117,112,108,105,99,97,116,101,255,0]));
  commit('invalid encoding');
  write('other.c','int gone;\n');
  commit('filtered parent');
  write('last.c','int duplicate;\n');
  const latest=commit('newest');
  const first=await run('git_search_history',{query,limit:1});
  assert.equal(first.nextOffset,1);
  assert.equal(first.partial,true);
  assert.ok(first.text.includes(latest));
  const second=await run('git_search_history',{query,limit:1,offset:first.nextOffset});
  assert.equal(second.nextOffset,null);
  assert.equal(second.partial,true);
  assert.ok(second.text.includes(original));
  assert.doesNotMatch(first.text+second.text,/filtered|invalid encoding|binary\.c|other\.c|token/);
  const hidden=await run('git_search_history',{query,path:'other.c'});
  assert.equal(hidden.partial,true);
  assert.equal(hidden.nextOffset,null);
  assert.doesNotMatch(hidden.text,/other\.c|filtered|token/);
});

test('history streams a single SDK commit whose raw file list exceeds 4 MiB',async t=>{
  const {git,run,options}=await fixture(t);
  const input=(data,...args)=>execFileSync('/usr/bin/git',args,{...options,input:data});
  const hash=input('int common;\n','hash-object','-w','--stdin').trim();
  const name=i=>'partname'.repeat(26)+'_'+String(i).padStart(6,'0')+'.c';
  const records=Array.from({length:14000},(_,i)=>'100644 '+hash+'\t'+name(i));
  input(records.join('\n')+'\n','update-index','--index-info');
  git('commit','-qm','large initial');
  const args={query:'common',limit:1};
  const page=await run('git_search_history',args);
  assert.ok(page.text.includes(name(0)));
  assert.equal(page.nextOffset,1);
  const next=await run('git_search_history',{...args,offset:page.nextOffset});
  assert.ok(next.text.includes(name(1)));
  assert.equal(next.nextOffset,2);
});

test('revisions are immutable reads and pickaxe counts literal introductions and removals',async t=>{
  const {at,write,git,commit,run}=await fixture(t);
  const path='main.c',query='a.*(x)';
  write(path,'first\n'+query+'\nlast\n');
  const start=commit('begin');
  git('branch','before');
  write(path,query+'\n'+query+'\n');
  const increase=commit('more');
  write(path,'axxx\n');
  const removed=commit('removed');
  write('secret.c',query+'\n');
  write('folder.c/.private.c',query+'\n');
  fs.symlinkSync(query,at('link.c'));
  commit('hidden');
  write(path,'not committed\n');
  const file=await run('git_file_at_revision',{path,commit:start.slice(0,9),start_line:2,end_line:2});
  assert.equal(file.text,query);
  assert.equal(file.nextLine,3);
  assert.equal(file.commit,start);
  assert.equal((await run('git_file_at_revision',{path,branch:'before'})).text,'first\n'+query+'\nlast');
  assert.equal((await run('git_file_at_revision',{path})).text,'axxx');
  await assert.rejects(run('git_file_at_revision',{path:'link.c'}),GitError);
  await assert.rejects(run('git_file_at_revision',{path:'folder.c'}),GitError);
  const page=await run('git_search_history',{query,limit:2});
  assert.equal(page.nextOffset,2);
  assert.match(page.text,new RegExp(removed+'.*удалено 2'));
  assert.match(page.text,new RegExp(increase+'.*добавлено 1'));
  assert.doesNotMatch(page.text,/hidden|secret|link|private/);
  const last=await run('git_search_history',{query,offset:page.nextOffset});
  assert.equal(last.nextOffset,null);
  assert.match(last.text,new RegExp(start+'.*добавлено 1'));
  assert.equal((await run('git_search_history',{query,path,branch:'before'})).text,last.text);
  assert.doesNotMatch((await run('git_search_history',{query,path:'folder.c'})).text,/hidden|private/);
  assert.equal(fs.readFileSync(at(path),'utf8'),'not committed\n');
});

test('unmerged index provides all three versions and identifies a deleted side',async t=>{
  const {at,write,git,commit,run}=await fixture(t);
  const path='main.c';
  write(path,'header\nbase\n');
  write('gone.c','initial\n');
  commit('begin');
  git('switch','-qc','other');
  write(path,'header\ntheirs\n');
  fs.unlinkSync(at('gone.c'));
  commit('their change');
  git('switch','-q','main');
  write(path,'header\nours\n');
  write('gone.c','kept\n');
  commit('our change');
  assert.throws(()=>git('merge','other'));
  const before=git('ls-files','--unmerged');
  const details=await run('git_conflict_details',{path,start_line:2,end_line:2});
  for(const side of ['base','ours','theirs'])assert.equal(details[side].text,side);
  const deletion=await run('git_conflict_details',{path:'gone.c'});
  assert.equal(deletion.base.text,'initial');
  assert.equal(deletion.ours.text,'kept');
  assert.equal(deletion.theirs,null);
  await assert.rejects(run('git_diff_page',{path}),GitError);
  assert.equal(git('ls-files','--unmerged'),before);
  git('merge','--abort');
  await assert.rejects(run('git_conflict_details',{path}),GitError);
});
