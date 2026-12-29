'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {createActivity,describe}=require('../../dist/mcp/mcp-activity.cjs');

function temp(t){
  const home=fs.mkdtempSync(join(tmpdir(),'b512-log-'));
  const parent=join(home,'Library','Application Support');
  fs.mkdirSync(parent,{recursive:true});
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}));
  const dir=join(parent,'Clip512','Session'),file=join(dir,'activity.json');
  return {home,dir,file,read:()=>JSON.parse(fs.readFileSync(file,'utf8'))};
}

test('Activity persists start, duration and a single final status. Clearing in the GUI is respected',t=>{
  const {home,dir,file,read}=temp(t);
  const a=createActivity(home),b=createActivity(home);
  const processA=a.begin('Запрос');
  const processB=b.begin('Список файлов');
  assert.equal(fs.statSync(dir).mode&0o777,0o700);
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  assert.equal(read()[0].status,'running');
  assert.equal(read()[0].end,null);
  processA.rename(describe('read_file',{path:'src/entry.c',start_line:50,end_line:62}));
  processB.finish('cancelled');
  processA.finish();
  processA.finish('error');
  const entries=read();
  assert.equal(entries.length,2);
  assert.match(entries[0].action,/src\/entry.c · строки 50–62/);
  assert.deepEqual(entries.map(e=>e.status),['done','cancelled']);
  assert.ok(entries.every(e=>e.start>0&&e.end>=e.start));
  const pending=a.begin('Загрузка');
  fs.unlinkSync(file);
  pending.finish();
  assert.deepEqual(read(),[]);
});

test('Latest 100 actions only, no search text, untrusted control chars or symbol values',t=>{
  const {home,read}=temp(t);
  const log=createActivity(home);
  for(let i=1;i<=100;i++)log.begin('Действие '+i).finish();
  log.begin(describe('grep',{query:'secret string'})).finish('error');
  log.begin(describe('find_symbol',{symbol:'confidential'})).finish();
  log.begin('опыт\n\u202E'+'я'.repeat(240)).finish();
  const entries=read();
  assert.equal(entries.length,100);
  assert.equal(entries[0].action,'Действие 4');
  assert.equal(entries.at(-1).action.length,160);
  assert.doesNotMatch(JSON.stringify(entries),/secret|confidential|\\n|\u202e/);
  log.clear();
  assert.deepEqual(read(),[]);
  assert.deepEqual(log.list(),[]);
});

test('Unsafe or linked log files do not redirect writes or prevent operations',t=>{
  const {home,file,dir}=temp(t);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const other=join(home,'outside');
  fs.writeFileSync(other,'preserve');
  fs.symlinkSync(other,file);
  const a=createActivity(home);
  a.begin('test').finish();
  assert.equal(fs.readFileSync(other,'utf8'),'preserve');
  assert.ok(fs.lstatSync(file).isSymbolicLink());
  assert.equal(a.list().length,1);
});
