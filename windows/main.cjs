'use strict';
const {app}=require('electron');
const {join}=require('node:path');
const args=process.argv.slice(process.defaultApp?2:1);
const checking=args.includes('--self-test');
const rpc=args[0]==='--mcp';
// Windows GUI applications may have no console. Leave a trace in the isolated
// smoke-test directory and turn startup errors into a failing process exit.
let trace=()=>{};
function failCheck(error){
  trace(error.stack||String(error));
  app.exit(1);
}
if(checking){
  process.on('uncaughtException',failCheck);
  if(process.env.CLIP512_TEST_TRACE==='1'){
    const fs=require('node:fs');
    const fd=fs.openSync(join(process.cwd(),'smoke.log'),'wx');
    trace=line=>fs.writeSync(fd,line+'\n');
  }
  trace('Starting main process');
  setTimeout(()=>failCheck(Error('Windows UI test timed out')),40000).unref();
}
const {clipboard,BrowserWindow,dialog,ipcMain,safeStorage,shell,session}=require('electron');
const {pathToFileURL}=require('node:url');
const {createServices}=require('./services.cjs');
const {createApp,encode,decode}=require('./protocol.cjs');
const {makeStore}=require('./profile.cjs');
const {createUpdates}=require('./updates.cjs');
const {createSessionClient}=require('./mcp-session.cjs');
const {tools,sessionTools,changeTools,sessionChanges}=require('./mcp-tools.cjs');
const {gitTools}=require('./git-tools.cjs');
const {indexTools}=require('./index-tools.cjs');
const {serveMcp}=require('./mcp-server.cjs');
const version=app.getVersion();
const page=join(__dirname,'ui.html');
const pageURL=pathToFileURL(page).href;
const releases='https://github.com/LittleBuster/buffer512/releases/latest';
const board={
  backend:'windows',
  async read(limit=4096){
    const value=clipboard.readText();
    return Buffer.byteLength(value)<=limit?value:'';
  },
  async write(text){clipboard.writeText(text)}
};
let store,services;
const actions=[...tools,...sessionTools,...changeTools,...indexTools,...sessionChanges,...gitTools];
function hostText(s){return s.replace(/\bMac\b/g,'Windows')}
async function server(){
  if(args.slice(1).some(flag=>!['--snapshot-only','--session-edits'].includes(flag)))return app.exit(64);
  const local=createSessionClient(board,{store,...services,snapshotOnly:args.includes('--snapshot-only'),
    sessionEditsOnly:args.includes('--session-edits')});
  const call=async(name,params,signal,report)=>{
    try{
      const answer=await local(name,params,signal,msg=>report(hostText(msg)));
      // Never substitute host names inside actual source files or search hits.
      return sessionTools.some(t=>t.name===name)?hostText(answer):answer;
    }catch(error){throw Error(hostText(error.message))}
  };
  await serveMcp({tools:actions.map(t=>({...t,description:hostText(t.description)})),call,version});
  app.exit(0);
}
async function ui(){
  const view=new BrowserWindow({width:980,height:720,minWidth:770,minHeight:555,
    backgroundColor:'#101317',title:'Буфер 512',icon:join(__dirname,'icon.png'),show:false,autoHideMenuBar:true,
    webPreferences:{preload:join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,
      sandbox:true,webSecurity:true,devTools:false,webviewTag:false,backgroundThrottling:!checking}});
  view.removeMenu();
  const web=view.webContents;
  if(checking){
    trace('Window created');
    web.on('preload-error',(_event,_path,error)=>failCheck(error));
    web.on('render-process-gone',(_event,details)=>failCheck(Error('Renderer exited: '+details.reason)));
  }
  web.setWindowOpenHandler(()=>({action:'deny'}));
  web.on('will-navigate',e=>e.preventDefault());
  session.defaultSession.setPermissionRequestHandler((_wc,_permission,done)=>done(false));
  session.defaultSession.on('will-download',e=>e.preventDefault());
  const updates=createUpdates(version);
  // Same transport role as a Mac talking to a Linux guest.
  const transfer=createApp(board,{platform:'darwin',store});
  let remembered=false;
  if(!checking){
    const token=await services.loadToken().catch(()=>null);
    if(token){remembered=true;void updates({action:'updateLogin',text:token})}
  }
  async function handle({action,seq,text,remember}){
    if(['state','reset','clear','test','send','receive','copy','result','cancel'].includes(action)){
      const answer=await transfer({action,seq,text});
      if(answer.message)answer.message=hostText(answer.message);
      return answer;
    }
    if(action==='mcpLog'||action==='clearMcpLog'){
      if(action==='clearMcpLog')services.clearLog();
      return {seq,entries:services.entries()};
    }
    if(action==='mcpPath'||action==='forgetProject'){
      let forgotten=false;
      if(action==='forgetProject'){
        const {response}=await dialog.showMessageBox(view,{type:'warning',message:'Удалить сохранённый снимок?',
          detail:'Файлы на Ubuntu останутся без изменений.',buttons:['Отмена','Удалить снимок'],defaultId:0,cancelId:0});
        if(response===1){await services.vault.forget();forgotten=true}
      }
      return {seq,path:process.execPath,viewer:'unknown',saved:!!await services.vault.load(),forgotten};
    }
    if(action==='openRelease'){await shell.openExternal(releases);return {seq}}
    if(action==='signout'){
      await updates({action:'updateLogout'});
      await services.forgetToken();
      remembered=false;
    }
    if(action==='authorize'){
      const result=await updates({seq,action:'updateLogin',text});
      if(['current','available','empty'].includes(result.update.status)){
        try{
          if(remember===true)await services.saveToken(text);
          else await services.forgetToken();
          remembered=remember===true;
        }catch{result.nativeNotice='Не удалось изменить сохранённый токен в профиле Windows.'}
      }
      return {...result,remembered};
    }
    if(['updates','updateState','signout'].includes(action))
      return {...await updates({seq,action:action==='updates'?'updates':'updateState'}),remembered};
    return {seq,error:'Неизвестная команда.'};
  }
  ipcMain.handle('clip512:request',async(event,message)=>{
    if(event.sender!==web||event.senderFrame!==web.mainFrame||event.senderFrame.url!==pageURL||
       !message||!Number.isSafeInteger(message.seq)||message.seq<1||typeof message.action!=='string'||
       (message.text!==undefined&&(typeof message.text!=='string'||Buffer.byteLength(message.text)>262144)))
      throw Error('Invalid request');
    try{return await handle(message)}
    catch{return {seq:message.seq,error:'Не удалось выполнить действие.',nativeNotice:'Проверь доступ к профилю Windows.'}}
  });
  await view.loadFile(page);
  if(!checking){view.show();return}
  trace('Page loaded');
  // Exercise the unpacked executable, preload and local UI with a private
  // profile. Do not copy data, open a release URL or query any real project.
  const sample='Тест 512\n'.repeat(400);
  const packet=encode(sample),parts=packet.start.split(' ');
  if(decode(packet.chunks,+parts[4],parts[5])!==sample||actions.length!==50)throw Error('Core self-test failed');
  const ok=await web.executeJavaScript('('+async function(){
    const tab=document.getElementById('mcpTab');
    if(!window.clip512)throw Error('Missing preload bridge');
    if(tab!==document.querySelector('nav button')||tab.getAttribute('aria-pressed')!=='true'||document.getElementById('mcpPanel').hidden)
      throw Error('MCP must open first');
    if(document.getElementById('host').textContent!=='Windows')await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>{observer.disconnect();reject(Error('MCP tab did not load'))},10000);
      const observer=new MutationObserver(()=>{
        if(document.getElementById('host').textContent!=='Windows')return;
        observer.disconnect();
        clearTimeout(timeout);
        resolve();
      });
      observer.observe(document.getElementById('host'),{childList:true,subtree:true,characterData:true});
    });
    const reply=await window.clip512.request({seq:23123,action:'mcpLog'});
    document.getElementById('editorTab').click();
    if(!document.getElementById('mcpPanel').hidden)throw Error('Could not switch to editor');
    tab.click();
    return document.getElementById('host').textContent==='Windows'&&
      !document.getElementById('mcpPanel').hidden&&Array.isArray(reply.entries);
  }+')()');
  if(!ok)throw Error('UI self-test failed');
  trace('UI and MCP log OK');
  app.exit(0);
}
if(checking||rpc)app.disableHardwareAcceleration();
app.on('window-all-closed',()=>{if(!rpc&&!checking)app.quit()});
app.whenReady().then(()=>{
  trace('Electron ready');
  const root=app.getPath('userData');
  store=makeStore('win32',root);
  services=createServices(root,safeStorage);
  return rpc?server():ui();
}).catch(error=>{
  if(checking)return failCheck(error);
  else if(!rpc)dialog.showErrorBox('Буфер 512','Не удалось открыть приложение.');
  app.exit(1);
});
