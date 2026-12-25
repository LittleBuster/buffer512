'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const fs=require('node:fs/promises');
const {join,dirname}=require('node:path');
const {tmpdir,homedir}=require('node:os');
const {prepareChange,projectIdentity}=require('./project-change.cjs');
const {queryProject,prepareSnapshot}=require('./project.cjs');

async function fixture(t,files={}){
  const temp=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'b512-changes-')));
  t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  const root=join(temp,'project');
  await fs.mkdir(root);
  const at=rel=>join(root,rel);
  for(const [name,text] of Object.entries(files)){
    await fs.mkdir(dirname(at(name)),{recursive:true});
    await fs.writeFile(at(name),text);
  }
  const plan=(name,path,extra={})=>prepareChange(root,name,{path,...extra});
  const read=path=>fs.readFile(at(path),'utf8');
  return {root,temp,at,plan,read};
}
const missing=path=>assert.rejects(fs.lstat(path),{code:'ENOENT'});
const replace={old_text:'old',new_text:'new'};

test('create, edit, delete and empty directory operations change nothing before approval',async t=>{
  const {root,at,plan,read}=await fixture(t);
  const folder=await plan('create_directory','src');
  await missing(at('src'));
  assert.match(folder.preview,/src/);
  assert.equal(await folder.apply(),undefined);
  const initial='// Пример\r\n\told\r\n';
  const create=await plan('create_file','src/пример.c',{content:initial});
  assert.ok(create.preview.includes(initial));
  await missing(at('src/пример.c'));
  assert.equal(await create.apply(),undefined);
  assert.equal(await read('src/пример.c'),initial);
  await fs.chmod(at('src/пример.c'),0o751);
  const after='// Пример\r\n\t$& $1 🙂\r\n';
  const edit=await plan('edit_file','src/пример.c',{old_text:'old',new_text:'$& $1 🙂'});
  assert.ok(edit.preview.includes(initial)&&edit.preview.includes(after));
  assert.equal(await read('src/пример.c'),initial);
  assert.equal(await edit.apply(),undefined);
  assert.equal(await read('src/пример.c'),after);
  assert.equal((await fs.stat(at('src/пример.c'))).mode&0o777,0o751);
  const remove=await plan('delete_file','src/пример.c');
  assert.ok(remove.preview.includes(after)&&!remove.preview.includes(root));
  assert.equal(await read('src/пример.c'),after);
  await remove.apply();
  assert.deepEqual(await fs.readdir(at('src')),[]);
  const rmdir=await plan('remove_directory','src');
  await rmdir.apply();
  await missing(at('src'));
});

test('rename crosses approved directories without copying, replacing or revealing content',async t=>{
  const {at,plan,read}=await fixture(t,{'a/main.c':'source body','b/other.c':'existing'});
  await assert.rejects(plan('rename_file','a/main.c',{new_path:'b/other.c'}));
  await assert.rejects(plan('rename_file','a/main.c',{new_path:'a/main.c'}));
  const before=await fs.stat(at('a/main.c'));
  const change=await plan('rename_file','a/main.c',{new_path:'b/index.c'});
  assert.match(change.preview,/a\/main\.c.*b\/index\.c/);
  assert.doesNotMatch(change.preview,/source body/);
  assert.equal(await read('a/main.c'),'source body');
  await change.apply();
  await missing(at('a/main.c'));
  assert.equal(await read('b/index.c'),'source body');
  assert.equal(await read('b/other.c'),'existing');
  const moved=await fs.stat(at('b/index.c'));
  assert.equal(moved.ino,before.ino);
  assert.equal(moved.nlink,1);
});

test('approval binds the original arguments and can only be used once, including concurrently',async t=>{
  const {root,read,at}=await fixture(t);
  const args={path:'README',content:'reviewed'};
  const change=await prepareChange(root,'create_file',args);
  args.content='different';args.path='other.c';
  assert.ok(Object.isFrozen(change));
  const first=change.apply();
  await assert.rejects(change.apply(),/уже использован/);
  await first;
  assert.equal(await read('README'),'reviewed');
  await missing(at('other.c'));
  await assert.rejects(change.apply(),/уже использован/);
});

