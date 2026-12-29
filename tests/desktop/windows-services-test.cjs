'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {randomBytes,createCipheriv}=require('node:crypto');
const {createServices}=require('../../dist/desktop/services.cjs');
const {describe}=require('../../dist/mcp/mcp-activity.cjs');

const token='github_pat_'+'t'.repeat(28);
const snapshot={v:1,created:123,files:[['src/main.c','// Привет, тест!\n']]};
const failure=/защищённое хранилище/;

// A random opaque handle marks each encrypted value. The fake keyring and all
// corresponding plaintext live in process memory only.
function keyring() {
  const values=new Map();
  function seal(plain) {
    const id=randomBytes(32);
    values.set(id.toString('hex'),plain);
    return id;
  }
  function open(id) {
    const plain=values.get(id.toString('hex'));
    if(!plain)throw Error('wrong key '+token);
    return plain;
  }
  return {
    async isAsyncEncryptionAvailable(){return true},
    async encryptStringAsync(plain){return seal(plain)},
    async decryptStringAsync(bytes){return {result:open(bytes),shouldReEncrypt:false}},
    sync:{isEncryptionAvailable:()=>true,encryptString:seal,decryptString:open}
  };
}

function fixture(t) {
  const dir=fs.mkdtempSync(join(tmpdir(),'clip512-windows-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const root=join(dir,'App Data'),session=join(root,'Session');
  const keys=keyring(), app=createServices(root,keys,'win32');
  return {root,session,keys,app,project:join(session,'project.b512'),github:join(session,'github.b512')};
}

test('Windows stores a snapshot and a GitHub token separately, only on explicit save',async t=>{
  const {root,app,keys,session,project,github}=fixture(t);
  assert.equal(await app.loadToken(),null);
  assert.equal(await app.vault.load(),null);
  await app.forgetToken();
  await app.vault.forget();
  assert.deepEqual(app.entries(),[]);
  assert.equal(fs.existsSync(root),false);
  await app.saveToken(token);
  await app.vault.save(snapshot);
  const reopened=createServices(root,keys,'win32');
  assert.equal(await reopened.loadToken(),token);
  assert.deepEqual(await reopened.vault.load(),snapshot);
  assert.deepEqual(fs.readdirSync(session).sort(),['github.b512','project.b512']);
  for(const file of [github,project]) {
    const bytes=fs.readFileSync(file);
    for(const plain of [token,'src/main.c','Привет'])assert.ok(!bytes.includes(plain));
  }
  const original=fs.readFileSync(project);
  fs.copyFileSync(github,project);
  await assert.rejects(app.vault.load(),failure);
  fs.writeFileSync(project,original);
  await app.forgetToken();
  assert.equal(await reopened.loadToken(),null);
  assert.deepEqual(await reopened.vault.load(),snapshot);
  await reopened.saveToken(token);
  await app.vault.forget();
  assert.equal(await reopened.vault.load(),null);
  assert.equal(await reopened.loadToken(),token);
});

test('Windows activity log reflects other processes, preserves order, omits arguments and clears independently',async t=>{
  const {root,app,keys}=fixture(t);
  const other=createServices(root,keys,'win32');
  await app.vault.save(snapshot);
  await other.saveToken(token);
  const pending=other.activity.begin(describe('grep',{query:token}));
  app.activity.begin(describe('find_symbol',{symbol:'doNotInclude'})).finish('error');
  const rows=app.entries();
  assert.deepEqual(rows.map(x=>x.status),['running','error']);
  assert.ok(rows[0].start<=rows[1].start);
  assert.doesNotMatch(JSON.stringify(rows),/github_pat_|doNotInclude|Привет/);
  pending.finish();
  assert.deepEqual(other.entries().map(x=>x.status),['done','error']);
  app.clearLog();
  assert.deepEqual(other.entries(),[]);
  assert.equal(await app.loadToken(),token);
  assert.deepEqual(await app.vault.load(),snapshot);
});

test('Electron 45 unavailable or failed async encryption never falls back to sync or plaintext',async t=>{
  const {root,keys,app}=fixture(t);
  let fallback=false;
  keys.isEncryptionAvailable=()=>{fallback=true;return true};
  keys.encryptString=keys.sync.encryptString;
  keys.isAsyncEncryptionAvailable=async()=>false;
  await assert.rejects(app.saveToken(token),failure);
  keys.isAsyncEncryptionAvailable=async()=>true;
  keys.encryptStringAsync=async()=>{throw Error('sensitive: '+token)};
  await assert.rejects(app.saveToken(token),e=>failure.test(e.message)&&!e.message.includes(token));
  keys.encryptStringAsync=async plain=>Buffer.from(plain);
  await assert.rejects(app.vault.save(snapshot),failure);
  assert.equal(fallback,false);
  assert.equal(fs.existsSync(root),false);
  const legacy=createServices(root,keys.sync,'win32');
  await legacy.saveToken(token);
  assert.equal(await legacy.loadToken(),token);
  assert.equal(await app.loadToken(),token);
  keys.decryptStringAsync=async()=>({isTemporarilyUnavailable:true});
  await assert.rejects(app.loadToken(),failure);
  assert.equal(await legacy.loadToken(),token);
});

test('Storage rejects invalid snapshots, malformed tokens, damaged ciphertext and oversized files',async t=>{
  const {app,root,project,keys}=fixture(t);
  for(const value of [null,{}, {...snapshot,v:2},{...snapshot,created:0},
    {...snapshot,files:[['../private.c','x']]}]){
    await assert.rejects(app.vault.save(value),failure);
  }
  await assert.rejects(app.saveToken('123'),failure);
  assert.equal(fs.existsSync(root),false);
  await app.vault.save(snapshot);
  await assert.rejects(createServices(root,keyring(),'win32').vault.load(),failure);
  const original=fs.readFileSync(project);
  const {result}=await keys.decryptStringAsync(original);
  for(const text of ['{',JSON.stringify({...snapshot,v:0})]) {
    const bad=await keys.encryptStringAsync(result.replace(JSON.stringify(snapshot),text));
    fs.writeFileSync(project,bad);
    await assert.rejects(app.vault.load(),failure);
  }
  for(const bytes of [original.subarray(1),Buffer.alloc(0),Buffer.alloc(300000)]) {
    fs.writeFileSync(project,bytes);
    await assert.rejects(app.vault.load(),failure);
  }
  await app.vault.forget();
  assert.equal(fs.existsSync(project),false);
});

test('Cancellation and failed atomic replacement leave the previous vault intact and no temporary files',async t=>{
  const {app,session,keys,project}=fixture(t);
  await app.vault.save(snapshot);
  const prior=fs.readFileSync(project);
  const abort=new AbortController();
  const seal=keys.encryptStringAsync;
  keys.encryptStringAsync=async text=>{abort.abort();return seal(text)};
  await assert.rejects(app.vault.save({...snapshot,created:124},abort.signal),/отменено/);
  await assert.rejects(app.vault.save(snapshot,abort.signal),/отменено/);
  keys.encryptStringAsync=seal;
  const rename=t.mock.method(fs,'renameSync',()=>{throw Error('rename failed')});
  try { await assert.rejects(app.vault.save({...snapshot,created:125}),failure); }
  finally { rename.mock.restore(); }
  assert.deepEqual(fs.readdirSync(session),['project.b512']);
  assert.deepEqual(fs.readFileSync(project),prior);
  assert.deepEqual(await app.vault.load(),snapshot);
});

test('Key rotation refreshes ciphertext but cannot recreate a concurrently forgotten project',async t=>{
  const {app,root,keys,project}=fixture(t);
  await app.vault.save(snapshot);
  const before=fs.readFileSync(project), decrypt=keys.decryptStringAsync;
  keys.decryptStringAsync=async bytes=>({...await decrypt(bytes),shouldReEncrypt:true});
  assert.deepEqual(await app.vault.load(),snapshot);
  assert.notDeepEqual(fs.readFileSync(project),before);
  const other=createServices(root,keys,'win32'), seal=keys.encryptStringAsync;
  keys.encryptStringAsync=async text=>{await other.vault.forget();return seal(text)};
  await app.vault.load();
  assert.equal(fs.existsSync(project),false);
});

test('Unsafe files, hard links and redirected directories cannot be read, replaced or deleted',async t=>{
  const {app,root,session,project}=fixture(t);
  await app.vault.save(snapshot);
  const saved=fs.readFileSync(project);
  async function checkBlocked(){
    await assert.rejects(app.vault.load(),failure);
    await assert.rejects(app.vault.save(snapshot),failure);
    await assert.rejects(app.vault.forget(),failure);
  }
  const moved=root+'-other';
  fs.linkSync(project,moved);
  await checkBlocked();
  fs.unlinkSync(moved);
  if(process.platform!=='win32') {
    fs.renameSync(project,moved);
    fs.symlinkSync(moved,project);
    await checkBlocked();
    fs.unlinkSync(project);
    fs.renameSync(moved,project);
    fs.chmodSync(project,0o644);
    await checkBlocked();
    fs.chmodSync(project,0o600);
  }
  for(const path of [session,root]) {
    fs.renameSync(path,moved);
    fs.symlinkSync(moved,path,process.platform==='win32'?'junction':'dir');
    await checkBlocked();
    app.activity.begin('Проверка').finish();
    assert.equal(fs.existsSync(join(session,'activity.json')),false);
    fs.unlinkSync(path);
    fs.renameSync(moved,path);
  }
  assert.deepEqual(fs.readFileSync(project),saved);
});

test('Linux exposes credentials only and does not fall back to basic_text',async t=>{
  const {root,keys,github}=fixture(t);
  const app=createServices(root,keys,'linux');
  assert.equal(app.vault,undefined);
  assert.equal(app.activity,undefined);
  assert.equal(await app.viewer(),'unknown');
  assert.equal(await app.loadToken(),null);
  await assert.rejects(app.saveToken(token),failure);
  for(const backend of ['basic_text','unknown',null]){
    keys.getSelectedStorageBackend=()=>backend;
    await assert.rejects(app.saveToken(token),failure);
    assert.ok(!fs.existsSync(root));
  }
  for(const backend of ['gnome_libsecret','kwallet','kwallet5','kwallet6']){
    keys.getSelectedStorageBackend=()=>backend;
    await app.saveToken(token);
    assert.equal(await app.loadToken(),token);
    assert.ok(!fs.readFileSync(github).includes(token));
    keys.getSelectedStorageBackend=()=> 'basic_text';
    await assert.rejects(app.loadToken(),failure);
    await app.forgetToken();
    assert.equal(await app.loadToken(),null);
  }
});

// Simulate the old macOS Keychain and the previous CryptoKit file format.
// No subprocess is launched and no real home directory or credential is used.
function macFixture(t){
  const {root,keys}=fixture(t);
  const support=join(root,'Library','Application Support');
  fs.mkdirSync(support,{recursive:true,mode:0o700});
  const session=join(support,'Clip512','Session'),file=join(session,'project.b512');
  const key=randomBytes(32);
  key[0]=0;
  key[31]=10;
  const calls=[];
  const system={remembered:false,processes:'',key,raw:false};
  async function runMac(path,args){
    calls.push([path,args]);
    if(path==='/bin/ps')return Buffer.from(system.processes);
    if(path==='/usr/bin/defaults'){
      assert.deepEqual(args.slice(1),['local.clip512.desktop','rememberReleaseLogin']);
      if(args[0]==='delete')system.remembered=false;
      return Buffer.from(system.remembered?'1\n':'0\n');
    }
    assert.equal(path,'/usr/bin/security');
    if(args[2]==='project.b512'){
      if(args[0]==='delete-generic-password'){system.key=null;return}
      if(!system.key)return null;
      return system.raw?Buffer.concat([system.key,Buffer.from('\n')]):Buffer.from(system.key.toString('hex')+'\n');
    }
    assert.equal(args[2],'LittleBuster/buffer512');
    if(args[0]==='delete-generic-password')return;
    return Buffer.from(token+'\n');
  }
  function writeOld(){
    fs.mkdirSync(session,{recursive:true,mode:0o700});
    const header=Buffer.from('B512P1'),nonce=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',key,nonce);
    cipher.setAAD(header);
    const raw=Buffer.concat([header,nonce,cipher.update(JSON.stringify(snapshot)),cipher.final(),cipher.getAuthTag()]);
    fs.writeFileSync(file,raw,{mode:0o600});
    return raw;
  }
  const open=()=>createServices(join(root,'Electron'),keys,'darwin',{home:root,runMac});
  return {app:open(),open,session,file,system,calls,writeOld};
}

test('Mac keeps MCP file locations and loads authenticated CryptoKit snapshots with binary or hex keys',async t=>{
  const {app,open,session,file,system,calls,writeOld}=macFixture(t);
  assert.equal(app.vault.exists(),false);
  assert.equal(await app.vault.load(),null);
  const prior=writeOld();
  assert.equal(app.vault.exists(),true);
  assert.equal(calls.length,0);
  assert.deepEqual(await app.vault.load(),snapshot);
  system.raw=true;
  assert.deepEqual(await app.vault.load(),snapshot);
  assert.deepEqual(fs.readFileSync(file),prior);
  const corrupt=Buffer.from(prior);
  corrupt[corrupt.length-1]^=1;
  fs.writeFileSync(file,corrupt);
  await assert.rejects(app.vault.load(),failure);
  fs.writeFileSync(file,prior);
  await app.vault.save({...snapshot,created:456});
  assert.ok(!fs.readFileSync(file).includes('src/main.c'));
  app.activity.begin('Тест').finish();
  assert.ok(fs.existsSync(join(session,'activity.json')));
  const reopened=open();
  assert.equal(reopened.entries()[0].action,'Тест');
  assert.deepEqual(await reopened.vault.load(),{...snapshot,created:456});
  await reopened.vault.forget();
  assert.equal(app.vault.exists(),false);
  writeOld();
  await app.vault.forget();
  assert.equal(system.key,null);
  assert.equal(app.vault.exists(),false);
});

test('Mac legacy login respects opt-in and logout, viewer status only inspects process names',async t=>{
  const {app,system,calls}=macFixture(t);
  assert.equal(await app.loadToken(),null);
  assert.equal(calls.some(([p])=>p==='/usr/bin/security'),false);
  system.remembered=true;
  assert.equal(await app.loadToken(),token);
  await app.saveToken('github_pat_'+'y'.repeat(30));
  assert.notEqual(await app.loadToken(),token);
  await app.forgetToken();
  assert.equal(system.remembered,false);
  assert.equal(await app.loadToken(),null);
  assert.equal(await app.viewer(),'unknown');
  system.processes='/usr/bin/bash\n/usr/local/bin/remote-viewer-backup\n';
  assert.equal(await app.viewer(),'not_seen');
  system.processes+='/Applications/Viewer512.app/Contents/MacOS/Viewer512\n';
  assert.equal(await app.viewer(),'detected');
  assert.ok(!JSON.stringify(calls).includes(token));
});

test('snapshot storage retains large valid UTF-8 data across save and load',async t=>{
  const {app}=fixture(t);
  const large={...snapshot,files:[['x.c','я'.repeat(200001)]]};
  await app.vault.save(large);
  assert.deepEqual(await app.vault.load(),large);
});
