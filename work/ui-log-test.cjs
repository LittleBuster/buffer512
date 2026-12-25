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
