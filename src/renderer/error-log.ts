'use strict';

type JournalEntry=import('../shared/ui-types').ExchangeErrorEntry;
type JournalView=import('../shared/ui-types').ErrorLogView;

// All data comes from the local main process. Do not copy to the clipboard
// here: another window can be in the middle of a SPICE transfer.
function createErrorJournal(){
 const dialog=$('errorDialog'),search=$('errorSearch'),source=$('errorSource');
 const viewport=$('errorViewport'),list=$('errorRows'),reload=$('errorRefresh'),folder=$('errorFolder');
 const date=new Intl.DateTimeFormat('ru-RU',{day:'2-digit',month:'2-digit',year:'numeric',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
 const sources={mcp:'MCP',transfer:'Буфер обмена',ui:'Приложение'};
 const system=(platform:string)=>platform==='darwin'?'macOS':platform==='win32'?'Windows':platform==='linux'?'Linux':platform;
 const normalize=(text:string)=>text.toLowerCase().replaceAll('ё','е');
 let generation=0,loaded=false,skipped=0;
 let targetId:string|undefined;
 let rows:ReturnType<typeof makeRow>[]=[];
 let selected:typeof rows[number]|undefined;
 function element<K extends keyof HTMLElementTagNameMap>(tag:K,css:string,text?:string){
  const node=document.createElement(tag);
  node.className=css;
  if(text!==undefined)node.textContent=text;
  return node
 }
 function details(entry:JournalEntry){
  const {explanation,advice}=errorHelp(entry);
  const panel=element('div','errorDetails');
  if(entry.underlying&&entry.underlying.reason!==entry.reason)
   panel.append(element('p','errorUnderlying','Исходная ошибка · '+entry.underlying.reason));
  panel.append(element('strong','errorCaption','Что произошло'),element('p','',explanation),
   element('strong','errorCaption','Что проверить'),element('p','',advice));
  const stats=element('dl','errorFacts');
  function fact(name:string,value:string){
   const item=element('div','');
   item.append(element('dt','',name),element('dd','',value));
   stats.append(item)
  }
  fact('Система',system(entry.platform));
  if(entry.version)fact('Buffer512',entry.version);
  const codes=[...new Set([entry.code,entry.underlying?.code].filter(Boolean))];
  if(codes.length)fact('Код ошибки',codes.join(' · '));
  if(entry.total!==undefined&&entry.total>0&&entry.current!==undefined)
   fact('Прогресс',num(entry.current)+' / '+num(entry.total));
  if(entry.elapsedMs!==undefined)fact('Длительность',num(entry.elapsedMs)+' мс');
  if(entry.id)fact('ID операции',entry.id);
  panel.append(stats);
  return panel
 }
 function expand(next?:typeof rows[number]){
  if(selected){
   selected.button.setAttribute('aria-expanded','false');
   selected.button.removeAttribute('aria-controls');
   selected.detail?.remove();
   selected.detail=undefined
  }
  selected=next;
  if(!next)return;
  next.detail=details(next.entry);
  next.detail.id=next.detailId;
  next.button.setAttribute('aria-controls',next.detailId);
  next.item.append(next.detail);
  next.button.setAttribute('aria-expanded','true');
  // The dialog may be shorter than the description. Keep its header in view.
  next.item.scrollIntoView({block:next.item.offsetHeight>viewport.clientHeight?'start':'nearest'})
 }
 function makeRow(entry:JournalEntry,i:number){
  const action=errorAction(entry.action),when=date.format(new Date(entry.time));
  const sourceName=sources[entry.source];
  const item=element('div','errorItem');
  item.setAttribute('role','listitem');
  const button=element('button','errorSummary');
  button.setAttribute('aria-expanded','false');
  const head=element('span','errorLine'),badge=element('span','errorOrigin',sourceName);
  badge.dataset.source=entry.source;
  const time=element('time','errorTime',when+(entry.elapsedMs===undefined?'':' · '+logDuration(entry.elapsedMs)));
  time.dateTime=entry.time;
  time.title='UTC · '+entry.time;
  head.append(badge,element('strong','errorAction',action),time);
  const reason=element('span','errorReason',entry.reason);
  button.append(head,reason);
  item.append(button);
  const terms=normalize([action,entry.action,sourceName,entry.source,entry.reason,entry.code,
   entry.underlying?.reason,entry.underlying?.code,entry.id,system(entry.platform),entry.version,when].join(' '));
  const row={entry,item,terms,button,detailId:'errorDetail-'+i,detail:undefined as HTMLElement|undefined};
  button.onclick=()=>expand(selected===row?undefined:row);
  return row
 }
 function empty(title:string,message:string,reset=false){
  $('errorEmpty').hidden=false;
  $('errorEmptyTitle').textContent=title;
  $('errorEmptyMessage').textContent=message;
  $('errorReset').hidden=!reset
 }
 function filter(){
  if(!loaded)return;
  const words=normalize(search.value.trim()).split(/\s+/);
  let count=0;
  for(const row of rows){
   row.item.hidden=!!source.value&&source.value!==row.entry.source||!words.every(word=>row.terms.includes(word));
   if(!row.item.hidden)count++
  }
  if(selected?.item.hidden)expand();
  viewport.scrollTop=0;
  $('errorCount').textContent='Показано '+num(count)+' из '+num(rows.length);
  $('errorEmpty').hidden=true;
  if(!rows.length&&skipped)empty('Не удалось разобрать записи','Открой папку журнала и проверь файлы ошибок.');
  else if(!rows.length)empty('Ошибок за последние 14 дней нет','Здесь появятся сведения о сбоях обмена на этом компьютере.');
  else if(!count)empty('Совпадений нет','Измени поисковый запрос или выбери другой источник.',true)
 }
 function reset(){
  source.value=search.value='';
  filter();
  search.focus()
 }
 function display(data:JournalView){
  const prior=selected?.entry,offset=viewport.scrollTop;
  const next=data.entries.map(makeRow);
  rows=next;
  selected=undefined;
  list.replaceChildren(...rows.map(row=>row.item));
  $('errorPath').textContent=$('errorPath').title=data.folder;
  const notes=[];
  if(data.truncated)notes.push('Загружены последние записи');
  if(data.skipped)notes.push('Пропущено повреждённых строк · '+num(data.skipped));
  $('errorLimits').textContent=notes.join(' · ');
  skipped=data.skipped;
  loaded=true;
  filter();
  if(targetId){
   const match=rows.find(row=>row.entry.id===targetId);
   if(match&&!match.item.hidden)expand(match);
   else if(!match)$('errorWarning').textContent='Этой операции нет в загруженных записях. Проверь файлы в папке журнала.';
   targetId=undefined
  }else if(prior){
   const match=rows.find(({entry:e})=>e.time===prior.time&&e.id===prior.id&&e.source===prior.source&&e.action===prior.action);
   if(match&&!match.item.hidden){viewport.scrollTop=offset;expand(match)}
  }
 }
 async function refresh(){
  const ticket=++generation;
  reload.disabled=true;
  viewport.setAttribute('aria-busy','true');
  $('errorWarning').textContent='';
  if(!loaded)$('errorCount').textContent='Читаю журнал…';
  try{
   const data=await request({action:'readErrorLog'});
   if(ticket!==generation||!dialog.open)return;
   if(data.error!==undefined)throw Error();
   display(data)
  }catch{
   if(ticket!==generation||!dialog.open)return;
   if(loaded)$('errorWarning').textContent='Не удалось обновить журнал. Показаны предыдущие данные.';
   else{
    $('errorCount').textContent='';
    empty('Не удалось прочитать журнал','Проверь доступ к папке с логами и нажми «Обновить журнал».')
   }
  }finally{
   if(ticket===generation){
    reload.disabled=false;
    viewport.setAttribute('aria-busy','false')
   }
  }
 }
 async function open(id?:string){
  if(dialog.open)return;
  targetId=id;
  loaded=false;
  selected=undefined;
  rows=[];
  list.replaceChildren();
  $('errorEmpty').hidden=true;
  $('errorLimits').textContent=$('errorPath').textContent=$('errorPath').title='';
  search.value=source.value='';
  folder.disabled=false;
  dialog.showModal();
  search.focus();
  await refresh()
 }
 dialog.onclose=()=>{
  // The close event is queued. A new dialog may already have opened.
  if(dialog.open)return;
  ++generation;
  rows=[];
  selected=undefined;
  list.replaceChildren()
 };
 $('errorClose').onclick=()=>dialog.close();
 reload.onclick=()=>refresh();
 $('errorReset').onclick=reset;
 search.oninput=source.onchange=filter;
 const folderError='Не удалось открыть папку с логами. Проверь доступ к ней.';
 folder.onclick=async()=>{
  const ticket=generation;
  folder.disabled=true;
  try{
   const result=await request({action:'openErrorLog'});
   if(result.error!==undefined||!result.opened)throw Error();
   if(ticket===generation&&$('errorWarning').textContent===folderError)$('errorWarning').textContent='';
  }catch{
   if(dialog.open&&ticket===generation)$('errorWarning').textContent=folderError
  }finally{folder.disabled=false}
 };
 return {open}
}
