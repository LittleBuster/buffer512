'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {randomUUID}=require('node:crypto');
const {createExchangeLog,logDirectory}=require('../../dist/shared/exchange-log.cjs');
const {readExchangeLog}=require('../../dist/shared/read-exchange-log.cjs');
const {observeExchange}=require('../../dist/desktop/exchange-status.cjs');

const now=Date.UTC(2026,0,2,0,0,1),day=86_400_000;
function setup(t){
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-reader-')));
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}));
  const folder=join(home,'Logs');
  const file=(time=now)=>join(folder,'exchange-'+new Date(time).toISOString().slice(0,10)+'.jsonl');
  const write=(contents,time)=>{
    logDirectory(home);
    fs.writeFileSync(file(time),contents,{mode:0o600});
  };
  const read=()=>readExchangeLog(home,now);
  return {home,folder,file,write,read};
}
function row(values={},at=now){
  return {time:new Date(at).toISOString(),source:'transfer',action:'send',reason:'Нет ответа',platform:'linux',...values};
}
const line=(values,at)=>JSON.stringify(row(values,at))+'\n';

test('Missing journal or app folder returns an empty view without creating anything',async t=>{
  const {home,folder,read}=setup(t);
  const empty={entries:[],truncated:false,skipped:0};
  assert.deepEqual(await read(),{...empty,folder});
  assert.equal(fs.existsSync(folder),false);
  const missing=join(home,'missing');
  assert.deepEqual(await readExchangeLog(missing),{...empty,folder:join(missing,'Logs')});
  assert.equal(fs.existsSync(missing),false);
});

test('Daily journal includes exactly the last 14 UTC dates and orders ties by append order',async t=>{
  const {read,write}=setup(t);
  const earlier=now-13*day,expired=now-14*day,future=now+day;
  write(line({current:1})+line({current:2})+line({current:0},now-1000));
  write(line({},earlier),earlier);
  write(line({},expired),expired);
  write(line({},future),future);
  const view=await read();
  assert.equal(view.truncated,false);
  assert.equal(view.skipped,0);
  assert.deepEqual(view.entries,[row({current:2}),row({current:1}),row({current:0},now-1000),row({},earlier)]);
});

test('Entries from the writer preserve safe optional fields and the underlying error',async t=>{
  const {home,read}=setup(t);
  t.mock.method(Date,'now',()=>now);
  const id=randomUUID();
  const cause=Object.assign(Error('Буфер обмена не ответил при чтении'),{code:'ETIMEDOUT'});
  const error=Object.assign(Error('Связь прервалась',{cause}),{code:'EIO'});
  createExchangeLog(home,'darwin','2.1.0')({
    source:'mcp',action:'Сессия · Индекс · read_source · private-file.c',cause:error,id,elapsedMs:17,current:0,total:2
  });
  const {entries,skipped}=await read();
  assert.equal(skipped,0);
  assert.deepEqual(entries,[row({source:'mcp',action:'Сессия · Индекс · read_source',platform:'darwin',
    id,version:'2.1.0',elapsedMs:17,current:0,total:2,reason:'Связь прервалась',code:'EIO',
    underlying:{reason:'Таймаут чтения буфера',code:'ETIMEDOUT'}})]);
});

test('Broken lines and extra fields cannot carry unrelated data into the returned view',async t=>{
  const {write,read}=setup(t);
  const bad=[
    '{\n','[]\n',line({source:'unknown'}),line({time:'bad'}),line({},now-day),
    line({reason:'x'.repeat(5000)}),line({id:'invalid'}),line({current:-1}),line({total:1.5}),
    line({action:'one\ntwo'}),line({underlying:{code:'EIO'}}),line({code:9})
  ];
  const invalidUtf=Buffer.from(line({action:'invalid-encoding'}));
  invalidUtf[invalidUtf.indexOf('invalid-encoding')]=255;
  write(Buffer.concat([Buffer.from(bad.join('')),invalidUtf,Buffer.from(line({private:'private',
    underlying:{reason:'Нет ответа',stack:'private'}})),Buffer.from('{"incomplete":')]));
  const view=await read();
  assert.equal(view.skipped,bad.length+2);
  assert.equal(view.truncated,false);
  assert.deepEqual(view.entries,[row({underlying:{reason:'Нет ответа'}})]);
});

test('The 1000-line budget spans daily files and counts malformed records',async t=>{
  const {read,write}=setup(t);
  write(Array.from({length:998},(_,current)=>line({current})).join(''));
  write(line({current:2000},now-day)+'broken\n',now-day);
  const exact=await read();
  assert.equal(exact.truncated,false);
  assert.equal(exact.entries.length,999);
  assert.equal(exact.skipped,1);
  write(line({current:3000},now-2*day),now-2*day);
  const full=await read();
  assert.equal(full.truncated,true);
  assert.deepEqual(full.entries,exact.entries);
  assert.equal(full.entries[0].current,997);
  assert.equal(full.entries.at(-1).current,2000);
});

test('Only the bounded tail is read and a partial line at its start is ignored',async t=>{
  const {read,write,file}=setup(t);
  write(line({current:1}));
  fs.truncateSync(file(),16*1024*1024);
  fs.appendFileSync(file(),'\n'+line({current:2})+JSON.stringify(row({current:3})));
  const view=await read();
  assert.deepEqual(view.entries.map(entry=>entry.current),[3,2]);
  assert.equal(view.truncated,true);
  assert.equal(view.skipped,0);
});

test('A hard-linked or non-private journal is refused without producing a new error in it',async t=>{
  const {home,read,file}=setup(t);
  const target=join(home,'target');
  fs.writeFileSync(target,line(),{mode:0o600});
  logDirectory(home);
  fs.linkSync(target,file());
  await assert.rejects(read(),/файл/);
  if(process.getuid){
    fs.unlinkSync(file());
    fs.symlinkSync(target,file());
    await assert.rejects(read(),/файл/);
    fs.unlinkSync(file());
    fs.writeFileSync(file(),line(),{mode:0o600});
    fs.chmodSync(file(),0o644);
    await assert.rejects(read(),/файл/);
  }
  assert.equal(fs.readFileSync(target,'utf8'),line());
});

test('A linked or non-private Logs directory is refused', {skip:!process.getuid},async t=>{
  const {home,folder,read}=setup(t);
  const target=join(home,'other');
  fs.mkdirSync(target,{mode:0o700});
  fs.symlinkSync(target,folder);
  await assert.rejects(read(),/каталог/);
  fs.unlinkSync(folder);
  fs.mkdirSync(folder,{mode:0o700});
  fs.chmodSync(folder,0o755);
  await assert.rejects(read(),/каталог/);
});

test('Opening and reading diagnostics does not feed back into MCP status monitoring',()=>{
  const events=[];
  const observer=observeExchange(error=>events.push(error));
  const pending={id:randomUUID(),action:'read_source',start:Date.now()-620000,status:'running',end:null};
  observer.receive('mcpLog',{entries:[pending]});
  observer.receive('readErrorLog',{entries:[],truncated:false,folder:'/tmp',skipped:0});
  observer.failed('readErrorLog',Error('read failed'));
  observer.failed('openErrorLog',Error('open failed'));
  observer.receive('mcpLog',{entries:[pending]});
  assert.equal(events.length,1);
  assert.equal(events[0].action,'read_source');
});