test('only one exact match, including overlapping occurrences and literal metacharacters',async t=>{
  const {plan,read}=await fixture(t,{'x.txt':'aaa\n.*[a] $&\n'});
  for(const old_text of ['','AA','aa','no match'])await assert.rejects(plan('edit_file','x.txt',{old_text,new_text:'x'}));
  await assert.rejects(plan('edit_file','x.txt',{old_text:'aaa',new_text:'aaa'}));
  const change=await plan('edit_file','x.txt',{old_text:'.*[a] $&',new_text:''});
  await change.apply();
  assert.equal(await read('x.txt'),'aaa\n\n');
});

test('reject traversal, hidden, generated, secret, malformed and non-source paths on both sides',async t=>{
  const {plan,read,root}=await fixture(t,{'a.c':'old','.git/hidden.c':'secret','build/index.js':'code'});
  const invalid=['','.',null,'./file.c','..','../file.c','a/../file.c','dir//file.c','dir/file.c/',
    '/usr/main.c','app\\name.c','a:b.c','main\n.c','main\u202e.c','x'.repeat(255)+'.c','src/'.repeat(32)+'a.c',
    '.git/hidden.c','src/.hidden.c','.env','credentials.py','app-secret.txt','logs/a.js','build/index.js',
    'node_modules/a.js','secret/a.c','id_rsa','private_key.h','test.log','db.sqlite','prod.json','x.yaml'];
  for(const path of invalid){
    await assert.rejects(plan('create_file',path,{content:'x'}));
    await assert.rejects(plan('delete_file',path));
    await assert.rejects(plan('rename_file','a.c',{new_path:path}));
  }
  for(const path of ['.','../x','nested/x','build','config','a.c','/home','node_modules','.git']){
    await assert.rejects(plan('create_directory',path));
    await assert.rejects(plan('remove_directory',path));
  }
  for(const path of ['.',homedir(),'/','/usr','/tmp',root+'/../project',join(root,'a.c')]){
    await assert.rejects(prepareChange(path,'create_file',{path:'b.c',content:'x'}));
  }
  await assert.rejects(plan('shell','a.c'));
  assert.equal(await read('a.c'),'old');
});

test('symlinked files, folders, roots, dangling links and multiply linked files are excluded',async t=>{
  const {plan,root,at,temp}=await fixture(t,{'demo.c':'old'});
  const outside=join(temp,'outside.c');
  await fs.writeFile(outside,'outside');
  await fs.symlink(outside,at('link.c'));
  await fs.symlink(join(temp,'missing.c'),at('dangling.c'));
  await fs.symlink(temp,at('escape'));
  await fs.link(outside,at('hard.c'));
  for(const path of ['link.c','dangling.c','hard.c','escape/outside.c']){
    for(const name of ['edit_file','rename_file','delete_file']){
      await assert.rejects(plan(name,path,{...replace,new_path:'next.c'}),e=>!e.message.includes(temp));
    }
    await assert.rejects(plan('create_file',path,{content:'x'}));
    await assert.rejects(plan('rename_file','demo.c',{new_path:path}));
  }
  await assert.rejects(plan('create_directory','escape/folder'));
  await assert.rejects(plan('remove_directory','escape'));
  await assert.rejects(prepareChange(join(root,'escape'),'create_file',{path:'other.c',content:'x'}));
  assert.equal(await fs.readFile(outside,'utf8'),'outside');
  await missing(join(temp,'other.c'));
});

test('reject binary, non-UTF-8, unsafe control characters and private keys even on rename or deletion',async t=>{
  const invalid=['a\0b','\u202eabc','\x1b[31m','x\ry','-----BEGIN OPENSSH PRIVATE KEY-----'];
  const files={'main.c':'old','bad.c':Buffer.from([0xff])};
  invalid.forEach((v,i)=>{files[i+'.c']=v});
  const {plan,read}=await fixture(t,files);
  for(const path of Object.keys(files).slice(1)){
    await assert.rejects(plan('delete_file',path));
    await assert.rejects(plan('rename_file',path,{new_path:'safe.h'}));
  }
  for(const content of [...invalid,'\ud800']){
    await assert.rejects(plan('create_file','safe.c',{content}));
    await assert.rejects(plan('edit_file','main.c',{old_text:'old',new_text:content}));
  }
  assert.equal(await read('main.c'),'old');
});

