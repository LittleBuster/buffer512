'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const html=fs.readFileSync(join(__dirname,'ui.html'),'utf8');
test('MCP log displays newest start first, breaks ties by insertion and follows only new top entries',()=>{
  const htmlJs=html.split('<script>')[1].split('</script>')[0];
  const fragment=htmlJs.slice(htmlJs.indexOf('const logTime='),htmlJs.indexOf('function watchMcpLog('));
  const el=()=>({dataset:{},children:[],classList:{remove(){}},append(entry){this.children.push(entry)},
    replaceChildren(rows){this.children=rows.children}});
  const map={},lookup=id=>map[id]??=el();
  const render=new Function('$','document','num',fragment+'\nreturn renderMcpLog;')
    (lookup,{createElement:el,createDocumentFragment:el},String);
  const a=Date.now()-4000,b=a+1000;
  const entries=[{id:'one',start:b,status:'done',end:b+12,action:'first'},
    {id:'two',start:a,status:'done',end:a+2,action:'older'},
    {id:'three',start:b,status:'running',end:null,action:'latest'}];
  const labels=()=>map.mcpRows.children.map(row=>row.children[1].textContent);
  render(entries);
  assert.deepEqual(labels(),['latest','first','older']);
  assert.equal(entries[0].id,'one');
  map.mcpList.scrollTop=42;
  entries[2].status='done';entries[2].end=b+300;
  render(entries);
  assert.equal(map.mcpList.scrollTop,42);
  entries.push({id:'four',start:b+700,status:'running',end:null,action:'<b>new</b>'});
  render(entries);
  assert.equal(labels()[0],'<b>new</b>');
  assert.equal(map.mcpList.scrollTop,0);
  render([]);
  assert.ok(map.mcpTable.hidden);
});

test('MCP is the initial tab',()=>{
  assert.match(html,/<nav[^>]*>\s*<button id="mcpTab" aria-pressed="true"/);
  assert.match(html,/<section id="mcpPanel" aria-labelledby="mcpTab">/);
  assert.ok(html.includes("switchTo('mcp');"));
});

function indexWindow(request){
  const fragment=html.slice(html.indexOf('const indexLabels='),html.indexOf("all('#mcpHelp details'"));
  const map={},lookup=id=>{
    assert.ok(html.includes('id="'+id+'"'),id);
    return map[id]??={dataset:{},removeAttribute(key){delete this[key]},
      classList:{toggle(key,value){this[key]=value}},
      showModal(){this.open=true},close(){this.open=false;this.onclose()}};
  };
  const doc={hidden:false,addEventListener(key,fn){this[key]=fn}};
  let next;
  const schedule=(fn,ms)=>{assert.equal(ms,2000);next=fn;return fn};
  const cancel=fn=>{if(next===fn)next=null};
  const render=new Function('$','request','document','setTimeout','clearTimeout','num','logTime','guest',fragment+'\nreturn renderIndex;')
    (lookup,request,doc,schedule,cancel,String,new Intl.DateTimeFormat('ru-RU'),false);
  return {map,render,doc,timer:()=>next};
}

test('Index window distinguishes counting, partial work, finalization, failure and a confirmed index',()=>{
  const {map,render}=indexWindow();
  render(null);
  assert.ok(map.indexDetails.hidden);
  assert.match(map.indexMessage.textContent,/project_summary/);
  const sample={phase:'counting',processed:30,total:null,eta:null,files:null,updatedAt:Date.now()};
  render(sample);
  assert.equal(map.indexCount.textContent,'Найдено файлов · 30');
  assert.equal(map.indexProgress.value,undefined);
  assert.equal(map.indexFunctions.textContent,'—');
  assert.equal(map.indexEta.textContent,'Оцениваю…');
  render({...sample,phase:'indexing',total:120,eta:70,elapsed:20,files:10,updatedAt:Date.now()-13000});
  assert.equal(map.indexCount.textContent,'Обработано 30 из 120');
  assert.equal(map.indexProgress.value,0.25);
  assert.equal(map.indexPercent.textContent,'25 %');
  assert.equal(map.indexEta.textContent,'1 мин 10 с');
  assert.ok(map.indexUpdated.classList.stale);
  assert.ok(!map.indexPrior.hidden);
  render({...sample,phase:'finalizing',total:30});
  assert.equal(map.indexPercent.textContent,'');
  assert.equal(map.indexProgress.value,undefined);
  render({...sample,phase:'error'});
  assert.ok(map.indexProgress.hidden);
  assert.match(map.indexPhase.textContent,/Ошибка/);
  render({...sample,phase:'ready',total:30,files:28,functions:42,structs:4,macros:0,eta:0,updatedAt:Date.now()-18000});
  assert.equal(map.indexPercent.textContent,'100 %');
  assert.equal(map.indexProgress.value,1);
  assert.ok(!map.indexProgress.hidden);
  assert.ok(!map.indexUpdated.classList.stale);
  assert.ok(map.indexPrior.hidden);
  assert.deepEqual([map.indexFiles,map.indexFunctions,map.indexStructs,map.indexMacros].map(e=>e.textContent),['28','42','4','0']);
});

