'use strict';
// Run with electron work/ui-electron-smoke.cjs. Exercise the real renderer
// across host and guest roles with no IPC to the OS, repository or clipboard.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path');
const home=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'clip-ui-'));
app.setPath('userData',home);
app.setPath('sessionData',home);
app.disableHardwareAcceleration();
app.on('quit',()=>fs.rmSync(home,{force:true,recursive:true}));
function mockBridge(platform,autoStart){
 const mock=window.mock={calls:[],folder:'',savedFolder:'',mcp:{phase:'idle'},log:[],autoEnabled:false,autoGit:false};
 if(autoStart){
  mock.folder=mock.savedFolder='/tmp/saved';
  mock.autoEnabled=true;
  mock.mcp={phase:'pairing',auto:true};
 }
 window.clip512={platform,async request(msg){
  mock.calls.push(msg);
  const {seq,action}=msg;
  if(action==='state')return {seq,phase:'idle'};
  if(action==='updateState')return {seq,update:{current:'1.0.0',status:'current'}};
  if(action==='mcpLog')return {seq,entries:[]};
  if(action==='mcpPath')return {seq,path:'/Launcher with spaces',saved:false};
  if(action==='mcpChooseFolder')mock.folder='/tmp/Пример <b>папка</b>';
  if(action==='mcpForgetFolder'||action==='mcpAutoOff'){
   if(action==='mcpForgetFolder')mock.savedFolder=mock.folder='';
   mock.autoEnabled=mock.autoGit=false;
   mock.mcp={phase:'idle'}
  }
  if(action==='mcpAutoOn'||action==='mcpFullAccess'){
   mock.autoEnabled=true;
   mock.autoGit=action==='mcpFullAccess'||msg.git;
   mock.savedFolder=mock.folder;
   mock.mcp={phase:'pairing',auto:true}
  }
  if(mock.autoEnabled&&!mock.studio)mock.studio={active:'a',folders:[{id:'a',path:mock.folder,git:mock.autoGit}]};
  if(!mock.autoEnabled)delete mock.studio;
  if(action==='mcpAddFolder')mock.studio.folders.push({id:'b',path:'/tmp/<b>second</b>',git:msg.git});
  if(action==='mcpRemoveFolder')mock.studio.folders=mock.studio.folders.filter(row=>row.id!==msg.folderId);
  if(action==='mcpStartEdits')mock.mcp={phase:'confirmEdits',message:'Сверь код',request:'Код сверки 12345678'};
  if(action.startsWith('mcpEnable')){
   const mode=action.slice(9).replace(/Git$/,'').toLowerCase();
   if(msg.remember)mock.savedFolder=mock.folder;
   const indexStatus={phase:'indexing',processed:1,total:4,elapsed:1,skipped:0,eta:3};
   mock.mcp={phase:'editing',mode,git:action.endsWith('Git'),indexStatus}
  }
  if(action==='mcpCancel')mock.mcp={phase:'idle'};
  if(action==='mcpPrepare'||action==='mcpPrepareSaved')
   mock.mcp={phase:'review',saved:action==='mcpPrepareSaved',preview:'<svg onload="throw 1">',request:'1 файл'};
  if(action==='mcpListen')mock.mcp={phase:'request',request:'test'};
  if(action==='mcpPreview')mock.mcp={phase:'preview',request:'test',preview:'<code>literal</code>'};
  if(action==='mcpListenChange')mock.mcp={phase:'reviewChange',request:'edit',preview:'diff'};
  if(['mcpApplyChange','mcpApprove','mcpShare','mcpDecline'].includes(action))mock.mcp={phase:'done'};
  const {folder,savedFolder,autoEnabled,autoGit}=mock;
  const reply={seq,mcp:{...mock.mcp,log:mock.log},folder,savedFolder,autoEnabled,autoGit,studio:mock.studio};
  if(autoStart==='delayed'&&action==='mcpState'&&!mock.releaseFirst)
   await new Promise(resolve=>{mock.releaseFirst=resolve});
  return reply
 }};
}
async function exercise(platform,autoStart){
 const by=id=>document.getElementById(id);
 const seen=id=>by(id).getClientRects().length>0;
 const must=(condition,detail)=>{if(!condition)throw Error(platform+' / '+detail)};
 const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 const click=async id=>{
  must(seen(id)&&!by(id).disabled,'expected enabled '+id);
  by(id).click();await pause(15)
 };
 const count=name=>window.mock.calls.filter(({action})=>action===name).length;
 const checkLayout=()=>{
  must(document.documentElement.scrollWidth<=innerWidth,'page overflow');
  must(by('mcpPanel').scrollWidth<=by('mcpPanel').clientWidth,'panel overflow')
 };
 const host={win32:'Windows',linux:'Ubuntu',darwin:'macOS'}[platform];
 must(by('host').textContent===host,'host');
 must(seen('mcpPanel')&&!seen('exchange'),'default panel');
 must(seen('guestPanel')===(platform==='linux'),'guest visibility');
 checkLayout();
 if(platform==='linux'){
  must(!seen('mcpButton')&&!seen('indexButton')&&!count('mcpLog'),'guest controls');
  if(autoStart){
   if(autoStart==='delayed'){
    await click('editorTab');
    window.mock.releaseFirst();await pause(15);
    must(count('mcpCancel')===1&&seen('editorPanel'),'cancel before first state');
    await click('mcpTab');
    must(seen('mcpAutoOn')&&!seen('mcpCancel'),'ignore late startup state')
   }else{
    must(by('guestAuto').checked&&seen('mcpCancel')&&!seen('guestAllow'),'saved automatic search');
    must(by('mcpHeading').dataset.phase==='searching','search heading')
   }
   must(!count('mcpAutoOn')&&!count('mcpStartEdits'),'polling never starts sessions');
   return
  }
  must(by('mcpStartEdits').disabled&&!seen('mcpFullAccess'),'folder required');
  must(by('guestAuto').disabled&&by('guestAutoGit').disabled,'auto requires folder');
  await click('mcpChooseFolder');
  must(!by('guestFolder').children.length&&by('guestRemember').checked,'folder text');
  must(!by('guestAuto').checked&&!by('guestAutoGit').checked,'no automatic grants by default');
  await click('guestAuto');
  must(count('mcpAutoOn')===1&&window.mock.autoGit===false,'auto without Git');
  must(seen('guestAuto')&&!seen('guestAllow')&&!seen('guestMode')&&by('guestAutoGit').disabled,'no manual confirmation');
  await click('studioButton');
  must(!by('studioGit').checked&&by('studioList').children.length===1,'first auto folder included');
  await click('studioGit');
  await click('mcpAddFolder');
  const rows=by('studioList').children;
  must(rows.length===2&&!by('studioGit').checked&&window.mock.studio.folders[1].git,'explicit Git for one new folder');
  must(!rows[1].querySelector('b')&&rows[1].textContent.includes('<b>second</b>'),'untrusted folder rendered as text');
  must(by('studioDialog').scrollWidth<=by('studioDialog').clientWidth,'folder dialog fits');
  const old=window.mock.folder;
  window.mock.studio.active='b';
  window.mock.folder=window.mock.savedFolder=window.mock.studio.folders[1].path;
  window.mock.autoGit=true;
  document.dispatchEvent(new Event('visibilitychange'));await pause(15);
  must(rows[1].hasAttribute('aria-current')&&by('guestAutoGit').checked&&by('guestFolder').textContent===window.mock.folder,'render active Studio folder');
  window.mock.studio.active='a';
  window.mock.folder=window.mock.savedFolder=old;
  window.mock.autoGit=false;
  document.dispatchEvent(new Event('visibilitychange'));await pause(15);
  rows[1].querySelector('button').click();await pause(15);
  must(rows.length===1&&count('mcpRemoveFolder')===1,'revoke other folder');
  await click('studioClose');
  window.mock.mcp={phase:'editing',auto:true,mode:'both',git:false};
  document.dispatchEvent(new Event('visibilitychange'));await pause(15);
  must(seen('indexButton')&&!seen('guestAllow')&&seen('mcpCancel'),'auto session index and edits');
  window.mock.mcp={phase:'pairing',auto:true,reconnecting:true};
  document.dispatchEvent(new Event('visibilitychange'));await pause(15);
  must(by('mcpHeading').dataset.phase==='reconnecting'&&count('mcpAutoOn')===1,'reconnect without new grant');
  await click('mcpCancel');
  must(seen('mcpAutoOn')&&by('guestAuto').checked,'automatic search paused');
  checkLayout();
  await click('mcpAutoOn');
  await click('editorTab');await click('mcpTab');
  must(count('mcpCancel')===2&&count('mcpAutoOn')===2&&seen('mcpAutoOn'),'leave tab and stay paused');
  await click('guestAuto');
  must(!by('guestAuto').checked&&!seen('mcpAutoOn')&&count('mcpAutoOff')===1,'disable automatic search');
  must(!seen('studioButton'),'Studio folder list disabled');
  await click('guestAutoGit');
  must(by('guestNotice').textContent.includes('push')&&!window.mock.autoEnabled,'Git opt-in warning');
  await click('guestAuto');
  must(window.mock.autoGit===true&&by('guestAutoGit').disabled,'Git explicitly allowed');
  await click('mcpCancel');await click('mcpAutoOn');
  must(window.mock.autoGit===true&&by('guestAutoGit').checked,'resume saved Git mode');
  await click('guestAuto');
  must(!by('guestAutoGit').checked&&!seen('mcpCancel'),'disabling auto revokes Git');
  checkLayout();
  await click('mcpFullAccess');
  must(window.mock.autoGit&&by('guestAuto').checked&&by('guestAutoGit').checked,'one-click full access');
  must(!seen('guestAllow')&&!seen('mcpFullAccess')&&seen('mcpCancel'),'no follow-up dialog');
  await click('guestAuto');
  checkLayout();
  for(const [mode,suffix] of [['index','Index'],['edits','Edits'],['both','Both']]){
   for(const git of [false,true]){
    await click('mcpStartEdits');
    must(by('guestRequest').textContent.includes('12345678'),'confirmation code');
    must(by('guestMode').value==='both'&&by('guestGit').checked,'new grant defaults');
    by('guestMode').value=mode;by('guestMode').onchange();
    if(!git)await click('guestGit');
    document.dispatchEvent(new Event('visibilitychange'));await pause(5);
    must(by('guestMode').value===mode&&by('guestGit').checked===git,'keep user selection');
    checkLayout();
    await click('guestAllow');
    const key='mcpEnable'+suffix+(git?'Git':'');
    must(count(key)===1&&window.mock.calls.find(x=>x.action===key).remember,'explicit grant '+key);
    must(seen('indexButton')===(mode!=='edits'),'index visibility');
    if(mode!=='edits'){
     await click('indexButton');
     must(by('indexPercent').textContent==='25 %'&&!count('indexWatch'),'local index');
     await click('indexClose')
    }
    const before=count('mcpCancel');
    window.mock.mcp.reconnecting=true;
    document.dispatchEvent(new Event('visibilitychange'));await pause(5);
    must(by('mcpHeading').dataset.phase==='reconnecting'&&count(key)===1&&count('mcpCancel')===before,'reconnect keeps grant');
    if(git){await click('editorTab');await click('mcpTab')}
    else await click('mcpCancel');
    must(count('mcpCancel')===before+1,'one cancellation');
   }
  }
  await click('mcpListen');await click('mcpPreview');
  must(!by('guestPreview').children.length,'untrusted response text');
  await click('mcpApprove');
  await click('mcpListenChange');await click('mcpDecline');
  await click('mcpListenChange');await click('mcpApplyChange');
  await click('mcpPrepare');
  must(!by('guestPreview').children.length&&count('mcpPrepareSaved')===1,'retained snapshot');
  await click('mcpShare');await click('guestRemember');await click('mcpPrepare');
  must(count('mcpPrepare')===1,'temporary snapshot');
  await click('mcpCancel');await click('mcpForgetFolder');
  must(by('mcpStartEdits').disabled,'forget');
  must(!window.mock.calls.some(call=>'text' in call||'chosen' in call),'never sends path')
 }else{
  must(!count('mcpState')&&seen('mcpButton'),'host controls');
  await click('mcpButton');
  must(by('mcpConfig').textContent.includes('/Launcher with spaces'),'launcher path');
  await click('mcpDone')
 }
 await click('testTab');
 must(by('test').textContent===(platform==='linux'?'Начать тест':'Ждать тест'),'calibration role');
 await click('editorTab');
 must(seen('code')&&!seen('testPanel'),'editor visible');
 await click('updates');await click('releaseAuth');
 must(seen('winToken'),'token input');
 await click('winCancel');await click('releaseClose')
}
app.whenReady().then(async()=>{
 const html=fs.readFileSync(path.join(__dirname,'ui.html'),'utf8');
 const view=new BrowserWindow({width:770,height:555,show:false,webPreferences:{
  contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false
 }});
 for(const [platform,autoStart] of [['darwin'],['win32'],['linux'],['linux','saved'],['linux','delayed']]){
  const args=JSON.stringify([platform,autoStart]);
  const script=html.replace('<script>',()=>'<script>('+mockBridge.toString()+')(...'+args+');');
  await view.loadURL('data:text/html;charset=utf-8;base64,'+Buffer.from(script).toString('base64'));
  await view.webContents.executeJavaScript('('+exercise.toString()+')(...'+args+')');
  console.log('Electron renderer OK',platform,autoStart||'')
 }
 app.exit(0)
}).catch(error=>{console.error(error);app.exit(1)});