test('96 KiB is a byte limit for existing files, proposed text and full previews',async t=>{
  const fits='🙂'.repeat(96*1024/4);
  const {plan,read}=await fixture(t,{'big.c':fits+'x'});
  await assert.rejects(plan('delete_file','big.c'),/96 КиБ/);
  await assert.rejects(plan('rename_file','big.c',{new_path:'new.c'}),/96 КиБ/);
  await assert.rejects(plan('create_file','new.c',{content:fits+'x'}),/96 КиБ/);
  const create=await plan('create_file','new.c',{content:fits});
  assert.ok(create.preview.includes(fits));
  await create.apply();
  await assert.rejects(plan('edit_file','new.c',{old_text:fits,new_text:fits+'x'}),/96 КиБ/);
  const edit=await plan('edit_file','new.c',{old_text:fits,new_text:'a'.repeat(96*1024)});
  assert.ok(edit.preview.includes(fits)&&edit.preview.includes('a'.repeat(96*1024)));
  await edit.apply();
  assert.equal(await read('new.c'),'a'.repeat(96*1024));
});

test('nonempty directories, including hidden files and newly added files, cannot be removed',async t=>{
  const {plan,at,read}=await fixture(t,{'src/.keep':'x','other/sub/file.c':'ok'});
  await assert.rejects(plan('remove_directory','src'));
  await assert.rejects(plan('remove_directory','other'));
  await fs.mkdir(at('empty'));
  const remove=await plan('remove_directory','empty');
  await fs.writeFile(at('empty/file.c'),'new');
  await assert.rejects(remove.apply());
  assert.equal(await read('empty/file.c'),'new');
  assert.equal(await read('src/.keep'),'x');
});

test('revalidate text, inode and hard links before applying changes; failed plans are spent',async t=>{
  const {plan,at,read,temp}=await fixture(t,{'one.c':'old','two.c':'old','three.c':'old'});
  const edit=await plan('edit_file','one.c',replace);
  await fs.writeFile(at('one.c'),'newer');
  await assert.rejects(edit.apply());
  assert.equal(await read('one.c'),'newer');
  await fs.writeFile(at('one.c'),'old');
  await assert.rejects(edit.apply(),/уже использован/);
  const del=await plan('delete_file','two.c');
  await fs.rename(at('two.c'),join(temp,'was.c'));
  await fs.writeFile(at('two.c'),'old');
  await assert.rejects(del.apply());
  const move=await plan('rename_file','three.c',{new_path:'moved.c'});
  await fs.link(at('three.c'),join(temp,'external.c'));
  await assert.rejects(move.apply());
  assert.equal(await read('two.c'),'old');
  assert.equal(await read('three.c'),'old');
  await missing(at('moved.c'));
});

test('a replaced root or ancestor invalidates plans, even when the path still exists',async t=>{
  const {plan,temp,root,at}=await fixture(t,{'folder/a.c':'old'});
  const dir=await plan('create_directory','folder/new');
  await fs.rename(at('folder'),join(temp,'saved'));
  await fs.mkdir(at('folder'));
  await assert.rejects(dir.apply());
  await missing(at('folder/new'));
  const file=await plan('create_file','a.c',{content:'ok'});
  await fs.rename(root,join(temp,'previous'));
  await fs.mkdir(root);
  await assert.rejects(file.apply());
  await missing(at('a.c'));
  const add=await plan('create_file','other.c',{content:'ok'});
  await fs.rename(root,join(temp,'another'));
  await fs.symlink(join(temp,'another'),root);
  await assert.rejects(add.apply());
  await missing(at('other.c'));
});

test('creation and move never clobber destinations appearing after validation',async t=>{
  const {plan,read,at,root}=await fixture(t,{'a.c':'old'});
  for(const move of [true,false]){
    const dest=move?'move.c':'create.c';
    const change=move?await plan('rename_file','a.c',{new_path:dest}):await plan('create_file',dest,{content:'mine'});
    const link=fs.link;
    t.mock.method(fs,'link',async (from,to)=>{
      await fs.writeFile(at(dest),'other');
      return link(from,to);
    });
    try{await assert.rejects(change.apply())}
    finally{t.mock.restoreAll()}
    assert.equal(await read(dest),'other');
    assert.equal(await read('a.c'),'old');
    assert.ok(!(await fs.readdir(root)).some(path=>path.startsWith('.b512-')));
  }
});

