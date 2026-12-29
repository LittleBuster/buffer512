'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {randomUUID}=require('node:crypto');
const {createActivity}=require('../../dist/mcp/mcp-activity.cjs');
const {createExchangeLog,logDirectory}=require('../../dist/shared/exchange-log.cjs');
const {observeExchange}=require('../../dist/desktop/exchange-status.cjs');
const {isUiRequest}=require('../../dist/desktop/ui-request.cjs');

function setup(t){
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-log-')));
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}));
  const log=createExchangeLog(home,'darwin','2.1.0');
  const dir=join(home,'Logs');
  const read=()=>fs.readdirSync(dir).filter(name=>name.startsWith('exchange-')).sort().flatMap(name=>
    fs.readFileSync(join(dir,name),'utf8').trimEnd().split('\n').map(line=>JSON.parse(line)));
  return {home,log,dir,read};
}

test('Persistent and in-memory MCP rows log one terminal failure even across renames and clears',t=>{
  const {home,log,read}=setup(t);
  const a=createActivity(undefined,{folder:home,onError:log});
  const b=createActivity(undefined,{onError:createExchangeLog(home,'darwin','2.1.0')});
  a.begin('Чтение файла · private-fixture.c').finish();
  b.begin('Ожидание разового запроса').finish('cancelled');
  assert.equal(fs.existsSync(join(home,'Logs')),false);
  const entry=a.begin('Запрос MCP');
  entry.rename('Сессия · обрыв связи · Индекс · read_source · private-fixture.c');
  const inner=Object.assign(Error('Буфер обмена не ответил при чтении за 20 с. private-fixture'),{code:'ETIMEDOUT'});
  entry.finish('error',Error('Связь прервалась. private-fixture',{cause:inner}));
  entry.finish('error',Error('second failure'));
  const {id}=a.history().at(-1);
  const later=b.begin('Заменить фрагмент в файле «private-fixture.c»');
  a.clear();
  b.clear();
  later.finish('error',Object.assign(Error('github_pat_private-fixture'),{code:'private-fixture'}));
  const records=read();
  assert.equal(records.length,2);
  assert.equal(records[0].id,id);
  assert.equal(records[0].action,'Сессия · обрыв связи · Индекс · read_source');
  assert.equal(records[0].underlying.code,'ETIMEDOUT');
  assert.match(records[0].underlying.reason,/чтения/);
  assert.equal(records[1].action,'Заменить фрагмент в файле');
  assert.doesNotMatch(JSON.stringify(records),/private-fixture|github_pat_|second failure/);
});

test('Real edit failures distinguish stale content, ambiguous matches and mismatched patches',{skip:process.platform==='win32'},async t=>{
  const {prepareChange,projectIdentity}=require('../../dist/edits/project-change.cjs');
  const {runEdit}=require('../../dist/edits/advanced-edits.cjs');
  const {home,log,read}=setup(t);
  const root=join(home,'project'),path='private-fixture.c';
  fs.mkdirSync(root);
  fs.writeFileSync(join(root,path),'sample-content\nsample-content\n');
  const rootId=await projectIdentity(root);
  async function failure(action,promise){
    await assert.rejects(promise,cause=>{
      log({source:'mcp',action:action+' · '+path,cause});
      return true;
    });
  }
  await failure('Заменить фрагмент в файле',prepareChange(root,'edit_file',{path,old_text:'sample-content',new_text:'updated'}));
  await failure('Изменить строки файла',prepareChange(root,'edit_lines',{
    path,start_line:1,end_line:1,new_text:'updated',expected_sha256:'0'.repeat(64)
  },{recoverable:true,rootId}));
  const patch='--- a/'+path+'\n+++ b/'+path+'\n@@ -1 +1 @@\n-absent\n+updated\n';
  await failure('Правки · apply_patch',runEdit(root,'apply_patch',{patch},{rootId}));
  await failure('Создать файл',prepareChange(root,'create_file',{path,content:'updated'}));
  const rows=read();
  assert.deepEqual(rows.map(row=>row.reason),[
    'Фрагмент не найден или неоднозначен','Файл изменился после проверки',
    'Контекст патча не совпадает с файлом','Имя файла или папки уже занято'
  ]);
  assert.doesNotMatch(JSON.stringify(rows),/private-fixture|sample-content|updated|absent/);
});

