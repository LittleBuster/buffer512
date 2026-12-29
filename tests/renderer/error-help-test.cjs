'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const script=readFileSync(join(__dirname,'../../dist/renderer/error-help.js'),'utf8');
const {errorHelp,errorAction}=new Function(script+'\nreturn {errorHelp,errorAction};')();

function help(reason,extras={}){
  return errorHelp({time:'2026-12-30T12:34:56.000Z',platform:'linux',source:'mcp',action:'exchange',reason,...extras});
}

test('error actions translate system names and preserve tool names and journal labels',()=>{
  for(const name of ['send','receive','copy','test','load','reset','save','clear','state','result','cancel',
    'mcpState','mcpLog','mcpPath','forgetProject','indexWatch','worker','mcpClearLog','clearMcpLog',
    'mcpProbe','mcpStartEdits','mcpListen','mcpListenChange','mcpPrepare','mcpPrepareSaved','mcpShare',
    'mcpChooseFolder','mcpForgetFolder','mcpAddFolder','mcpRemoveFolder','mcpAutoOn','mcpAutoOff','mcpFullAccess','exchange'])
    assert.match(errorAction(name),/[А-Яа-я]/,name);
  for(const name of ['read_source','git_cherry_pick','Открытие сессии MCP','Сессия · Правки · apply_patch',
    'Сбой доставки ответа · Индекс · search_code','Git · merge continue','constructor'])
    assert.equal(errorAction(name),name);
});

test('connection guidance matches the operation and does not treat an overdue task as completed',()=>{
  const timeout='Истекло время ожидания ответа';
  assert.match(help(timeout,{source:'transfer',action:'test'}).advice,/Ждать тест.*Начать тест/);
  for(const action of ['send','receive'])
    assert.match(help(timeout,{source:'transfer',action}).advice,/Принимать.*Передать/);
  assert.match(help(timeout,{action:'Проверка связи с Ubuntu'}).advice,/check_connection/);
  assert.match(help('Нет активной сессии MCP').advice,/start_edit_session/);
  assert.match(help('Нет ответа за 10 минут',{source:'ui'}).explanation,/ещё может выполняться/);
  assert.match(help('Принимающее приложение не поддерживает файлы снимка').explanation,/\.cts.*\.mts/);
});

test('an uncertain reply calls for checking actual changes, including Git, before a retry',()=>{
  for(const action of ['Сессия · сбой · получение ответа · Правки · apply_patch','Дописать текст в конец файла','edit_lines'])
    assert.match(help('Не удалось доставить ответ',{action}).advice,/Перед повтором правки проверь на Ubuntu/);
  assert.doesNotMatch(help('Не удалось доставить ответ',{action:'Чтение файла'}).advice,/повтором правки/);
  assert.match(help('Связь прервалась',{action:'Сессия · Git · commit'}).advice,/git_status.*git_log/);
  assert.match(help('Нет подтверждения правки. Проверь файл перед повтором').advice,/read_source/);
  assert.match(help('Ошибка применения правки').advice,/журнал MCP.*содержимое файлов/);
  assert.match(help('Неполный откат изменений').advice,/резервной копией/);
});

test('file, Git and source index errors have separate recovery steps',()=>{
  const checks=[
    ['Файл изменился после проверки',/read_source.*SHA-256/],
    ['Фрагмент не найден или неоднозначен',/old_text/],
    ['Контекст патча не совпадает с файлом',/dry_run=true/],
    ['Имя файла или папки уже занято',/свободное имя/],
    ['Путь или права доступа не позволяют изменить файл',/относительный путь/],
    ['Не удалось создать резервную копию',/резервных копий/],
    ['Данные превышают доступный размер',/диапазон строк.*исходник/],
    ['В запросе нет изменений',/повторять команду не нужно/],
    ['Ошибка операции Git',/git_branches/],
    ['Конфликт Git',/git_status.*git_stage/],
    ['Рабочая копия Git содержит изменения',/git_diff/],
    ['Ошибка доступа к удалённому репозиторию',/origin/],
    ['Индекс проекта недоступен',/папку.*путь.*project_summary/],
    ['Ошибка индексации или чтения исходника',/Индексация.*project_summary/]
  ];
  for(const [reason,expected] of checks)assert.match(help(reason).advice,expected,reason);
});

test('system error codes explain the specific failure without losing the underlying cause',()=>{
  const codes=['ETIMEDOUT','ENOENT','EACCES','EPERM','EIO','EBUSY','ENOSPC','EROFS','EPIPE','ECONNRESET',
    'EISDIR','ENOTDIR','EEXIST','EMFILE','ERR_WORKER_NOT_RUNNING'];
  const explanations=codes.map(code=>help('Ошибка системы',{code}).explanation);
  assert.equal(new Set(explanations).size,codes.length);
  const underlying={reason:'Ошибка системы',code:'ENOSPC'};
  const storage=help('Не удалось создать резервную копию',{underlying});
  assert.match(storage.explanation,/предыдущую версию.*не хватило места/);
  const profile=help('Ошибка системы',{source:'transfer',action:'save',code:'ENOSPC',underlying});
  assert.match(profile.explanation,/в памяти/);
  assert.equal(profile.explanation.match(/не хватило места/g).length,1);
  const lost=help('Связь прервалась',{underlying:{reason:'Таймаут чтения буфера',code:'ETIMEDOUT'}});
  assert.match(lost.explanation,/системного буфера/);
  assert.doesNotMatch(lost.explanation,/Один из этапов/);
});

test('unknown details fall back to local advice without echoing untrusted diagnostic strings',()=>{
  const unsafe='sensitive-detail';
  const notes=['mcp','ui','transfer'].map(source=>help(unsafe,{source,code:unsafe,underlying:{reason:unsafe}}));
  assert.equal(new Set(notes.map(note=>note.advice)).size,3);
  assert.ok(!JSON.stringify(notes).includes(unsafe));
  assert.match(help('Ошибка выполнения операции',{source:'ui',action:'indexWatch'}).advice,/project_summary/);
});