test('staging failure and interrupted move leave the previously reviewed file unchanged',async t=>{
  const {plan,root,read,at}=await fixture(t,{'a.c':'old'});
  const edit=await plan('edit_file','a.c',replace);
  const open=fs.open;
  t.mock.method(fs,'open',async function(name,...rest){
    const file=await open(name,...rest);
    if(name.includes('/.b512-'))t.mock.method(file,'sync',async()=>{throw Error('disk error '+root)});
    return file;
  });
  await assert.rejects(edit.apply(),e=>!e.message.includes(root));
  t.mock.restoreAll();
  const move=await plan('rename_file','a.c',{new_path:'b.c'});
  const unlink=fs.unlink;
  t.mock.method(fs,'unlink',async name=>{
    if(name.endsWith('/a.c'))throw Error('blocked');
    return unlink(name);
  });
  await assert.rejects(move.apply());
  t.mock.restoreAll();
  assert.equal(await read('a.c'),'old');
  await missing(at('b.c'));
  assert.deepEqual(await fs.readdir(root),['a.c']);
});

test('a concurrent edit during staging is detected before replacing the approved file',async t=>{
  const {plan,root,read,at}=await fixture(t,{'main.c':'old'});
  const edit=await plan('edit_file','main.c',replace);
  const open=fs.open;
  t.mock.method(fs,'open',async function(name,...rest){
    const file=await open(name,...rest);
    if(name.includes('/.b512-')){
      const sync=file.sync.bind(file);
      t.mock.method(file,'sync',async()=>{
        await sync();
        await fs.writeFile(at('main.c'),'concurrent');
      });
    }
    return file;
  });
  await assert.rejects(edit.apply(),/изменились/);
  t.mock.restoreAll();
  assert.equal(await read('main.c'),'concurrent');
  assert.deepEqual(await fs.readdir(root),['main.c']);
});

test('swapping a parent for a link while re-opening a file cannot redirect a write',async t=>{
  const {plan,at,temp}=await fixture(t,{'src/main.c':'old'});
  const edit=await plan('edit_file','src/main.c',replace);
  await fs.writeFile(join(temp,'main.c'),'old');
  const open=fs.open;
  let changed=false;
  t.mock.method(fs,'open',async function(name,...rest){
    if(!changed&&name.endsWith('/main.c')){
      changed=true;
      await fs.rename(at('src'),at('moved'));
      await fs.symlink(temp,at('src'));
    }
    return open(name,...rest);
  });
  await assert.rejects(edit.apply());
  t.mock.restoreAll();
  assert.ok(changed);
  assert.equal(await fs.readFile(join(temp,'main.c'),'utf8'),'old');
  assert.equal(await fs.readFile(at('moved/main.c'),'utf8'),'old');
});

const trash='.buffer512-trash';
const session=async root=>({recoverable:true,rootId:await projectIdentity(root)});
const digest=text=>createHash('sha256').update(text).digest('hex');

test('copy_file creates an independent private file, preserves exact bytes and never overwrites',async t=>{
  const text='// Пример\r\nint x;\r\n';
  const {root,at,temp,read}=await fixture(t,{'a/main.c':text,'b/existing.c':'other'});
  const opts=await session(root);
  const copy=(new_path,path='a/main.c')=>prepareChange(root,'copy_file',{path,new_path},opts);
  await assert.rejects(prepareChange(root,'copy_file',{path:'a/main.c',new_path:'b/copy.c'}));
  await fs.symlink(temp,at('escape'));
  await fs.symlink(at('a/main.c'),at('link.c'));
  for(const name of ['a/main.c','b/existing.c','link.c','../x.c','escape/x.c','.git/x.c','x.bin','new/x.c'])
    await assert.rejects(copy(name));
  await assert.rejects(copy('b/other.c','link.c'));
  const change=await copy('b/copy.c');
  await missing(at('b/copy.c'));
  await change.apply();
  assert.equal(await read('a/main.c'),text);
  assert.equal(await read('b/copy.c'),text);
  const stat=await fs.stat(at('b/copy.c'));
  assert.notEqual(stat.ino,(await fs.stat(at('a/main.c'))).ino);
  assert.equal(stat.nlink,1);
  assert.equal(stat.mode&0o777,0o600);
  const stale=await copy('stale.c');
  await fs.writeFile(at('a/main.c'),'different');
  await assert.rejects(stale.apply());
  await missing(at('stale.c'));
  const race=await copy('race.c');
  const link=fs.link;
  t.mock.method(fs,'link',async(from,to)=>{
    await fs.writeFile(at('race.c'),'concurrent');
    return link(from,to);
  });
  await assert.rejects(race.apply());
  assert.equal(await read('race.c'),'concurrent');
  assert.equal(await read('b/copy.c'),text);
  assert.equal(await read('b/existing.c'),'other');
  await missing(at(trash));
  await missing(join(temp,'x.c'));
});

