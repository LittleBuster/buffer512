'use strict';
const assert=require('node:assert/strict');
const {encode,decode}=require('../work/protocol.cjs');
const {allTools}=require('../work/dev-tools.cjs');

async function checkPage(platform){
  const $=id=>document.getElementById(id);
  const wait=async ready=>{
    for(let i=0;i<200;i++){
      if(ready())return;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    throw Error('UI did not reach expected state: '+String(ready));
  };
  if(!window.clip512||window.clip512.platform!==platform||typeof window.require!=='undefined')
    throw Error('Invalid preload bridge');
  if(document.title!=='Buffer512'||document.querySelector('h1.brand')?.textContent.trim()!=='Buffer512')
    throw Error('Unexpected application name');
  const guest=platform==='linux';
  const host=guest?'Ubuntu':platform==='darwin'?'macOS':'Windows';
  await wait(()=>$('host').textContent===host);
  if($('mcpTab')!==document.querySelector('nav button')||$('mcpTab').getAttribute('aria-pressed')!=='true'||
     $('mcpPanel').hidden||$('guestPanel').hidden===guest)throw Error('Incorrect initial MCP panel');
  const invoke=action=>window.clip512.request({seq:23123,action});
  if(guest){
    const result=await invoke('mcpState');
    if(result.folder||result.savedFolder||!Array.isArray(result.mcp?.log))throw Error('Guest profile not isolated');
    await wait(()=>!$('mcpChooseFolder').disabled);
    if(!$('mcpStartEdits').disabled)throw Error('Access without a selected folder');
  }else{
    if(!Array.isArray((await invoke('mcpLog')).entries))throw Error('MCP log unavailable');
    if(!(await invoke('mcpPath')).path)throw Error('MCP executable missing');
  }
  $('editorTab').click();
  await wait(()=>$('mcpPanel').hidden);
  $('mcpTab').click();
  await wait(()=>!$('mcpPanel').hidden);
  return true;
}

async function verify(web,platform,packaged){
  const sample='Тест 512\n'.repeat(400);
  const packet=encode(sample),parts=packet.start.split(' ');
  assert.equal(decode(packet.chunks,+parts[4],parts[5]),sample);
  assert.equal(new Set(allTools.map(t=>t.name)).size,93);
  assert.equal(await web.executeJavaScript('('+checkPage+')('+JSON.stringify(platform)+')'),true);
  if(platform==='linux'&&process.platform==='linux'&&packaged)
    await require('../work/llvm-smoke.cjs').verify();
}
module.exports={verify};
