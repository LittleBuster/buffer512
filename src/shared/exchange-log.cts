import * as fs from 'node:fs';
import {join} from 'node:path';
import {checkFile,privateDirectory,privateFile} from './private-files.cjs';

interface ExchangeFailure {
  source:'transfer'|'mcp'|'ui';
  action:string;
  cause:unknown;
  id?:string;
  elapsedMs?:number;
  current?:number;
  total?:number;
}
export type ErrorSink=(failure:ExchangeFailure)=>void;

// Neither exception messages (which can come from the peer) nor journal
// captions (which contain paths) are safe to copy verbatim to diagnostics.
const operations=new Set([
  'send','receive','test','copy','clear','save','reset','load','state','result','cancel',
  'mcpState','mcpLog','mcpPath','forgetProject','indexWatch','worker','mcpClearLog','clearMcpLog',
  'mcpProbe','mcpStartEdits','mcpListen','mcpListenChange','mcpPrepare','mcpPrepareSaved','mcpShare',
  'mcpChooseFolder','mcpForgetFolder','mcpAddFolder','mcpRemoveFolder','mcpAutoOn','mcpAutoOff','mcpFullAccess',
  'Открытие сессии MCP','Завершение сессии MCP','Статус проекта','Приём проекта','Закрытие проекта',
  'Проверка связи с Ubuntu','Проверка связи с Mac','Список файлов','Чтение файла','Поиск текста','Поиск символа',
  'Подготовка снимка проекта','Передача снимка на Mac','Передача снимка','Просмотр снимка','Ожидание разового запроса',
  'Отправка отказа','Отправка результата на Mac','Отправка статуса правки','Ожидание одной правки',
  'Автоприём сессии MCP','Согласование сессии MCP','Обрыв связи MCP','Восстановление сессии MCP',
  'Список папок Buffer512','Смена папки Buffer512','Пакет запросов','Статистика обмена MCP',
  'Создать файл','Заменить фрагмент в файле','Переименовать файл','Удалить файл','Создать папку',
  'Удалить пустую папку','Скопировать файл без перезаписи','Дописать текст в конец файла','Изменить строки файла'
]);
function operation(title:string):string{
  const parts=title.slice(0,200).split(' «')[0].split(' · ');
  const prefix:string[]=[];
  while(parts.length>1&&['Сессия','сбой','получение ответа','отправка запроса','обрыв связи','Просмотр',
    'Согласование','Снимок','Ubuntu','Сбой доставки ответа','Из кэша','Только изменения'].includes(parts[0]))
    prefix.push(parts.shift()!);
  const [name,tool]=parts;
  // Only the second position in these summaries is an internal tool name.
  if(['Индекс','Правки','Память проекта','Анализ','Git'].includes(name)&&/^[a-z_ ]{1,48}$/.test(tool||''))
    prefix.push(name,tool);
  else if(name==='Задержка буфера'){
    prefix.push(name);
    if(['приём запроса','отправка ответа'].includes(tool))prefix.push(tool);
    if(['повтор чтения','ожидание записи'].includes(parts[2]))prefix.push(parts[2]);
  }else if(operations.has(name))prefix.push(name);
  return prefix.join(' · ')||'exchange';
}
// Match the specific failure before generic words in the advice following it.
// In particular, a stale file hash is unrelated to the transfer checksum,
// and the Git staging area is unrelated to the source index.
const reasons:[RegExp,string][]=[
  [/не ответил.*чтени/i,'Таймаут чтения буфера'],
  [/не ответил.*записи/i,'Таймаут записи в буфер'],
  [/нет доступа к буферу|утилиту для буфера/i,'Буфер обмена недоступен'],
  [/буфер изменился/i,'Содержимое буфера изменилось во время обмена'],
  [/нет подтверждения части/i,'Не получено подтверждение пакета'],
  [/не прошёл проверку SHA/i,'Не совпала контрольная сумма'],
  [/нет ответа за 10 минут/i,'Нет ответа за 10 минут'],
  [/нет ответа|не ответил|истекло|таймаут|timed out|превышено время ожидания|сканирование заняло больше/i,'Истекло время ожидания ответа'],
  [/статус правки не получен|подтверждение не получено.*состояние файла/i,'Нет подтверждения правки. Проверь файл перед повтором'],
  [/подпись или номер правки/i,'Ответ не соответствует сессии MCP'],
  [/заверши запрос MCP|дождись завершения|сначала заверши|сессия уже открыта/i,'Уже выполняется другая операция'],
  [/совместимых файлов нет/i,'Принимающее приложение не поддерживает файлы снимка'],
  [/приглашение не получено|вызови start_edit_session|сессия MCP недоступна/i,'Нет активной сессии MCP'],
  [/связь прервалась|обрыв связи|не восстановлена|передача прервалась/i,'Связь прервалась'],
  [/не доставлен|ответ потерян/i,'Не удалось доставить ответ'],
  [/не разрешает|отклонён|отклонил|нет доступа|недоступна в разовом режиме|^denied$/i,'Операция запрещена в текущем режиме'],
  [/папка проекта изменилась|папка изменилась/i,'Изменилась папка проекта'],
  [/не помещается|слишком больш|недостаточно памяти|превышает возможности|длиннее лимита ответа/i,'Данные превышают доступный размер'],
  [/SHA-256 файла не совпадает|файл или папка изменились|файлы изменились|файл изменён/i,'Файл изменился после проверки'],
  [/искомый фрагмент должен встречаться ровно один раз/i,'Фрагмент не найден или неоднозначен'],
  [/контекст патча не совпадает/i,'Контекст патча не совпадает с файлом'],
  [/имя уже занято/i,'Имя файла или папки уже занято'],
  [/не удалось сохранить резервную копию|права на папку резервных копий/i,'Не удалось создать резервную копию'],
  [/откат неполный/i,'Неполный откат изменений'],
  [/путь недоступен.*исходный файл|относительный путь к исходнику|путь и права доступа|изменения не применены.*доступ к файлам/i,'Путь или права доступа не позволяют изменить файл'],
  [/в (запросе|патче) нет изменений|фрагмент совпадает с исходным/i,'В запросе нет изменений'],
  [/изменение не (выполнено|удалось подготовить)|не смогла завершить изменение|проверь состояние файлов и журнал|нет предпросмотра правки|clang-format/i,'Ошибка применения правки'],
  [/конфликт|слияние остановлено|перенос коммита остановлен|rebase остановлен/i,'Конфликт Git'],
  [/нужна чистая рабочая копия|в индексе Git есть|в выбранных путях есть неотслеживаемые файлы/i,'Рабочая копия Git содержит изменения'],
  [/SSH-доступ к origin|SSH-адрес origin/i,'Ошибка доступа к удалённому репозиторию'],
  [/UTF-8|кодировк|недопустимое содержимое исходного файла/i,'Некорректный текст'],
  [/отменён|отменена|остановлен|сессия закрыта/i,'Обмен остановлен другой стороной'],
  [/\bgit\b|репозитори|ветк|веток|коммит|stash|rebase|git_blame|слияни/i,'Ошибка операции Git'],
  [/индекс недоступен/i,'Индекс проекта недоступен'],
  [/индекс/i,'Ошибка индексации или чтения исходника'],
  [/папк|каталог|хранилище недоступно|файл приложения|контрольная точка повреждена|в \.buffer512-trash не найдена/i,'Проблема с папкой проекта или хранилищем'],
  [/устойчивый интервал|границу размера/i,'Нестабильная передача тестовых пакетов'],
  [/настройк|профил/i,'Не удалось прочитать или сохранить настройки'],
  [/некорректн|не соответствует|неверн|неизвестный запрос|проверь параметры|не принимает параметры|диапазон строк|формат unified diff|нужен непустой|запрос уже использован|путь повторяется/i,'Некорректный запрос или ответ'],
  [/не удалось получить состояние|процесс проекта|ipc/i,'Нет ответа от процесса приложения']
];
const codes=new Set(['ETIMEDOUT','ENOENT','EACCES','EPERM','EIO','EBUSY','ENOSPC','EROFS','EPIPE','ECONNRESET','EISDIR','ENOTDIR','EEXIST','EMFILE','ERR_WORKER_NOT_RUNNING']);
function diagnosis(cause:unknown,action=''){
  const msg=(cause instanceof Error?cause.message:typeof cause==='string'?cause:'').slice(0,512);
  const value=cause instanceof Error&&'code' in cause?cause.code:undefined;
  const code=typeof value==='string'&&codes.has(value)?value:undefined;
  // Some Git and SQLite errors carry no identifying text. Use only the
  // validated action for the fallback; never copy words from the message.
  const reason=reasons.find(([pattern])=>pattern.test(msg))?.[1]??
    (code==='ETIMEDOUT'?'Таймаут обмена':code?'Ошибка системы':
      action.includes('Git · ')?'Ошибка операции Git':
      action.includes('Индекс · ')||action==='indexWatch'?'Ошибка индексации или чтения исходника':
      'Ошибка выполнения операции');
  return {code,reason};
}