test('Diagnostics classify edit, Git and source index failures without retaining paths or peer messages',t=>{
  const {log,read}=setup(t);
  const cases=[
    ['Правки · multi_edit','Объём текста превышает возможности Node.js.','Данные превышают доступный размер'],
    ['Изменить строки файла','Размер исходника превышает возможности текстового движка.','Данные превышают доступный размер'],
    ['Заменить фрагмент в файле','После просмотра файл или папка изменились.','Файл изменился после проверки'],
    ['Правки · multi_edit','Файлы изменились. Запроси актуальное содержимое.','Файл изменился после проверки'],
    ['Правки · apply_patch','В патче нет изменений.','В запросе нет изменений'],
    ['Правки · apply_patch','Проверь заголовки, диапазоны строк и формат unified diff.','Некорректный запрос или ответ'],
    ['Правки · rollback','Откат неполный. Проверь файлы на Ubuntu и копии в .buffer512-trash.','Неполный откат изменений'],
    ['Правки · multi_edit','Проверь относительный путь к исходнику и доступ к папке на Ubuntu.','Путь или права доступа не позволяют изменить файл'],
    ['Удалить файл','Не удалось сохранить резервную копию. Проверь место и права на папку .buffer512-trash.','Не удалось создать резервную копию'],
    ['Создать файл','Изменение не выполнено. Проверь журнал и путь на Ubuntu.','Ошибка применения правки'],
    ['Создать файл','Подтверждение не получено. Проверь состояние файла на Ubuntu перед повтором.','Нет подтверждения правки. Проверь файл перед повтором'],
    ['Сессия · Git · pull','Нужна чистая рабочая копия без неподготовленных файлов.','Рабочая копия Git содержит изменения'],
    ['Git · commit','В индексе Git есть недоступные или непроверенные изменения.','Рабочая копия Git содержит изменения'],
    ['Git · rebase','Rebase остановлен. Проверь конфликтующие файлы через git_status.','Конфликт Git'],
    ['Git · fetch','Проверь SSH-доступ к origin, известные ключи хостов и состояние ветки на Ubuntu.','Ошибка доступа к удалённому репозиторию'],
    ['Git · status','Превышено время ожидания Git.','Истекло время ожидания ответа'],
    ['Сессия · Git · commit','Нет подготовленных изменений.','Ошибка операции Git'],
    ['Индекс · read_source','Путь или индекс недоступен. Проверь выбранную папку.','Индекс проекта недоступен'],
    ['Сессия · Индекс · search_code','database is locked','Ошибка индексации или чтения исходника'],
    ['Индекс · read_source','Строка длиннее лимита ответа.','Данные превышают доступный размер'],
    ['receive','Текст не прошёл проверку SHA-256. Повтори отправку.','Не совпала контрольная сумма'],
    ['receive','Unknown response','Ошибка выполнения операции']
  ];
  for(const [action,message] of cases)
    log({source:'mcp',action:action+' · private-fixture.c',cause:message+' /home/private-fixture.c\npeer-payload'});
  const rows=read();
  assert.deepEqual(rows.map(row=>row.reason),cases.map(row=>row[2]));
  assert.doesNotMatch(JSON.stringify(rows),/private-fixture|peer-payload|\/home|\.buffer512-trash|database is locked/);
});

test('Daily diagnostics retain 14 UTC days and leave unrelated files alone',t=>{
  const {home,log,dir}=setup(t);
  const now=Date.UTC(2026,3,14,23,59,59);
  t.mock.method(Date,'now',()=>now);
  const write=()=>log({source:'transfer',action:'receive',cause:Error('Нет ответа.'),current:2,total:5});
  write();
  assert.equal(logDirectory(home),dir);
  const file=join(dir,'exchange-2026-04-14.jsonl');
  if(process.getuid){
    assert.equal(fs.statSync(dir).mode&0o777,0o700);
    assert.equal(fs.statSync(file).mode&0o777,0o600);
  }
  for(const name of ['exchange-2026-04-01.jsonl','exchange-2026-04-02.jsonl','keep.txt'])
    fs.writeFileSync(join(dir,name),'keep',{mode:0o600});
  Date.now.mock.mockImplementation(()=>now+1000);
  write();
  assert.deepEqual(fs.readdirSync(dir).sort(),[
    'exchange-2026-04-02.jsonl','exchange-2026-04-14.jsonl','exchange-2026-04-15.jsonl','keep.txt']);
  const row=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(row.current,2);
  assert.equal(row.total,5);
});

test('Unexpected file or directory cannot break an exchange or redirect diagnostics',t=>{
  const {home,log,dir}=setup(t);
  const write=()=>log({source:'mcp',action:'Проверка связи с Ubuntu',cause:Error('Нет ответа.')});
  fs.writeFileSync(dir,'ordinary file');
  assert.doesNotThrow(write);
  assert.equal(fs.readFileSync(dir,'utf8'),'ordinary file');
  fs.unlinkSync(dir);
  const dest=join(home,'target');
  fs.writeFileSync(dest,'do not change',{mode:0o600});
  const file=join(logDirectory(home),'exchange-'+new Date().toISOString().slice(0,10)+'.jsonl');
  fs.linkSync(dest,file);
  write();
  if(process.platform!=='win32'){
    fs.unlinkSync(file);
    fs.symlinkSync(dest,file);
    write();
  }
  assert.equal(fs.readFileSync(dest,'utf8'),'do not change');
});

test('Repeated polls do not multiply red no-response, index or UI failures',t=>{
  const {log,read}=setup(t);
  const status=observeExchange(log);
  const start=Date.now()-620000;
  const entry={id:randomUUID(),action:'Чтение файла · private-fixture.c',start,status:'running',end:null};
  const auto={...entry,id:randomUUID(),action:'Автоприём сессии MCP'};
  for(let i=0;i<5;i++){
    const entries=[{...entry},{...auto}];
    status.receive('mcpLog',{entries});
    assert.equal(entries[0].noResponse,true);
    assert.equal(entries[1].noResponse,undefined);
    status.receive('indexWatch',{indexStatus:{phase:'error',processed:4,total:29}});
    status.failed('mcpState',Error('IPC private-fixture'));
  }
  status.receive('mcpState',{mcp:{log:[entry]}});
  status.failed('mcpState',Error('IPC private-fixture'));
  status.failed('authorize',Error('private-fixture'));
  const records=read();
  assert.equal(records.length,4);
  assert.equal(records[0].id,entry.id);
  assert.match(records[0].reason,/10 минут/);
  assert.equal(records[1].current,4);
  assert.equal(records[1].total,29);
  assert.doesNotMatch(JSON.stringify(records),/private-fixture/);
});

test('The diagnostics button can only open the fixed application folder',()=>{
  assert.equal(isUiRequest({action:'openErrorLog',seq:1}),true);
  assert.equal(isUiRequest({action:'openErrorLog',seq:2,path:'/tmp'}),false);
  assert.equal(isUiRequest({action:'openErrorLog',seq:2,text:'file'}),false);
});
