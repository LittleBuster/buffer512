'use strict';
const {app,BrowserWindow,clipboard,dialog,ipcMain,Menu,safeStorage,shell}=require('electron');
const {join}=require('node:path');
const {pathToFileURL}=require('node:url');
const fs=require('node:fs');
const {makeStore}=require('../work/profile.cjs');
const {createApp,LIMIT}=require('../work/protocol.cjs');
const {createUpdates}=require('../work/updates.cjs');
const {createServices}=require('./services.cjs');
const {makeBoard}=require('./clipboard.cjs');
const {hostText,serveHost}=require('./host.cjs');
const {createWorker}=require('./worker-client.cjs');
const {guestActions}=require('./guest.cjs');
const args=process.argv.slice(process.defaultApp?2:1);
const rpc=args[0]==='--mcp';
const checking=!rpc&&args.includes('--self-test');
const testGuest=checking&&args.includes('--test-guest');
const platform=testGuest?'linux':process.platform;
const guest=platform==='linux';
// Windows portable releases kept the profile, journal and saved snapshot in
// Electron's old product directory. Reuse it in place only on existing installs.
if(process.platform==='win32'&&!checking){
  const previous=join(app.getPath('appData'),'Буфер 512');
  if(fs.lstatSync(previous,{throwIfNoEntry:false})?.isDirectory()&&!fs.existsSync(app.getPath('userData')))
    app.setPath('userData',previous);
}
const version=app.isPackaged?app.getVersion():fs.readFileSync(join(__dirname,'../VERSION'),'utf8').trim();
const page=join(__dirname,'../work/ui.html');
const pageURL=pathToFileURL(page).href;
const editorActions=new Set(['state','reset','clear','test','send','receive','copy','result','cancel']);
const releases='https://github.com/LittleBuster/buffer512/releases/latest';
const log=message=>{
  if(!checking)return;
  console.log(message);
  if(process.env.CLIP512_TEST_TRACE==='1')fs.appendFileSync('smoke.log',message+'\n');
};
function fatal(error){
  if(checking)log(error.stack||String(error));
  else if(!rpc)dialog.showErrorBox('Buffer512','Не удалось запустить приложение или открыть профиль.');
  app.exit(1);
}
if(checking||rpc){
  app.disableHardwareAcceleration();
  app.dock?.hide();
  // GUI and multiple stdio servers can coexist. Only app-owned settings
  // and the local MCP journal may be shared, never Chromium cache locks.
  const tmp=fs.mkdtempSync(join(app.getPath('temp'),'clip512-'));
  if(checking)app.setPath('userData',tmp);
  app.setPath('sessionData',tmp);
  app.on('quit',()=>{try{fs.rmSync(tmp,{force:true,recursive:true})}catch{}});
}
if(checking){
  process.on('uncaughtException',fatal);
  setTimeout(()=>fatal(Error('UI test timed out')),65000).unref();
}