export const logDirectory=(parent:string)=>privateDirectory(parent,'Logs',true);
const number=(n?:number)=>n!==undefined&&Number.isSafeInteger(n)&&n>=0?n:undefined;
const dayMs=86_400_000;
function prune(dir:string,now:number){
  const before=new Date(now-13*dayMs).toISOString().slice(0,10);
  for(const name of fs.readdirSync(dir)){
    const day=/^exchange-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)?.[1];
    if(day&&day<before)try{
      const path=join(dir,name);
      if(privateFile(path,Infinity))fs.unlinkSync(path);
    }catch{/* Leave unknown or inaccessible files alone. */}
  }
}

// GUI, worker and stdio servers can append concurrently. One bounded write
// per event, no read/modify/write, and no clipboard or project data.
export function createExchangeLog(parent:string,platform:string,version?:string):ErrorSink{
  let cleaned='';
  return ({source,action,id,cause,elapsedMs,current,total})=>{
    try{
      const now=Date.now(),time=new Date(now).toISOString(),day=time.slice(0,10);
      const dir=logDirectory(parent),file=join(dir,'exchange-'+day+'.jsonl');
      const underlying=cause instanceof Error&&cause.cause instanceof Error?diagnosis(cause.cause):undefined;
      const title=operation(action);
      const record={time,platform,version,source,action:title,underlying,
        id:id&&/^[a-f0-9-]{36}$/.test(id)?id:undefined,elapsedMs:number(elapsedMs),
        current:number(current),total:number(total),...diagnosis(cause,title)};
      const data=Buffer.from(JSON.stringify(record)+'\n');
      const {O_WRONLY,O_APPEND,O_CREAT,O_NONBLOCK=0,O_NOFOLLOW=0}=fs.constants;
      const before=privateFile(file,Infinity);
      const fd=fs.openSync(file,O_WRONLY|O_APPEND|O_CREAT|O_NONBLOCK|O_NOFOLLOW,0o600);
      try{
        const st=fs.fstatSync(fd);
        checkFile(st,Infinity);
        if(before&&(before.ino!==st.ino||before.dev!==st.dev))return;
        fs.writeSync(fd,data);
      }finally{fs.closeSync(fd)}
      if(cleaned!==day){cleaned=day;prune(dir,now)}
    }catch{/* A read-only profile or full disk must not interrupt an exchange. */}
  };
}