test('append_file adds literal text without a separator, retains permissions and saves the original',async t=>{
  const before='// Пример\r\nint a',content=';\n// $1 $&\n';
  const {root,at,read}=await fixture(t,{'a.c':before,'full.c':'a'.repeat(96*1024)});
  const opts=await session(root);
  const append=(content,path='a.c')=>prepareChange(root,'append_file',{path,content},opts);
  await assert.rejects(prepareChange(root,'append_file',{path:'a.c',content}));
  for(const bad of ['',undefined,'\0','-----BEGIN OPENSSH PRIVATE KEY-----'])await assert.rejects(append(bad));
  await assert.rejects(append('x','missing.c'));
  await assert.rejects(append('x','full.c'),/96 КиБ/);
  await fs.chmod(at('a.c'),0o751);
  const change=await append(content);
  assert.equal(await read('a.c'),before);
  await missing(at(trash));
  await change.apply();
  assert.equal(await read('a.c'),before+content);
  assert.equal((await fs.stat(at('a.c'))).mode&0o777,0o751);
  const [stamp]=await fs.readdir(at(trash));
  assert.equal(await read(join(trash,stamp,'a.c')),before);
  await assert.rejects(change.apply(),/уже использован/);
});

test('edit_lines uses physical lines, LF-normalized hashes, exact backups and original line endings',async t=>{
  const {root,at,read}=await fixture(t);
  const opts=await session(root);
  const cases=[
    ['a\nb\nc\nd\n',2,3,'тест\n$1','a\nтест\n$1\nd\n'],
    ['a\nb\nc',2,2,'x\n','a\nx\nc'],
    ['a\nb\nc',2,2,'','a\nc'],
    ['a\nb\n',1,2,'',''],
    ['a\nb',1,2,'new','new'],
    ['a\nb\n',1,2,'new','new\n'],
    ['a\n',1,0,'// top','// top\na\n'],
    ['a\nb',2,1,'x','a\nx\nb'],
    ['a\nb',3,2,'x','a\nb\nx'],
    ['a\nb\n',3,2,'x','a\nb\nx\n'],
    ['',1,0,'first','first'],
    ['a\n\nc\n',2,2,'x','a\nx\nc\n'],
    ['a\r\nб\r\nc\r\n',2,2,'one\ntwo','a\r\none\r\ntwo\r\nc\r\n'],
    ['a\nb\r\nc\n',2,2,'x','a\nx\r\nc\n']
  ];
  for(const [i,[before,start_line,end_line,new_text,after]] of cases.entries()){
    const path=i+'.c';
    await fs.writeFile(at(path),before);
    const args={path,start_line,end_line,new_text,expected_sha256:digest(before.replaceAll('\r\n','\n'))};
    const change=await prepareChange(root,'edit_lines',args,opts);
    assert.equal(await read(path),before);
    await change.apply();
    assert.equal(await read(path),after,'case '+i);
  }
  const versions=await fs.readdir(at(trash),{recursive:true});
  for(const [i,[before]] of cases.entries()){
    const version=versions.find(file=>file.endsWith('/'+i+'.c'));
    assert.equal(await read(join(trash,version)),before);
  }
});