test('Index polling stops on close or hide and ignores a late reply after reopening',async()=>{
  const calls=[];
  const {map,doc,timer}=indexWindow((action,{watch})=>{
    assert.equal(action,'indexWatch');
    return new Promise(resolve=>calls.push({watch,resolve}));
  });
  map.indexButton.onclick();
  map.indexClose.onclick();
  map.indexButton.onclick();
  calls[2].resolve({indexStatus:{phase:'indexing',processed:4,total:10}});
  await Promise.resolve();
  calls[0].resolve({indexStatus:{phase:'ready'}});
  await Promise.resolve();
  assert.equal(map.indexPercent.textContent,'40 %');
  const tick=timer()();
  calls[3].resolve({indexStatus:{phase:'ready'}});
  await tick;
  assert.equal(map.indexPercent.textContent,'100 %');
  doc.hidden=true;doc.visibilitychange();
  assert.equal(timer(),null);
  doc.hidden=false;doc.visibilitychange();
  map.indexClose.onclick();
  calls[5].resolve({indexStatus:null});
  await Promise.resolve();
  assert.equal(timer(),null);
  assert.deepEqual(calls.map(c=>c.watch),[true,false,true,true,false,true,false]);
});

test('MCP defaults to all permissions and offers independent control of each group',async()=>{
  const {indexTools}=require('./index-tools.cjs');
  const {analysisTools}=require('./analysis-tools.cjs');
  const {editTools}=require('./edit-tools.cjs');
  const {memoryTools,memoryReadOnly}=require('./memory-tools.cjs');
  const {allTools}=require('./dev-tools.cjs');
  const {gitTools,gitReadOnly}=require('./git-tools.cjs');
  const {changeTools,sessionChanges,tools,sessionTools}=require('./mcp-tools.cjs');
  const groups={
    mcpAutoSession:[...sessionTools,{name:'transfer_stats'}],mcpSnapshotOnly:tools,
    mcpAutoIndex:[...indexTools,...analysisTools,...memoryTools.filter(t=>memoryReadOnly(t.name))],
    mcpAutoEdit:[...changeTools,...sessionChanges,...editTools,...memoryTools.filter(t=>!memoryReadOnly(t.name))],
    mcpAutoGit:gitTools.filter(t=>gitReadOnly(t.name)),
    mcpAutoGitWrite:gitTools.filter(t=>!gitReadOnly(t.name))
  };
  const path='C:\\Программы\\Buffer512.exe';
  const map={},lookup=id=>map[id]??={};
  const ids=Object.keys(groups);
  assert.deepEqual([...Object.values(groups).flat().map(t=>t.name),'batch_query'].sort(),allTools.map(t=>t.name).sort());
  const fields=[...html.matchAll(/<input id="(mcp\w+)" type="checkbox"([^>]*)>/g)];
  assert.deepEqual(fields.map(m=>m[1]).sort(),[...ids].sort());
  for(const [,id,attrs] of fields)lookup(id).checked=/\bchecked\b/.test(attrs);
  lookup('mcpHelp').showModal=()=>{};
  const body=html.slice(html.indexOf('const mcpPermissions='),html.indexOf("$('mcpButton').onclick"));
  const noop=()=>{};
  const open=new Function('$','request','lockMcp','showMcpViewer','showMcpStorage',body+'\nreturn loadMcp;')
    (lookup,async()=>({path}),noop,noop,noop);
  await open(true);
  assert.ok(ids.every(id=>lookup(id).checked));
  const config=()=>lookup('mcpConfig').textContent;
  assert.match(config(),/^default_tools_approval_mode = "approve"$/m);
  assert.ok(config().includes('command = '+JSON.stringify(path)));
  assert.doesNotMatch(config(),/\.tools\./);
  for(let mask=0;mask<2**ids.length;mask++){
    ids.forEach((id,i)=>{lookup(id).checked=!!(mask&(1<<i))});
    const selected=ids.filter(id=>lookup(id).checked);
    lookup(ids[0]).onchange();
    const text=config();
    const flags=['--mcp'];
    if(selected.includes('mcpSnapshotOnly'))flags.push('--snapshot-only');
    if(selected.includes('mcpAutoEdit'))flags.push('--session-edits');
    assert.ok(text.includes('args = '+JSON.stringify(flags)+'\n'));
    const full=selected.length===ids.length;
    assert.ok(text.includes('default_tools_approval_mode = "'+(full?'approve':'prompt')+'"'));
    const approved=[...text.matchAll(/\[mcp_servers\.buffer512\.tools\.(\w+)\]\napproval_mode = "approve"/g)].map(m=>m[1]).sort();
    const expected=full?[]:selected.flatMap(id=>groups[id].map(t=>t.name));
    if(!full&&selected.includes('mcpAutoIndex')&&selected.includes('mcpAutoGit'))expected.push('batch_query');
    expected.sort();
    assert.deepEqual(approved,expected);
  }
  lookup('mcpAutoGitWrite').checked=false;
  lookup('mcpAutoGitWrite').onchange();
  await open(true);
  assert.match(config(),/\.tools\.git_review\]/);
  assert.doesNotMatch(config(),/\.tools\.git_(push|commit|rebase)\]/);
  assert.match(config(),/^default_tools_approval_mode = "prompt"$/m);
});

