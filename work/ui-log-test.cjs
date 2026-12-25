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

test('MCP is the initial tab and the config separates read permissions from Git writes',()=>{
  const {indexTools}=require('./index-tools.cjs');
  const {gitTools,gitReadOnly}=require('./git-tools.cjs');
  const {changeTools,sessionChanges,tools}=require('./mcp-tools.cjs');
  assert.match(html,/<nav[^>]*>\s*<button id="mcpTab" aria-pressed="true"/);
  assert.match(html,/<section id="mcpPanel" aria-labelledby="mcpTab">/);
  assert.ok(html.includes("switchTo('mcp');"));
  const body=html.slice(html.indexOf('function showMcpConfig('),html.indexOf('async function loadMcp('));
  const map={},lookup=id=>map[id]??={checked:false};
  const configure=new Function('$',body+'\nreturn showMcpConfig;')(lookup);
  configure('/app');
  assert.doesNotMatch(lookup('mcpConfig').textContent,/approval_mode = "approve"/);
  for(const id of ['mcpSnapshotOnly','mcpAutoEdit','mcpAutoIndex','mcpAutoGit'])lookup(id).checked=true;
  configure('/app');
  const approved=[...lookup('mcpConfig').textContent.matchAll(/\.tools\.(\w+)\]/g)].map(m=>m[1]).sort();
  const expected=[...indexTools,...changeTools,...sessionChanges,...tools,...gitTools.filter(t=>gitReadOnly(t.name))].map(t=>t.name).sort();
  assert.deepEqual(approved,expected);
  assert.ok(!approved.includes('git_push')&&!approved.includes('git_commit')&&!approved.includes('git_rebase'));
});
