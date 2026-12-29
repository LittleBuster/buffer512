import type {UiAction,UiCommand} from '../shared/ui-types';
import type {WebContents} from 'electron';
import * as assert from 'node:assert/strict';
import {encode,decode} from '../transport/protocol.cjs';
import {allTools} from '../mcp/dev-tools.cjs';
import {makeBoard} from './clipboard.cjs';
import {calibrate} from '../transport/calibrate.cjs';
import {verify as verifyLLVM} from '../analysis/llvm-smoke.cjs';
import {setTimeout as pause} from 'node:timers/promises';

// Run in the packaged Electron runtime, never against the user's clipboard.
async function checkCalibration(){
  const values=['',''];
  const peers=['linux','darwin'].map((platform,i)=>{
    const board=makeBoard({
      async readText(){await pause(3);return values[i]},
      async writeText(text){
        values[i]=text;
        values[1-i]=i===0?text.slice(0,512):text;
      }
    },platform);
    return calibrate({read:()=>board.read(65536),write:text=>board.write(text)},
      platform,()=>{},{hello:3000,idle:5000,rounds:9});
  });
  const [guest,host]=await Promise.all(peers);
  assert.deepEqual(guest,host);
  assert.equal(guest.up.bytes,512);
  assert.equal(guest.down.bytes,65536);
}

async function checkPage(platform:string){
  const $=(id:string)=>{
    const element=document.getElementById(id);
    if(!element)throw Error('Missing UI element: '+id);
    return element;
  };
  const wait=async (ready:()=>boolean)=>{
    for(let i=0;i<200;i++){
      if(ready())return;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    throw Error('UI did not reach expected state: '+String(ready));
  };
  const {clip512}=window;
  if(!clip512||clip512.platform!==platform||typeof clip512.request!=='function'||
     ('require' in window&&typeof window.require!=='undefined'))
    throw Error('Invalid preload bridge');
  if(document.title!=='Buffer512'||document.querySelector('h1.brand')?.textContent?.trim()!=='Buffer512')
    throw Error('Unexpected application name');
  if(!document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]')?.sheet)
    throw Error('Renderer stylesheet did not load');
  const guest=platform==='linux';
  const host=guest?'Ubuntu':platform==='darwin'?'macOS':'Windows';
  await wait(()=>$('host').textContent===host);
  if($('mcpTab')!==document.querySelector('nav button')||$('mcpTab').getAttribute('aria-pressed')!=='true'||
     $('mcpPanel').hidden||$('guestPanel').hidden===guest)throw Error('Incorrect initial MCP panel');
  async function invoke<A extends UiAction>(command:UiCommand & {action:A}){
    const reply=await clip512.request<A>({...command,seq:23123});
    if(reply.error!==undefined)throw Error(reply.error);
    return reply;
  }
  if(guest){
    const result=await invoke({action:'mcpState'});
    if(result.folder||result.savedFolder||!Array.isArray(result.mcp?.log))throw Error('Guest profile not isolated');
    await wait(()=>$('mcpChooseFolder').matches(':enabled'));
    if(!$('mcpStartEdits').matches(':disabled'))throw Error('Access without a selected folder');
  }else{
    if(!Array.isArray((await invoke({action:'mcpLog'})).entries))throw Error('MCP log unavailable');
    if(!(await invoke({action:'mcpPath'})).path)throw Error('MCP executable missing');
  }
  $('editorTab').click();
  await wait(()=>$('mcpPanel').hidden);
  $('mcpTab').click();
  await wait(()=>!$('mcpPanel').hidden);
  return true;
}

async function verify(web:WebContents,platform:string,packaged:boolean){
  await checkCalibration();
  const sample='Тест 512\n'.repeat(400);
  const packet=encode(sample),parts=packet.start.split(' ');
  assert.equal(decode(packet.chunks,+parts[4],parts[5]),sample);
  assert.equal(new Set(allTools.map(t=>t.name)).size,110);
  assert.equal(await web.executeJavaScript('('+checkPage+')('+JSON.stringify(platform)+')'),true);
  if(platform==='linux'&&process.platform==='linux'&&packaged)
    await verifyLLVM();
}
export {verify};
