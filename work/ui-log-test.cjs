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
  const path='C:\\Программы\\Буфер 512.exe';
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