async function openWindow({root,home,board,services,store}){
  const view=new BrowserWindow({width:980,height:740,minWidth:770,minHeight:555,
    title:'Buffer512',show:false,backgroundColor:'#101317',autoHideMenuBar:true,
    icon:join(__dirname,'../assets/clip512.png'),
    webPreferences:{preload:join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,
      sandbox:true,webSecurity:true,devTools:false,webviewTag:false,backgroundThrottling:!checking,
      additionalArguments:testGuest?['--clip512-self-test-guest']:[]}});
  if(process.platform==='darwin'){
    Menu.setApplicationMenu(Menu.buildFromTemplate([{role:'appMenu'},{role:'editMenu'},{role:'windowMenu'}]));
  }else view.removeMenu();
  const web=view.webContents;
  web.setWindowOpenHandler(()=>({action:'deny'}));
  web.on('will-navigate',event=>event.preventDefault());
  web.session.setPermissionRequestHandler((_wc,_permission,done)=>done(false));
  web.session.on('will-download',event=>event.preventDefault());
  web.on('preload-error',(_event,_path,error)=>fatal(error));
  web.on('render-process-gone',(_event,details)=>{
    if(checking)fatal(Error('Renderer exited: '+details.reason));
    else view.close();
  });
  const project=guest?createWorker(board,{home,version,config:checking?root:undefined},fatal):null;
  const transfer=guest?null:createApp(board,{platform:'darwin',store});
  const updates=createUpdates(version);
  let remembered=false,closing=false,closed=false;
  view.on('close',event=>{
    if(closed)return;
    event.preventDefault();
    if(closing)return;
    closing=true;
    ipcMain.removeHandler('clip512:request');
    services.indexMonitor?.watch(false);
    const cleanup=guest?project.close():transfer({action:'cancel'});
    cleanup.catch(()=>{}).finally(()=>{
      closed=true;
      if(!view.isDestroyed())view.destroy();
    });
  });
  async function handle({action,seq,text,remember,watch,git,folderId}){
    if(guest&&(guestActions.has(action)||editorActions.has(action))){
      let chosen;
      if((action==='mcpChooseFolder'||action==='mcpAddFolder')&&!checking){
        const adding=action==='mcpAddFolder';
        const selected=await dialog.showOpenDialog(view,{
          title:adding?'Разрешить доступ к проекту из Studio':'Выбери папку проекта',
          buttonLabel:adding?(git===true?'Добавить с Git':'Добавить без Git'):'Выбрать папку',
          properties:['openDirectory']});
        if(!selected.canceled)chosen=selected.filePaths[0];
      }
      const id=typeof folderId==='string'&&folderId.length===36?folderId:undefined;
      return project.handle({seq,action,chosen,folderId:id,remember:remember===true,git:git===true,text:editorActions.has(action)?text:undefined});
    }
    if(!guest){
      if(editorActions.has(action)){
        const result=await transfer({action,seq,text});
        if(result.message)result.message=hostText(result.message,platform);
        return result;
      }
      if(action==='indexWatch')return {seq,indexStatus:services.indexMonitor.watch(watch===true)};
      if(action==='mcpLog'||action==='clearMcpLog'){
        if(action==='clearMcpLog')services.clearLog();
        return {seq,entries:services.entries()};
      }
      if(action==='mcpPath'||action==='forgetProject'){
        let forgotten=false;
        if(action==='forgetProject'&&!checking){
          const {response}=await dialog.showMessageBox(view,{type:'warning',message:'Удалить сохранённый снимок?',
            detail:'Файлы на Ubuntu останутся без изменений.',buttons:['Отмена','Удалить снимок'],defaultId:0,cancelId:0});
          if(response===1){await services.vault.forget();forgotten=true}
        }
        return {seq,path:process.execPath,viewer:await services.viewer(),saved:services.vault.exists(),forgotten};
      }
    }
    if(action==='openRelease'&&!checking){await shell.openExternal(releases);return {seq}}
    if(action==='signout'){
      await updates({action:'updateLogout'});
      remembered=false;
      await services.forgetToken();
    }
    if(action==='authorize'&&!checking){
      const result=await updates({seq,action:'updateLogin',text});
      if(['current','available','empty'].includes(result.update.status)){
        try{
          if(remember===true)await services.saveToken(text);
          else await services.forgetToken();
          remembered=remember===true;
        }catch{result.nativeNotice='Не удалось изменить сохранённый вход. Проверь доступ к защищённому хранилищу.'}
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
       (message.text!==undefined&&(typeof message.text!=='string'||Buffer.byteLength(message.text)>LIMIT)))
      throw Error('Invalid request');
    try{return await handle(message)}
    catch{return {seq:message.seq,error:'Не удалось выполнить действие.',nativeNotice:'Проверь доступ к папке данных приложения.'}}
  });
  if(!checking){
    const token=await services.loadToken().catch(()=>null);
    if(token){remembered=true;void updates({action:'updateLogin',text:token})}
  }
  await view.loadFile(page);
  if(!checking){view.show();return}
  await require('./self-test.cjs').verify(web,platform,app.isPackaged);
  log('UI and MCP log OK');
  view.close();
}

app.on('window-all-closed',()=>{if(!rpc)app.quit()});
app.whenReady().then(async()=>{
  const root=app.getPath('userData');
  const home=checking?root:app.getPath('home');
  const store=makeStore(platform,platform==='win32'?root:home);
  const services=createServices(root,safeStorage,platform,checking?{home,runMac:async()=>null}:{});
  const board=makeBoard(checking?{readText:()=>'',writeText:()=>{throw Error('Clipboard disabled')}}:clipboard,platform);
  if(!rpc)return openWindow({root,home,board,services,store});
  const flags=args.slice(1);
  if(guest||flags.some(flag=>!['--snapshot-only','--session-edits'].includes(flag)))return app.exit(64);
  await serveHost({board,store,services,version,platform,flags});
  app.exit(0);
}).catch(fatal);
