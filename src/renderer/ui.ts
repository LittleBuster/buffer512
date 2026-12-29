'use strict';
// Classic browser script. All references to the bridge declarations are type-only.
type GuestAction=import('../shared/ui-types').GuestAction;
type GuestState=import('../shared/ui-types').GuestState;
type IndexStatus=import('../shared/ui-types').IndexStatus;
type LogEntry=import('../shared/ui-types').LogEntry;
type TransferState=import('../shared/ui-types').TransferState;
type ReleaseAction=import('../shared/ui-types').ReleaseAction;
type EditorAction=import('../shared/ui-types').EditorAction;
type UiAction=import('../shared/ui-types').UiAction;
type UiCommand<A extends UiAction=UiAction>=import('../shared/ui-types').UiCommand<A>;
type AccessMode=import('../shared/ui-types').AccessMode;
type Tab='editor'|'test'|'mcp';

// Keep DOM capabilities local to the controls that actually support them.
type Controls={
 button:'mcpTab'|'editorTab'|'testTab'|'updates'|'help'|'clear'|'copy'|'reset'|'mcpProbe'|'indexButton'|'mcpButton'
  |'studioButton'|'mcpChooseFolder'|'mcpStartEdits'|'mcpFullAccess'|'mcpAutoOn'|'mcpForgetFolder'|'mcpCancel'
  |'guestAllow'|'mcpListen'|'mcpListenChange'|'mcpPrepare'|'mcpDecline'|'mcpPreview'|'mcpApprove'|'mcpApplyChange'
  |'mcpShare'|'openErrorLog'|'clearMcpLog'|'cancel'|'test'|'receive'|'send'|'studioClose'|'mcpAddFolder'|'releaseClose'|'releaseLogout'
  |'releaseCheck'|'releaseOpen'|'releaseAuth'|'indexClose'|'mcpDone'|'mcpRefresh'|'mcpCopy'|'mcpForget'|'winCancel'
  |'winSubmit'|'no'|'yes'|'exchangeLog'|'errorRefresh'|'errorClose'|'errorFolder'|'errorReset';
 input:'errorSearch'|'guestRemember'|'guestAuto'|'guestAutoGit'|'guestGit'|'studioGit'|'winToken'|'winRemember'|keyof typeof mcpPermissions;
 textarea:'code';
 select:'guestMode'|'errorSource';
 progress:'guestProgress'|'indexProgress';
 dialog:'errorDialog'|'studioDialog'|'releaseDialog'|'indexDialog'|'mcpHelp'|'winLogin'|'guard';
};
type ControlElements={ [K in keyof Controls as Controls[K]]:HTMLElementTagNameMap[K] };
function $<K extends keyof ControlElements>(id:K):ControlElements[K];
function $(id:string):HTMLElement;
function $(id:string){
 const element=document.getElementById(id);
 if(!element)throw Error('Missing UI element: '+id);
 return element;
}
type Selectors={
 '.peer':HTMLSpanElement;
 '.msg':HTMLElement;
 '.count':HTMLElement;
 '#exchange progress':HTMLProgressElement;
 '#releaseDialog .actions button':HTMLButtonElement;
 '#studioList button':HTMLButtonElement;
 '#mcpHelp details':HTMLDetailsElement;
};
function all<K extends keyof Selectors>(selector:K,visit:(element:Selectors[K])=>void){
 document.querySelectorAll<Selectors[K]>(selector).forEach(visit);
}
const platform=window.clip512.platform,guest=platform==='linux',windows=platform==='win32';
const edit=$('code');
all('.peer',span=>span.textContent=guest?'Mac / Windows':windows?'Windows':'Mac');
if(guest){
 $('testInstructions').textContent='Открой «Тест буфера» на обоих компьютерах. На Mac или Windows нажми «Ждать тест», затем здесь — «Начать тест».';
 $('rateTitle').textContent='Скорость отправки';
}
let raw='',state:Partial<TransferState>={},busy=false,waiting=false,online=false,seen=0,stamp=0,copyTimer:number|undefined,testing=false,profileKey='';
function label(v:string){$('copyLabel').textContent=v}
const num=(n:number)=>n.toLocaleString('ru-RU',{maximumFractionDigits:1}),ms=(n:number)=>num(n)+' мс',bytes=(n:number)=>num(n)+' Б';
function metrics(s:TransferState){
 const p=s.profile,key=JSON.stringify([p,s.persisted]);
 if(key===profileKey)return;
 profileKey=key;
 const when=p?new Date(p.measuredAt).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'}):'';
 $('date').textContent=p?'Последний успешный тест · '+when:'';
 for(const side of ['up','down'] as const){
  const spec=p?.[side],cell=$(side+'Bytes');
  cell.textContent=spec?(spec.atLeast?'≥ ':'')+bytes(spec.bytes):'—';
  cell.className=spec?.atLeast?'lower':'';
  $(side+'Packet').textContent=spec?bytes(spec.packet):'—'
 }
 $('bounds').textContent=!p?'Проверим, сколько байтов доходит целиком за одно копирование, вплоть до 65 536 Б.':
 p.up.atLeast||p.down.atLeast?'Знак ≥ означает, что весь пробный текст дошёл. Фактический предел может быть выше.':
 'Максимум — самый большой текст, дошедший целиком в этом тесте.';
 $('rate').textContent=p?(p.rate>=1024?num(p.rate/1024)+' КиБ/с':num(p.rate)+' Б/с'):'—';
 $('rtt').textContent=p?num(p.rtt)+' / '+ms(p.p95):'—';
 $('interval').textContent=p?ms(p.interval):'—';
 $('retry').textContent=p?ms(p.retry):'—';
 $('samples').textContent=(p?'Замеров — '+num(p.samples)+'. ':'')+'RTT — время до подтверждения пакета. Минимальный интервал между началами отправок уже включает ожидание ответа.';
 $('saved').textContent=!p?'После теста приложение автоматически сохранит и применит настройки.':
 s.persisted===false?'Настройки действуют до закрытия приложения. Сохранить их не удалось.':'Настройки сохранены и применены.';
 $('saved').className=p&&s.persisted===false?'bad':'';
 $('reset').hidden=!p
}
function hint(){
 let s=state;
 $('hint').textContent=busy?'До завершения обмена ничего не копируй.':
  testing?(s.profile?'Скорость измерена на пробных пакетах с учётом времени подтверждения.':'Лимит пакета включает заголовок и проверочную сумму.'):
  s.phase==='done'&&s.message?.startsWith('Принято')?'Нажми «Копировать», чтобы забрать весь код.':'Вставь код сюда и нажми «Принимать» на другом компьютере.'
}
async function switchTo(tab:Tab){
 if(guestUI&&tab!=='mcp'&&!$('mcpPanel').hidden&&guestUI.active()){
  if(!await guestUI.cancel())return
 }
 testing=tab==='test';
 const mcp=tab==='mcp';
 if(mcp)topLogId=undefined;
 $('exchange').hidden=$('exchangeActions').hidden=$('help').hidden=mcp;
 for(const name of ['editor','test','mcp'] as const){
  $(name+'Panel').hidden=tab!==name;
  $(name+'Tab').setAttribute('aria-pressed',String(tab===name))
 }
 $('notice').textContent='';
 help(false);
 watchMcpLog();
 hint();controls()
}
function controls(){
 let lock=busy||waiting,off=lock||!online||state.backend==='missing';
 edit.readOnly=lock;
 $('copy').disabled=$('send').disabled=off||!raw;
 $('clear').disabled=lock||!raw;
 $('receive').disabled=off;
 $('cancel').hidden=!busy;
 $('cancel').disabled=waiting;
 $('send').hidden=$('receive').hidden=busy||testing;
 $('editorTab').disabled=$('testTab').disabled=$('mcpTab').disabled=lock;
 $('test').hidden=busy||!testing;
 $('test').disabled=off;
 $('reset').disabled=lock||!online;
 $('updates').disabled=lock||!online||!!guestUI?.active();
 $('indexButton').disabled=$('mcpButton').disabled=lock||!online;
}
function content(text:string){
 raw=text;
 let n=new TextEncoder().encode(text).length,l=text?text.split(/\r\n|\n|\r/).length:0;
 $('meta').textContent=n.toLocaleString('ru')+' Б  ·  '+l.toLocaleString('ru')+' стр.';
 label('Копировать');controls()
}
function render(s:TransferState){
 if(s.backend==='missing'&&state.backend!=='missing')help(true);
 state=s;online=true;
 busy=['sending','receiving','testing'].includes(s.phase);
 if(busy&&(!$('mcpPanel').hidden||testing!==(s.phase==='testing')))switchTo(s.phase==='testing'?'test':'editor');
 document.body.dataset.p=s.phase;
 document.body.toggleAttribute('data-busy',busy);
 $('host').textContent=windows?'Windows':guest?'Ubuntu':'macOS';
 $('test').textContent=guest?'Начать тест':'Ждать тест';
 metrics(s);hint();
 all('.msg',e=>e.textContent=s.message||'Готов к обмену');
 all('.count',e=>e.textContent=s.total?s.current+' / '+s.total:'');
 all('#exchange progress',e=>{e.hidden=!busy;if(s.total||s.progress>0)e.value=s.progress;else e.removeAttribute('value')});
 if($('updates').hidden){
  $('updates').hidden=false;
  releaseRequest({action:'updateState'})
 }
 controls()
}
let serial=0;
function request<A extends UiAction>(command:UiCommand & {action:A}){
 return window.clip512.request<A>({...command,seq:++serial})
}
let releaseInfo:Partial<import('../shared/ui-types').ReleaseInfo>={},releaseBusy=false,releaseTimer:number|undefined,remembered=false;
function releaseControls(){
 const u=releaseInfo,lock=releaseBusy||u.status==='checking';
 $('releaseAuth').hidden=!!u.authorized&&u.status!=='unauthorized';
 $('releaseLogout').hidden=!u.authorized&&!remembered;
 $('releaseCheck').hidden=!u.authorized;
 $('releaseCheck').classList.toggle('primary',u.status!=='available'&&u.status!=='unauthorized');
 $('releaseOpen').hidden=u.status!=='available';
 all('#releaseDialog .actions button',button=>button.disabled=lock);
 $('releaseInstructions').hidden=$('releaseAuth').hidden
}
function showRelease(reply:import('../shared/ui-types').ReleaseReply){
 if(typeof reply.nativeNotice==='string')$('releaseNotice').textContent=reply.nativeNotice;
 if(typeof reply.remembered==='boolean'){remembered=reply.remembered;releaseControls()}
 const u=reply.update;
 if(!u)return;
 releaseInfo=u;
 const fresh=u.status==='available';
 $('updates').classList.toggle('fresh',fresh);
 $('buildVersion').textContent=fresh?'↑ '+u.latest:'v'+u.current;
 $('updates').title=fresh?'Доступна версия '+u.latest:'Обновления';
 $('updates').setAttribute('aria-label',$('updates').title);
 $('releaseVersions').textContent='Buffer512 · '+u.current+(u.latest?'   /   GitHub · '+u.latest:'');
 $('releaseStatus').textContent=u.message;
 releaseControls();
 clearTimeout(releaseTimer);
 if(u.status==='checking')releaseTimer=setTimeout(()=>releaseRequest({action:'updateState'}),650)
}
function releaseFailure(message:string){
 clearTimeout(releaseTimer);
 // A failed status poll must not leave the dialog locked in "checking".
 if(releaseInfo.status==='checking')releaseInfo={...releaseInfo,status:'error',message:''};
 $('releaseStatus').textContent=releaseInfo.message??'';
 $('releaseNotice').textContent=message
}
async function releaseRequest(command:UiCommand<ReleaseAction>){
 const {action}=command;
 if(releaseBusy)return;
 releaseBusy=true;
 $('releaseNotice').textContent='';
 if(action==='updates')$('releaseStatus').textContent='Проверяю GitHub Releases…';
 releaseControls();
 try{
  const reply=await request(command);
  if(reply.error!==undefined)releaseFailure(reply.error);
  else if(reply.update)showRelease(reply)
 }catch{
  releaseFailure(action==='signout'?'Не удалось выйти из GitHub. Повтори попытку.':
   'Не удалось проверить версию. Попробуй ещё раз.')
 }finally{releaseBusy=false;releaseControls()}
}
$('updates').onclick=()=>{$('releaseDialog').showModal();releaseRequest({action:'updateState'})};
const errorJournal=createErrorJournal();
$('openErrorLog').onclick=$('exchangeLog').onclick=()=>errorJournal.open();
const logTime=new Intl.DateTimeFormat('ru-RU',{hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const logLabels={running:'Работает',done:'Готово',error:'Ошибка',cancelled:'Отменено'};
let logTimer:number|undefined,logVersion=0,logCache='',topLogId:string|undefined;
function logDuration(t:number){
 if(t<1000)return t+' мс';
 if(t<60000)return num(Math.floor(t/100)/10)+' с';
 return Math.floor(t/60000)+' мин '+Math.floor(t/1000)%60+' с'
}
// The bridge returns insertion order. Reverse first so ties within one
// millisecond also put the most recently inserted action at the top.
function newestFirst(entries:LogEntry[]){
 return entries.slice().reverse().sort((a,b)=>b.start-a.start)
}
function renderMcpLog(entries:LogEntry[]){
 entries=newestFirst(entries);
 const now=Date.now(),rows=document.createDocumentFragment();
 let running=0;

 for(const entry of entries){
  const {start,end,action,status}=entry;
  const line=document.createElement('tr');
  const cell=(text:string)=>{const el=document.createElement('td');el.textContent=text;line.append(el);return el};
  cell(logTime.format(start)).title=new Date(start).toLocaleString('ru-RU');
  cell(action);
  const stale=entry.noResponse===true;
  const active=status==='running'&&!stale;
  const stateCell=cell(stale?'Нет ответа':logLabels[status]);
  stateCell.dataset.status=stale?'error':status;
  if(stale||status==='error'){
   const button=document.createElement('button');
   button.className='errorLink';
   button.textContent=stateCell.textContent;
   button.title='Открыть подробности · '+entry.id;
   button.setAttribute('aria-label','Показать подробности · '+action);
   button.setAttribute('aria-haspopup','dialog');
   button.onclick=()=>errorJournal.open(entry.id);
   stateCell.replaceChildren(button);
  }
  if(active)running++;
  const until=active?now:end;
  cell(until!==null&&Number.isFinite(until)&&until>=start?logDuration(until-start):'—');
  rows.append(line)
 }
 const first=entries[0]?.id;
 const list=$('mcpList'),offset=list.scrollTop;
 $('mcpRows').replaceChildren(rows);
 list.scrollTop=first===topLogId?offset:0;
 topLogId=first;
 $('mcpTable').hidden=!entries.length;
 $('mcpEmpty').hidden=!!entries.length;
 $('mcpEmptyTitle').textContent='Пока нет действий';
 $('mcpEmptyMessage').textContent='Открой проект или проверь связь в Codex. Здесь появятся запросы и их результаты.';
 $('mcpLogInfo').textContent=running?'В работе · '+running:'Журнал обновляется автоматически';
 $('mcpLogInfo').classList.remove('error');
 $('clearMcpLog').disabled=!entries.length;
 return running
}
function watchMcpLog(clear=false){
 if(guest)return guestUI?.watch(clear);
 clearTimeout(logTimer);
 const version=++logVersion;
 if($('mcpPanel').hidden||document.hidden)return;
 logCache='';
 if(clear)$('clearMcpLog').disabled=true;
 async function refresh(){
  try{
   const reply=await request({action:clear?'clearMcpLog':'mcpLog'});
   if(version!==logVersion)return;
   if(reply.error!==undefined||!Array.isArray(reply.entries))throw Error();
   const {entries}=reply;
   const signature=JSON.stringify(entries);
   if(signature!==logCache)logCache=renderMcpLog(entries)?'':signature
  }catch{
   if(version!==logVersion)return;
   logCache='';
   $('mcpLogInfo').textContent=clear?'Не удалось очистить журнал.':'Журнал временно недоступен.';
   $('mcpLogInfo').classList.add('error');
   $('clearMcpLog').disabled=false;
   $('mcpEmptyTitle').textContent='Не удалось открыть журнал';
   $('mcpEmptyMessage').textContent='Повторим попытку автоматически.'
  }
  clear=false;
  logTimer=setTimeout(refresh,1000)
 }
 return void refresh();
}
document.addEventListener('visibilitychange',()=>watchMcpLog());
$('clearMcpLog').onclick=()=>guard('Очистить журнал MCP на этом компьютере?','Очистить',()=>watchMcpLog(true));
const indexLabels={counting:'Считаю файлы…',indexing:'Обрабатываю файлы…',finalizing:'Сохраняю индекс…',ready:'Индекс готов',error:'Ошибка индексации'};
function indexDuration(seconds:number){
 if(!Number.isFinite(seconds))return '—';
 if(seconds<60)return seconds+' с';
 if(seconds<3600)return Math.floor(seconds/60)+' мин '+seconds%60+' с';
 return Math.floor(seconds/3600)+' ч '+Math.floor(seconds/60)%60+' мин'
}
function renderIndex(s:IndexStatus|null|undefined,placeholder='Ожидаю данные с Ubuntu'){
 const phase=s?.phase,ready=phase==='ready',bar=$('indexProgress');
 $('indexPanel').dataset.phase=phase||'waiting';
 $('indexPhase').textContent=phase?indexLabels[phase]:placeholder;
 $('indexDetails').hidden=!s;
 $('indexNote').hidden=ready||phase==='error';
 $('indexPercent').textContent=$('indexUpdated').textContent='';
 const message=s===null?'Подключись к сессии с индексом на Ubuntu. Если данные не появились, вызови project_summary в Codex.':
  phase==='error'?'Проверь папку проекта и перезапусти сессию на Ubuntu.':'';
 $('indexMessage').textContent=message;
 $('indexMessage').hidden=!message;
 if(!s)return;
 const {processed,total,rate,eta,updatedAt}=s;
 const count=(n:number|null)=>n!==null&&Number.isFinite(n)?num(n):'—';
 const measured=phase==='indexing'&&total!==null&&total>0&&processed<total;
 bar.hidden=phase==='error';
 if(measured||ready){
  bar.value=measured?processed/total:1;
  $('indexPercent').textContent=(measured?Math.floor(100*processed/total):100)+' %'
 }else bar.removeAttribute('value');
 $('indexCount').textContent=phase==='counting'?'Найдено файлов · '+count(processed):
  'Обработано '+count(processed)+(Number.isFinite(total)?' из '+count(total):'');
 $('indexSkipped').textContent='Пропущено '+count(s.skipped);
 $('indexEta').textContent=phase==='finalizing'?'Завершение':phase==='error'?'—':
  eta===null?'Оцениваю…':!ready&&eta===0?'< 1 с':indexDuration(eta);
 $('indexElapsed').textContent=indexDuration(s.elapsed);
 $('indexRate').textContent=rate!==null&&rate>0?(rate<0.1?'< 0,1':num(rate))+' файл/с':'—';
 $('indexFiles').textContent=count(s.files);
 $('indexFunctions').textContent=count(s.functions);
 $('indexStructs').textContent=count(s.structs);
 $('indexMacros').textContent=count(s.macros);
 $('indexPrior').hidden=ready||!Number.isFinite(s.files);
 if(updatedAt!==undefined&&Number.isFinite(updatedAt)){
  const date=new Date(updatedAt);
  const stale=!ready&&phase!=='error'&&Date.now()-updatedAt>12000;
  const when=Date.now()-updatedAt>60000?date.toLocaleString('ru-RU'):logTime.format(date);
  $('indexUpdated').classList.toggle('stale',stale);
  $('indexUpdated').textContent=stale?'Последние данные · '+when+'. Если обновление задерживается, вызови project_summary в Codex.':'Обновлено · '+when
 }
}
let indexTimer:number|undefined,indexVersion=0;
const indexDialog=$('indexDialog');
function watchIndex(){
 if(guest)return guestUI?.showIndex();
 clearTimeout(indexTimer);
 const version=++indexVersion;
 if(!indexDialog.open||document.hidden){
  request({action:'indexWatch',watch:false}).catch(()=>{});
  return
 }
 renderIndex(undefined,'Проверяю состояние индекса…');
 async function refresh(){
  try{
   const reply=await request({action:'indexWatch',watch:true});
   if(version!==indexVersion)return;
   if(reply.error!==undefined)throw Error();
   const {indexStatus}=reply;
   if(indexStatus!==null&&!indexLabels[indexStatus?.phase])throw Error();
   renderIndex(indexStatus)
  }catch{
   if(version!==indexVersion)return;
   renderIndex(undefined,'Нет данных. Повторяю запрос…')
  }
  indexTimer=setTimeout(refresh,2000)
 }
 refresh()
}
$('indexButton').onclick=()=>{indexDialog.showModal();watchIndex()};
$('indexClose').onclick=()=>indexDialog.close();
indexDialog.onclose=watchIndex;
document.addEventListener('visibilitychange',()=>{if(indexDialog.open)watchIndex()});
all('#mcpHelp details',part=>part.ontoggle=()=>{
 if(part.open)all('#mcpHelp details',other=>{if(part!==other)other.open=false})
});
function showMcpStorage({saved,forgotten,error}:{saved?:boolean;forgotten?:boolean;error?:string|boolean}){
 $('mcpForget').hidden=saved!==true;
 $('mcpSaved').classList.toggle('error',!!error);
 $('mcpSaved').textContent=error?'Не удалось удалить снимок. Обнови статус.':
  saved?'Снимок сохранён.':forgotten?'Сохранённый снимок удалён.':
  saved===false?'Нет сохранённого снимка.':'Не удалось проверить наличие снимка.'
}
function showMcpViewer(viewer?:string){
 $('mcpViewer').classList.toggle('active',viewer==='detected');
 $('mcpViewer').textContent=viewer==='detected'?'Клиент SPICE запущен':
  viewer==='not_seen'?'Открытый клиент SPICE не найден':'Статус клиента SPICE неизвестен'
}
function lockMcp(lock:boolean){
 $('mcpRefresh').disabled=$('mcpForget').disabled=lock
}
const mcpPermissions={
 mcpAutoSession:['start_edit_session','end_edit_session','project_status','check_connection','open_project','close_project','transfer_stats','operation_status'],
 mcpSnapshotOnly:['read_file','list_files','grep','find_symbol'],
 mcpAutoIndex:['project_summary','project_tree','file_outline','get_function','get_struct',
  'get_callers','get_callees','get_dependencies','get_references','get_changes','read_source','read_ranges','search_regex','file_info','search_code','find_definition',
  'get_macros','expand_macro','get_ifdefs','get_config','get_type','get_struct_usage','get_call_graph','get_include_tree',
  'get_diagnostics','get_reverse_includes','get_affected_files','diagnostics_diff','analysis_profile','find_implementations','get_struct_layout','find_unused','project_context','memory_search','memory_get'],
 mcpAutoEdit:['create_file','edit_file','rename_file','delete_file','create_directory','remove_directory','copy_file','append_file','edit_lines',
  'apply_patch','multi_edit','rename_symbol','replace_all','semantic_rename','format_code','restore_file','checkpoint','rollback','memory_save','memory_delete'],
 mcpAutoGit:['git_status','git_diff','git_diff_page','git_file_at_revision','git_conflict_details','git_search_history','git_log','git_branches','git_branch_info','git_branch_compare','git_reflog','git_review',
  'git_blame','git_show','git_diff_branches','git_stash_list','git_tags'],
 mcpAutoGitWrite:['git_fetch','git_pull','git_push','git_stage','git_stage_hunks','git_unstage','git_commit','git_switch',
  'git_branch_create','git_branch_rename','git_branch_upstream','git_branch_delete','git_merge','git_merge_continue','git_merge_abort',
  'git_amend','git_rebase','git_rebase_continue','git_rebase_abort','git_cherry_pick','git_cherry_pick_continue',
  'git_cherry_pick_abort','git_stash','git_restore','git_tag_create']
};
function showMcpConfig(path:string){
 const groups=Object.keys(mcpPermissions) as (keyof typeof mcpPermissions)[];
 const selected=groups.filter(id=>$(id).checked);
 const allSelected=selected.length===groups.length;
 const flags=['--mcp'];
 if($('mcpSnapshotOnly').checked)flags.push('--snapshot-only');
 if($('mcpAutoEdit').checked)flags.push('--session-edits');
 let text='[mcp_servers.buffer512]\ncommand = '+JSON.stringify(path)+'\nargs = '+JSON.stringify(flags)+
  '\ntool_timeout_sec = 240\ndefault_tools_approval_mode = "'+(allSelected?'approve':'prompt')+'"\n';
 const approved=selected.flatMap(id=>mcpPermissions[id]);
 if($('mcpAutoIndex').checked&&$('mcpAutoGit').checked)approved.push('batch_query');
 if(!allSelected)for(const tool of approved){
  text+='\n[mcp_servers.buffer512.tools.'+tool+']\napproval_mode = "approve"\n'
 }
 $('mcpConfig').textContent=text;
 $('mcpConfig').scrollTop=0;
 $('mcpCopy').textContent='Копировать настройки'
}
async function loadMcp(open:boolean){
 lockMcp(true);
 try{
  const reply=await request({action:'mcpPath'});
  if(reply.error!==undefined)throw Error();
  const {path,viewer,saved}=reply;
  showMcpViewer(viewer);
  showMcpStorage({saved});
  if(!open)return;
  if(!path)throw Error();
  for(const id of Object.keys(mcpPermissions)){
   $(id).onchange=()=>showMcpConfig(path)
  }
  showMcpConfig(path);
  $('mcpHelp').showModal()
 }catch{
  if(open)$('notice').textContent='Не удалось определить путь к приложению.';
  else{showMcpViewer();showMcpStorage({})}
 }finally{lockMcp(false)}
}
$('mcpButton').onclick=()=>loadMcp(true);
$('mcpRefresh').onclick=()=>loadMcp(false);
$('mcpForget').onclick=async()=>{
 lockMcp(true);
 try{showMcpStorage(await request({action:'forgetProject'}))}
 catch{showMcpStorage({error:true})}
 finally{lockMcp(false)}
};
$('mcpDone').onclick=()=>$('mcpHelp').close();
$('mcpCopy').onclick=async()=>{
 try{
  const r=await request({action:'copy',text:$('mcpConfig').textContent});
  if(r.error)throw Error();
  $('mcpCopy').textContent='Скопировано'
 }catch{$('mcpCopy').textContent='Выдели текст вручную'}
};
$('releaseClose').onclick=()=>$('releaseDialog').close();
$('releaseAuth').onclick=()=>{
 $('winRemember').checked=false;
 $('winLogin').showModal();$('winToken').focus()
};
$('winLogin').onclose=()=>{$('winToken').value=''};
$('winCancel').onclick=()=>$('winLogin').close();
$('winSubmit').onclick=()=>{
 const text=$('winToken').value.trim();
 $('winToken').value='';$('winLogin').close();
 releaseRequest({action:'authorize',text,remember:$('winRemember').checked})
};
$('releaseLogout').onclick=()=>releaseRequest({action:'signout'});
$('releaseCheck').onclick=()=>releaseRequest({action:'updates'});
$('releaseOpen').onclick=()=>releaseRequest({action:'openRelease'});
async function run(command:UiCommand<EditorAction>){
 const {action}=command;
 if(waiting)return;
 let active=action!=='state',id=++stamp;
 if(active){waiting=true;$('notice').textContent='';controls()}
 try{
  let s=await request(command);
  if(id!==stamp)return;
  if(s.error!==undefined){$('notice').textContent=s.error;return}
  render(s);
  if(action==='copy'){
   label('Скопировано');clearTimeout(copyTimer);copyTimer=setTimeout(()=>label('Копировать'),2200)
  }
  if(s.resultId>seen){
   waiting=true;controls();
   const out=await request({action:'result'});
   if(id!==stamp)return;
   if(out.error!==undefined||typeof out.text!=='string')throw Error('result');
   seen=out.resultId;
   edit.value=out.text;content(out.text)
  }
 }catch{
  if(id===stamp){online=false;all('.msg',e=>e.textContent='Нет связи с приложением. Перезапусти его.')}
 }finally{if(id===stamp)waiting=false;controls()}
}
function guard(question:string,yes:string,act:()=>void){
 $('question').textContent=question;$('yes').textContent=yes;
 $('yes').onclick=()=>{$('guard').close();act()};
 $('guard').showModal()
}
$('no').onclick=()=>$('guard').close();
edit.oninput=()=>content(edit.value);
edit.addEventListener('drop',e=>e.preventDefault());
edit.addEventListener('paste',e=>{
 if(edit.readOnly){e.preventDefault();return}
 const t=e.clipboardData?.getData('text/plain');
 if(typeof t!=='string')return;
 if(!t||e.clipboardData?.files.length){e.preventDefault();return}
 if(edit.selectionStart===0 && edit.selectionEnd===edit.value.length){
  e.preventDefault();edit.value=t;content(t)
 }
});
$('copy').onclick=()=>run({action:'copy',text:raw});
$('send').onclick=()=>run({action:'send',text:raw});
$('receive').onclick=()=>raw?guard('Заменить код после успешного приёма?','Принимать',()=>run({action:'receive'})):run({action:'receive'});
$('clear').onclick=()=>guard('Очистить поле с кодом?','Очистить',()=>{edit.value='';content('');run({action:'clear'});edit.focus()});
$('cancel').onclick=()=>run({action:'cancel'});
for(const name of ['editor','test','mcp'] as const)$(name+'Tab').onclick=()=>switchTo(name);
$('test').onclick=()=>run({action:'test'});
$('reset').onclick=()=>guard('Сбросить настройки теста только на этом компьютере?','Сбросить',()=>run({action:'reset'}));
function help(show:boolean){
 $('guide').hidden=!show;
 $('help').setAttribute('aria-expanded',String(show))
}
$('help').onclick=()=>help($('guide').hidden);
// The guest never supplies a path to the bridge. Only the main process can
// choose the directory or grant access. State polling is read-only.
function createGuestPanel(){
 const panel=$('guestPanel'),heading=$('mcpHeading'),mode=$('guestMode');
 const remember=$('guestRemember'),auto=$('guestAuto'),git=$('guestGit'),notice=$('guestNotice');
 const autoGit=$('guestAutoGit');
 const studioDialog=$('studioDialog'),studioList=$('studioList'),studioGit=$('studioGit');
 let studioSignature='';
 $('studioButton').onclick=()=>{
  studioGit.checked=false;
  $('studioNotice').textContent='';
  studioDialog.showModal()
 };
 $('studioClose').onclick=()=>studioDialog.close();
 $('mcpAddFolder').onclick=async()=>{
  await dispatch({action:'mcpAddFolder',git:studioGit.checked});
  studioGit.checked=false
 };
 function renderStudio(studio?:import('../shared/ui-types').StudioView){
  $('studioButton').hidden=!studio;
  if(!studio&&studioDialog.open)studioDialog.close();
  const signature=JSON.stringify(studio);
  if(signature===studioSignature)return;
  studioSignature=signature;
  studioList.replaceChildren();
  if(!studio)return;
  $('studioCount').textContent=String(studio.folders.length);
  for(const entry of studio.folders){
   const row=document.createElement('li'),path=document.createElement('code'),badge=document.createElement('span');
   path.dir='ltr';
   path.textContent=entry.path;
   badge.textContent=entry.git?'+ Git':'Без Git';
   row.append(path,badge);
   if(entry.id===studio.active){
    row.setAttribute('aria-current','true');
    const active=document.createElement('strong');
    active.textContent='Текущая';
    row.append(active)
   }else{
    const remove=document.createElement('button');
    remove.textContent='Отозвать';
    remove.setAttribute('aria-label','Отозвать доступ к '+entry.path);
    remove.onclick=()=>dispatch({action:'mcpRemoveFolder',folderId:entry.id});
    row.append(remove)
   }
   studioList.append(row)
  }
 }
 const permissions={
  index:{label:'Только индекс',action:'mcpEnableIndex',
   text:'Ubuntu создаст индекс C/C++. Codex сможет читать фрагменты кода и сведения о проекте через буфер. Изменять файлы нельзя.'},
  edits:{label:'Только правки',action:'mcpEnableEdits',
   text:'Codex сможет создавать, менять, перемещать и удалять файлы. Предыдущие версии сохранятся в .buffer512-trash.'},
  both:{label:'Индекс и правки',action:'mcpEnableBoth',
   text:'Ubuntu создаст индекс C/C++. Codex сможет читать фрагменты кода, создавать, менять, перемещать и удалять файлы. Предыдущие версии сохранятся в .buffer512-trash.'}
 } as const satisfies Record<AccessMode,{label:string;action:GuestAction;text:string}>;
 function selectedPermission(){
  const value=mode.value;
  if(value!=='index'&&value!=='edits'&&value!=='both')throw Error('Unknown access mode');
  return permissions[value]
 }
 function describePermissions(){
  const extra=!git.checked?'':mode.value==='index'?' Git разрешает просмотр статуса, веток, истории и diff.':
   ' Git также разрешает коммиты, слияние, push и удаление веток на Ubuntu и origin.';
  notice.textContent=selectedPermission().text+extra+' Доступ действует без ограничения времени и повторных подтверждений до завершения сессии.'
 }
 mode.onchange=git.onchange=describePermissions;
 autoGit.onchange=()=>{notice.textContent=describe(current)};
 const headings:Partial<Record<GuestState['phase']|'reconnecting'|'searching',string>>={
  searching:'Поиск сессии MCP',
  pairing:'Подключение к Codex',confirmEdits:'Сверь код и выбери права доступа',
  editing:'Сессия MCP активна',reconnecting:'Восстановление связи MCP',
  probing:'Проверка связи',request:'Проверь запрос',preview:'Проверь ответ',
  review:'Проверь снимок проекта',reviewChange:'Проверь правку на Ubuntu'
 };
 type PanelState=GuestState | (Omit<GuestState,'phase'> & {phase:'starting'});
 function describe(s:PanelState){
  if(ready()&&folder&&!autoGit.checked)
   return '«Полный доступ + Git» запомнит эту папку и включит автоприём. Любой клиент с общим буфером сможет читать и менять код, удалять файлы и ветки, выполнять push без подтверждений. Для работы без Git включи только «Автоприём MCP».';
  if(s.auto||ready()&&folder){
   const rights=autoGit.checked?'Git разрешает push и удаление веток, включая origin.':'Git отключён.';
   return 'Автоприём запоминает папку и ищет сессию при запуске и после обрыва. Любой клиент с общим буфером получит индекс и сможет читать, менять и удалять файлы без сверки кода. '+rights+' Включай только на доверенной ВМ.'
  }
  if(ready())return '«Сессия MCP» открывает доступ к индексу C/C++ или правкам. Для передачи проверенной копии выбери «Сессия проекта». Во время обмена ничего не копируй.';
  switch(s.phase){
   case 'pairing':return 'Доступ откроется после сверки кода и твоего разрешения. Пока идёт обмен, ничего не копируй.';
   case 'editing':{
    const rights=s.git?(s.mode==='index'?' · Git только для чтения':' · Git с push и удалением веток'):' · без Git';
    return permissions[s.mode].label+rights+'. Сессия без ограничения времени. Смена вкладки или закрытие программы завершит доступ.'
   }
   case 'probing':return 'Проверка использует буфер обмена без передачи кода и имён файлов.';
   case 'reviewChange':return '«Применить» запишет правку на диск Ubuntu. В Codex уйдёт только статус операции.';
   case 'review':return (s.saved?
    'Снимок заменит предыдущую копию на втором компьютере и сохранится там в зашифрованном виде до команды close_project. Ubuntu запомнит путь.':
    'Снимок останется в памяти до закрытия проекта или процесса MCP.')+
    ' Копия не обновляется автоматически. Проверь код и пути на наличие секретов.';
   case 'request':case 'preview':return 'Перед отправкой ответа проверь, что в нём нет секретов.';
   default:return 'Пока идёт обмен, ничего не копируй на обоих компьютерах.'
  }
 }
 $('mcpPanel').classList.add('guest');
 $('mcpButton').hidden=$('indexButton').hidden=true;
 $('indexButton').title='Открыть ход индексации проекта';
 $('indexNote').textContent='Окно можно закрыть. Индексация продолжится, пока открыта сессия MCP.';
 panel.hidden=false;
 heading.textContent='Исходники проекта';
 // Until the first poll returns, the worker may already be accepting connections.
 let current:PanelState={phase:'starting',message:'',request:'',preview:'',progress:0,log:[]},folder='',savedFolder='',pending=false,retry=false,autoEnabled=false;
 const ready=()=>['idle','done','error'].includes(current.phase);
 const active=()=>pending||retry||!ready();
 function showIndex(){
  if(indexDialog.open)renderIndex(current.indexStatus??undefined,'Подготовка индекса…')
 }
 function indexButton(s:GuestState){
  const show=s.phase==='editing'&&s.mode!=='edits';
  $('indexButton').hidden=!show;
  if(!show){
   if(indexDialog.open)indexDialog.close();
   return
  }
  const progress=s.indexStatus;
  let label='Индекс · запуск';
  if(progress){
   const {phase,total,processed}=progress;
   label=({ready:'Индекс готов',error:'Ошибка индексации',counting:'Индекс · подсчёт',finalizing:'Индекс · сохранение',indexing:''})[phase]||
    (total&&processed<total?'Индекс · '+Math.floor(100*processed/total)+' %':'Индекс · обработка')
  }
  $('indexLabel').textContent=label;
  showIndex()
 }
 const commands=['mcpFullAccess','mcpChooseFolder','mcpForgetFolder','mcpAutoOn','mcpProbe','mcpStartEdits','mcpListen','mcpListenChange',
  'mcpPrepare','mcpPreview','mcpApprove','mcpDecline','mcpApplyChange','mcpShare','mcpCancel','guestAllow'] as const;
 function enable(){
  const s=current,lock=pending||retry;
  const needsFolder=['mcpFullAccess','mcpStartEdits','mcpAutoOn','mcpListen','mcpListenChange','mcpPrepare','mcpShare','guestAllow','mcpApplyChange'];
  for(const id of commands)$(id).disabled=(id==='mcpCancel'?pending:lock)||$(id).hidden||
   (!folder&&needsFolder.includes(id));
  $('guestAllow').disabled||=!s.request||!s.message;
  $('mcpApplyChange').disabled||=!s.request||!s.preview;
  $('mcpShare').disabled||=!s.preview;
  $('mcpApprove').disabled||=!s.preview;
  $('clearMcpLog').disabled=active()||!s.log?.length;
  mode.disabled=git.disabled=lock;
  remember.disabled=lock||!folder;
  auto.disabled=lock||!folder||(!ready()&&!s.auto);
  autoGit.disabled=lock||!folder||autoEnabled||!ready();
  $('studioButton').disabled=studioGit.disabled=$('mcpAddFolder').disabled=lock||!autoEnabled;
  all('#studioList button',button=>button.disabled=lock);
  controls()
 }
 // Keep focus, scroll and selection stable while the user is reviewing source.
 function showText(id:string,text:string){
  const box=$(id);
  box.hidden=!text;
  if(box.textContent!==(text||'')){
   box.textContent=text||'';
   box.scrollTop=0
  }
 }
 function renderGuest(reply:import('../shared/ui-types').GuestReply){
  const previous=current;
  const s=current=reply.mcp;
  if(folder!==reply.folder){
   folder=reply.folder;
   autoGit.checked=false;
   remember.checked=!!folder;
   $('guestFolder').title=folder||''
  }
  savedFolder=reply.savedFolder;
  if(autoEnabled||reply.autoEnabled)autoGit.checked=reply.autoEnabled===true&&reply.autoGit===true;
  auto.checked=autoEnabled=reply.autoEnabled===true;
  renderStudio(reply.studio);
  $('guestFolder').textContent=folder||'Папка не выбрана';
  const p=s.phase,confirm=p==='confirmEdits',editing=p==='editing',review=p==='review';
  const preview=p==='preview',change=p==='reviewChange',asking=p==='request';
  const reviewing=preview||change||review||asking||confirm;
  const changed=previous.phase!==p||previous.request!==s.request;
  const stage=s.reconnecting?'reconnecting':s.auto&&p==='pairing'?'searching':p;
  heading.textContent=headings[stage]||'Исходники проекта';
  heading.dataset.phase=stage;
  if(confirm){
   if(changed){mode.value='both';git.checked=true}
   describePermissions()
  }else if((reply.studio?.folders.length??0)>1&&(ready()||s.auto)&&(!ready()||reply.autoGit)){
   const rights=reply.autoGit?'с Git':'без Git';
   notice.textContent='Клиент с доступом к буферу может читать и менять файлы во всех разрешённых папках. Текущая папка '+rights+'. Отключение автоприёма очистит список. Для паузы останови поиск или заверши сессию.'
  }else notice.textContent=describe(s);
  panel.classList.toggle('reviewing',reviewing);
  $('guestFolderRow').hidden=p==='probing';
  $('mcpChooseFolder').hidden=$('mcpStartEdits').hidden=$('mcpProbe').hidden=
   $('guestRememberLabel').hidden=$('mcpPrepare').hidden=$('mcpListen').hidden=$('mcpListenChange').hidden=!ready();
  $('guestRememberRow').hidden=!ready()&&!s.auto;
  $('mcpAutoOn').hidden=!ready()||!autoEnabled;
  $('mcpFullAccess').hidden=!ready()||!folder||!!reply.autoGit;
  $('mcpForgetFolder').hidden=!ready()||!savedFolder;
  $('mcpPreview').hidden=!asking;
  $('mcpDecline').hidden=!asking&&!preview&&!change;
  $('mcpApprove').hidden=!preview;
  $('mcpApplyChange').hidden=!change;
  $('mcpShare').hidden=!review;
  $('guestAllow').hidden=mode.hidden=$('guestGitLabel').hidden=!confirm;
  $('mcpCancel').hidden=ready();
  $('mcpCancel').textContent=editing?'Завершить сессию':s.auto?'Остановить поиск':'Отменить';
  $('mcpCancel').classList.toggle('stop',editing||!!s.auto);
  showText('guestSummary',review?s.request:'');
  showText('guestRequest',asking||preview||change||confirm?s.request:'');
  $('guestRequest').classList.toggle('pair',confirm);
  showText('guestPreview',preview||change||review?s.preview:'');
  const bar=$('guestProgress');
  bar.hidden=ready()||reviewing||editing;
  if(s.progress>0)bar.value=s.progress;
  else bar.removeAttribute('value');
  $('guestStatus').dataset.phase=p;
  $('guestStatus').textContent=p!=='idle'?s.message:autoEnabled?'Поиск приостановлен до следующего запуска.':
   folder?'Выбери сессию, разовый запрос или правку.':'Выбери папку проекта.';
  $('mcpList').hidden=$('mcpLogFoot').hidden=$('guestLogTitle').hidden=reviewing;
  const log=s.log||[],signature=JSON.stringify(log);
  if(signature!==logCache)logCache=renderMcpLog(log)?'':signature;
  if(reply.nativeNotice)$(studioDialog.open?'studioNotice':'notice').textContent=reply.nativeNotice;
  indexButton(s);
  if(changed&&reviewing)$(change||preview?'mcpDecline':'mcpCancel').focus()
 }
 // A late poll must never replace a newer decision or a different tab.
 async function dispatch(message:UiCommand<GuestAction>){
  const {action}=message;
  if(pending||$('mcpPanel').hidden)return false;
  clearTimeout(logTimer);
  const version=++logVersion,command=action!=='mcpState';
  if(command){
   pending=true;
   $('notice').textContent='';
   $('studioNotice').textContent='';
   enable()
  }
  try{
   const reply=await request(message);
   if(version!==logVersion)return false;
   if(reply.error!==undefined||!reply?.mcp?.phase)throw Error();
   retry=false;
   renderGuest(reply);
   return ready()
  }catch{
   if(version!==logVersion)return false;
   retry=true;
   auto.checked=autoEnabled;
   $('guestStatus').dataset.phase='error';
   $('guestStatus').textContent='Не удалось получить состояние MCP. Повторяю запрос…';
   $('mcpCancel').hidden=false;
   return false
  }finally{
   if(version===logVersion){
    pending=false;
    enable();
    if(!document.hidden&&(!ready()||retry)){
     const delay=retry||panel.classList.contains('reviewing')?1000:current.phase==='editing'?600:300;
     logTimer=setTimeout(()=>dispatch({action:'mcpState'}),delay)
    }
   }
  }
 }
 function watch(clear=false){
  if(pending)return;
  clearTimeout(logTimer);
  logVersion++;
  if($('mcpPanel').hidden||document.hidden)return;
  return dispatch({action:clear?'mcpClearLog':'mcpState'})
 }
 const listen=()=>dispatch({action:'mcpAutoOn',git:autoGit.checked});
 auto.onchange=()=>auto.checked?listen():dispatch({action:'mcpAutoOff'});
 for(const id of commands)$(id).onclick=()=>{
  if($(id).disabled||$(id).hidden)return;
  if(id==='guestAllow'){
   const {action}=selectedPermission();
   return dispatch({action:git.checked?`${action}Git`:action,remember:remember.checked})
  }
  if(id==='mcpPrepare'&&remember.checked)return dispatch({action:'mcpPrepareSaved'});
  if(id==='mcpAutoOn')return listen();
  return dispatch({action:id})
 };
 return {watch,showIndex,active,cancel:()=>dispatch({action:'mcpCancel'})}
}
const guestUI=guest?createGuestPanel():null;
content('');
switchTo('mcp');
async function poll(){await run({action:'state'});setTimeout(poll,350)}
poll();