test('edit_lines rejects stale hashes, unsafe content, invalid ranges, no-ops and concurrent changes',async t=>{
  const before='a\r\nb\r\n';
  const {root,at,read}=await fixture(t,{'a.c':before,'big.c':'x\n'+'a'.repeat(96*1024-2)});
  const opts=await session(root);
  const args={path:'a.c',start_line:1,end_line:1,new_text:'x',expected_sha256:digest('a\nb\n')};
  const edit=overrides=>prepareChange(root,'edit_lines',{...args,...overrides},opts);
  await assert.rejects(prepareChange(root,'edit_lines',args));
  for(const expected_sha256 of [undefined,null,123,'',digest(before),digest('new')])
    await assert.rejects(edit({expected_sha256}),/SHA-256/);
  for(const [start_line,end_line] of [[0,0],[2,0],[1,-1],[3,3],[4,3],[1,1.5],['1',1],[1,undefined]])
    await assert.rejects(edit({start_line,end_line}),/диапазон/);
  for(const new_text of ['a','\0','\u202e','-----BEGIN PRIVATE KEY-----'])await assert.rejects(edit({new_text}));
  await assert.rejects(edit({end_line:0,new_text:''}));
  await assert.rejects(edit({path:'big.c',expected_sha256:digest(await read('big.c')),new_text:'xx'}),/96 КиБ/);
  const change=await edit({});
  await fs.writeFile(at('a.c'),'a\nb\n');
  await assert.rejects(change.apply());
  assert.equal(await read('a.c'),'a\nb\n');
  await missing(at(trash));
});

test('append_file and edit_lines abort before writing if a backup cannot be created',async t=>{
  const {root,at,temp,read}=await fixture(t,{'main.c':'old\n'});
  const opts=await session(root);
  await fs.symlink(temp,at(trash));
  for(const [name,args] of [
    ['append_file',{content:'extra\n'}],
    ['edit_lines',{start_line:1,end_line:1,new_text:'x',expected_sha256:digest('old\n')}]
  ]){
    const change=await prepareChange(root,name,{path:'main.c',...args},opts);
    await assert.rejects(change.apply());
    assert.equal(await read('main.c'),'old\n');
    assert.deepEqual(await fs.readdir(temp),['project']);
  }
});

test('recoverable edits and deletions save independent, exact, private versions only in the selected tree',async t=>{
  const original='old\r\nПример\r\n';
  const {root,at,read}=await fixture(t,{'docs/src/demo.c':original,'README':'keep'});
  const opts=await session(root);
  const edit=await prepareChange(root,'edit_file',{path:'docs/src/demo.c',...replace},opts);
  await missing(at(trash));
  assert.equal(await edit.apply(),undefined);
  assert.equal(await read('docs/src/demo.c'),'new\r\nПример\r\n');
  const first=(await fs.readdir(at(trash)))[0];
  const version=join(trash,first,'docs/src/demo.c');
  assert.equal(await read(version),original);
  for(const path of [trash,join(trash,first),join(trash,first,'docs'),dirname(version)]){
    assert.equal((await fs.stat(at(path))).mode&0o777,0o700);
  }
  const stat=await fs.stat(at(version));
  assert.equal(stat.mode&0o777,0o600);
  assert.equal(stat.nlink,1);
  assert.notEqual(stat.ino,(await fs.stat(at('docs/src/demo.c'))).ino);
  assert.equal(await projectIdentity(root),opts.rootId);
  const del=await prepareChange(root,'delete_file',{path:'docs/src/demo.c'},opts);
  assert.equal(await del.apply(),undefined);
  await missing(at('docs/src/demo.c'));
  const all=await fs.readdir(at(trash));
  assert.equal(all.length,2);
  assert.equal(await read(version),original);
  assert.equal(await read(join(trash,all.find(n=>n!==first),'docs/src/demo.c')),'new\r\nПример\r\n');
  assert.equal(await queryProject(root,'list_files',{}),'README');
  assert.deepEqual(await prepareSnapshot(root),[['README','keep']]);
  await assert.rejects(queryProject(root,'read_file',{path:version}));
  await assert.rejects(prepareChange(root,'delete_file',{path:version},opts));
  await assert.rejects(projectIdentity(dirname(at(version))));
});

test('manual approvals stay separate; creation, moves and empty directory operations need no backup',async t=>{
  const {root,plan,at}=await fixture(t,{'a.c':'old'});
  await (await plan('edit_file','a.c',replace)).apply();
  await (await plan('delete_file','a.c')).apply();
  const opts=await session(root);
  for(const [name,args] of [
    ['create_directory',{path:'src'}],
    ['create_file',{path:'src/test.c',content:'x'}],
    ['rename_file',{path:'src/test.c',new_path:'test.c'}],
    ['remove_directory',{path:'src'}]
  ]){
    await (await prepareChange(root,name,args,opts)).apply();
  }
  await missing(at(trash));
});

