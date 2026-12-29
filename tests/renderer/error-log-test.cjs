'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const scripts=['error-help','error-log'].map(name=>readFileSync(join(__dirname,'../../dist/renderer',name+'.js'),'utf8'));
const create=new Function('$','document','request','logDuration','num',scripts.join('\n')+'\nreturn createErrorJournal();');

class Element{
  children=[];dataset={};attrs={};value='';textContent='';hidden=false;
  append(...nodes){for(const node of nodes)node.parent=this;this.children.push(...nodes)}
  replaceChildren(...nodes){this.children=[];this.append(...nodes)}
  remove(){this.parent.children=this.parent.children.filter(node=>node!==this)}
  setAttribute(key,value){this.attrs[key]=value}
  removeAttribute(key){delete this.attrs[key]}
  scrollIntoView(){this.visible=true}
  focus(){this.focused=true}
  showModal(){this.open=true}
  close(){this.open=false;this.onclose()}
}
const text=node=>[node.textContent,...node.children.map(text)].join(' ');
const id='bc787497-89c9-46d4-bb00-1e9913be1765';
const common={time:'2026-12-30T03:41:37.000Z',platform:'darwin',version:'1.5.2'};
const sample={folder:'/tmp/Buffer512/Logs',truncated:false,skipped:0,entries:[
  {...common,source:'ui',action:'worker',reason:'<b>Текст</b>'},
  {...common,source:'mcp',action:'Правки · edit_file',reason:'Файл изменился после проверки',id,elapsedMs:214},
  {...common,source:'transfer',action:'receive',reason:'Связь прервалась',current:4,total:100,
    underlying:{reason:'Таймаут чтения буфера',code:'ETIMEDOUT'}}
]};
function setup(...answers){
  const ui={},calls=[];
  const request=async msg=>{calls.push(msg);return answers.shift()};
  const journal=create(id=>ui[id]??=new Element(),{createElement:()=>new Element()},request,t=>t+' мс',String);
  const search=value=>{ui.errorSearch.value=value;ui.errorSearch.oninput()};
  const filter=value=>{ui.errorSource.value=value;ui.errorSource.onchange()};
  return {journal,ui,calls,search,filter,rows:ui.errorRows};
}

test('journal opens the precise MCP row, renders text and expands only one explanation at a time',async()=>{
  const {journal,ui,calls,rows}=setup(sample);
  await journal.open(id);
  assert.ok(ui.errorDialog.open&&ui.errorSearch.focused);
  assert.equal(ui.errorPath.textContent,sample.folder);
  const [first,second,third]=rows.children;
  assert.equal(first.children[0].children[1].textContent,'<b>Текст</b>');
  const [button,detail]=second.children;
  assert.equal(button.attrs['aria-expanded'],'true');
  assert.equal(button.attrs['aria-controls'],detail.id);
  assert.ok(second.visible);
  for(const field of ['Что произошло','Что проверить','read_source',id,'macOS','1.5.2','214 мс'])
    assert.ok(text(detail).includes(field),field);
  third.children[0].onclick();
  assert.equal(second.children.length,1);
  assert.equal(button.attrs['aria-expanded'],'false');
  assert.match(text(third),/Таймаут чтения буфера.*ETIMEDOUT.*4 \/ 100/);
  third.children[0].onclick();
  assert.equal(third.children.length,1);
  assert.deepEqual(calls,[{action:'readErrorLog'}]);
});

test('local multi-word search combines labels, cause, system code, ID and source without new requests',async()=>{
  const {journal,ui,calls,rows,search,filter}=setup(sample);
  await journal.open();
  assert.equal(ui.errorCount.textContent,'Показано 3 из 3');
  search('  таймаут   ПРИЕМ etimedout ');
  assert.deepEqual(rows.children.map(row=>row.hidden),[true,true,false]);
  rows.children[2].children[0].onclick();
  filter('mcp');
  assert.equal(ui.errorCount.textContent,'Показано 0 из 3');
  assert.equal(rows.children[2].children.length,1);
  assert.equal(ui.errorEmpty.hidden,false);
  assert.equal(ui.errorReset.hidden,false);
  search('bc78749 EDIT_file');
  assert.equal(ui.errorCount.textContent,'Показано 1 из 3');
  assert.equal(ui.errorEmpty.hidden,true);
  search('нет такого');
  ui.errorReset.onclick();
  assert.equal(ui.errorSearch.value+ui.errorSource.value,'');
  assert.equal(ui.errorCount.textContent,'Показано 3 из 3');
  assert.equal(calls.length,1);
});

test('refresh keeps selection by operation and filters, failed reload preserves last good data',async()=>{
  const {journal,ui,rows,filter}=setup(sample,{...sample,entries:sample.entries.slice(1),truncated:true,skipped:1},{error:'fail'});
  await journal.open(id);
  filter('mcp');
  await ui.errorRefresh.onclick();
  assert.equal(ui.errorCount.textContent,'Показано 1 из 2');
  assert.match(ui.errorLimits.textContent,/последние записи.*повреждённых строк/);
  assert.match(text(rows.children[0]),/read_source/);
  await ui.errorRefresh.onclick();
  assert.match(ui.errorWarning.textContent,/предыдущие данные/);
  assert.equal(rows.children.length,2);
  assert.equal(ui.errorRefresh.disabled,false);
});

test('initial read failure is retryable, missing history never opens an unrelated row',async()=>{
  const {journal,ui,rows}=setup({error:'fail'},sample,sample);
  await journal.open(id);
  assert.match(ui.errorEmptyTitle.textContent,/Не удалось прочитать/);
  await ui.errorRefresh.onclick();
  assert.ok(rows.children[1].visible);
  ui.errorClose.onclick();
  await journal.open('missing');
  assert.match(ui.errorWarning.textContent,/нет в загруженных/);
  assert.ok(rows.children.every(row=>row.children.length===1));
});

test('empty logs, damaged logs and folder open failures have separate states',async()=>{
  const empty={...sample,entries:[]};
  const {journal,ui,calls,search}=setup(empty,{...empty,skipped:2},{opened:false},{opened:true});
  await journal.open();
  assert.match(ui.errorEmptyTitle.textContent,/Ошибок .* нет/);
  await ui.errorRefresh.onclick();
  search('test');
  assert.match(ui.errorEmptyTitle.textContent,/Не удалось разобрать/);
  await ui.errorFolder.onclick();
  assert.match(ui.errorWarning.textContent,/открыть папку/);
  await ui.errorFolder.onclick();
  assert.equal(ui.errorWarning.textContent,'');
  assert.deepEqual(calls.slice(2),[{action:'openErrorLog'},{action:'openErrorLog'}]);
});

test('delayed response after closing cannot overwrite the next journal',async()=>{
  const old=Promise.withResolvers();
  const {journal,ui,rows}=setup(old.promise,sample);
  const pending=journal.open();
  assert.equal(ui.errorRefresh.disabled,true);
  ui.errorClose.onclick();
  await journal.open(id);
  old.resolve({...sample,entries:[]});
  await pending;
  assert.equal(rows.children.length,3);
  assert.equal(ui.errorViewport.attrs['aria-busy'],'false');
  assert.ok(rows.children[1].visible);
});