test('Ubuntu full access targets the selected folder and switches to automatic listening in one click',async()=>{
  const fragment=html.slice(html.indexOf('function createGuestPanel()'),html.indexOf('const guestUI=guest?'));
  const elements=new Map();
  function element(){
    return {dataset:{},children:[],classList:{add(){},toggle(){},contains(){return false}},
      replaceChildren(){this.children=[]},append(...nodes){this.children.push(...nodes)},
      setAttribute(){},removeAttribute(){},focus(){}};
  }
  function lookup(id){
    if(!elements.has(id)){
      assert.ok(html.includes('id="'+id+'"'),id);
      elements.set(id,element());
    }
    return elements.get(id);
  }
  const doc={hidden:false,createElement:element};
  const calls=[];
  let folder='',autoEnabled=false;
  async function request(action){
    calls.push(action);
    if(action==='mcpChooseFolder')folder='/fixture/project';
    if(action==='mcpFullAccess')autoEnabled=true;
    return {folder,savedFolder:autoEnabled?folder:'',autoEnabled,autoGit:autoEnabled,
      mcp:autoEnabled?{phase:'pairing',auto:true}:{phase:'idle'}};
  }
  const panel=new Function('$','request','document','all','controls','renderMcpLog','indexDialog','setTimeout',
    'let logTimer,logVersion=0,logCache;'+fragment+'\nreturn createGuestPanel()')
    (lookup,request,doc,()=>{},()=>{},()=>'',{},()=>{});
  await panel.watch();
  assert.ok(lookup('mcpFullAccess').hidden);
  await lookup('mcpChooseFolder').onclick();
  assert.equal(lookup('mcpFullAccess').hidden,false);
  assert.match(lookup('guestNotice').textContent,/push/);
  await lookup('mcpFullAccess').onclick();
  assert.deepEqual(calls,['mcpState','mcpChooseFolder','mcpFullAccess']);
  assert.ok(lookup('guestAuto').checked&&lookup('guestAutoGit').checked);
  assert.ok(lookup('guestAllow').hidden&&lookup('mcpFullAccess').hidden);
  assert.equal(lookup('mcpHeading').dataset.phase,'searching');
});