test('an automatic change requires the pinned root at prepare and again at apply',async t=>{
  const {root,temp,at}=await fixture(t,{'a.c':'source'});
  const other=join(temp,'other');
  await fs.mkdir(other);
  const opts=await session(root);
  const args={path:'a.c'};
  for(const invalid of [{},null,{recoverable:true},{rootId:opts.rootId},{...opts,rootId:await projectIdentity(other)}]){
    await assert.rejects(prepareChange(root,'delete_file',args,invalid));
  }
  const change=await prepareChange(root,'delete_file',args,opts);
  const old=join(temp,'old');
  await fs.rename(root,old);
  await fs.mkdir(root);
  await fs.writeFile(at('a.c'),'source');
  assert.notEqual(await projectIdentity(root),opts.rootId);
  await assert.rejects(prepareChange(root,'delete_file',args,opts));
  await assert.rejects(change.apply());
  assert.equal(await fs.readFile(at('a.c'),'utf8'),'source');
  assert.equal(await fs.readFile(join(old,'a.c'),'utf8'),'source');
  await missing(at(trash));
  await missing(join(old,trash));
  await fs.symlink(root,join(temp,'alias'));
  await assert.rejects(projectIdentity(join(temp,'alias')));
});

test('an unsafe, redirected or full recovery directory blocks the change without removing old versions',async t=>{
  const {root,temp,at,read}=await fixture(t,{'a.c':'old'});
  const options=await session(root);
  async function blocked(){
    const edit=await prepareChange(root,'edit_file',{path:'a.c',...replace},options);
    await assert.rejects(edit.apply(),e=>!e.message.includes(temp));
    assert.equal(await read('a.c'),'old');
  }
  const elsewhere=join(temp,'outside');
  await fs.mkdir(elsewhere,{mode:0o700});
  await fs.symlink(elsewhere,at(trash));
  await blocked();
  assert.deepEqual(await fs.readdir(elsewhere),[]);
  await fs.unlink(at(trash));
  await fs.writeFile(at(trash),'untouched');
  await blocked();
  assert.equal(await read(trash),'untouched');
  await fs.unlink(at(trash));
  await fs.mkdir(at(trash));
  await fs.chmod(at(trash),0o755);
  await blocked();
  await fs.chmod(at(trash),0o700);
  await fs.symlink(elsewhere,at(trash+'/link'));
  await blocked();
  await fs.unlink(at(trash+'/link'));
  for(let i=0;i<256;i++)await fs.mkdir(at(trash+'/old-'+i),{mode:0o700});
  await blocked();
  assert.equal((await fs.readdir(at(trash))).length,256);
});

test('a failed backup sync or a replacement of the recovery folder never permits deletion',async t=>{
  for(const swap of [false,true]){
    const {root,at,temp,read}=await fixture(t,{'a.c':'private reviewed contents'});
    const opts=await session(root);
    const del=await prepareChange(root,'delete_file',{path:'a.c'},opts);
    const open=fs.open;
    let ran=false;
    t.mock.method(fs,'open',async function(name,flags,...rest){
      const file=await open(name,flags,...rest);
      if(flags & require('node:fs').constants.O_CREAT){
        const sync=file.sync.bind(file);
        t.mock.method(file,'sync',async()=>{
          ran=true;
          if(!swap)throw Error('ENOSPC '+root);
          await sync();
          await fs.rename(at(trash),join(temp,'moved'));
          await fs.symlink(join(temp,'moved'),at(trash));
        });
      }
      return file;
    });
    try{await assert.rejects(del.apply(),e=>!e.message.includes(temp)&&!e.message.includes('private reviewed'))}
    finally{t.mock.restoreAll()}
    assert.ok(ran);
    assert.equal(await read('a.c'),'private reviewed contents');
    if(!swap){
      const [version]=await fs.readdir(at(trash));
      await missing(at(join(trash,version,'a.c')));
    }
    await assert.rejects(del.apply(),/уже использован/);
  }
});
