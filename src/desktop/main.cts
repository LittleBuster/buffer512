import type {UiRequest,UiReply,ReleaseReply} from '../shared/ui-types';
import {logDirectory} from '../shared/exchange-log.cjs';
import {readExchangeLog} from '../shared/read-exchange-log.cjs';
import {observeExchange} from './exchange-status.cjs';
import {verify} from './self-test.cjs';
import {app,BrowserWindow,clipboard,dialog,ipcMain,Menu,safeStorage,shell} from 'electron';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import * as fs from 'node:fs';
import {makeStore} from '../transport/profile.cjs';
import {createApp} from '../transport/protocol.cjs';
import {createUpdates} from './updates.cjs';
import {createServices} from './services.cjs';
import {makeBoard} from './clipboard.cjs';
import {hostText,serveHost} from './host.cjs';
import {createWorker} from './worker-client.cjs';
import {isAction,isEditorRequest,isGuestRequest,isUiRequest} from './ui-request.cjs';

interface WindowOptions {
  root:string;home:string;
  board:ReturnType<typeof makeBoard>;
  services:ReturnType<typeof createServices>;
  store:ReturnType<typeof makeStore>;
}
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
const version=app.isPackaged?app.getVersion():fs.readFileSync(join(__dirname,'../../VERSION'),'utf8').trim();
const page=join(__dirname,'../renderer/ui.html');
const pageURL=pathToFileURL(page).href;
const releases='https://github.com/LittleBuster/buffer512/releases/latest';
const log=(message:string)=>{
  if(!checking)return;
  console.log(message);
  if(process.env.CLIP512_TEST_TRACE==='1')fs.appendFileSync('smoke.log',message+'\n');
};
function fatal(error:unknown){
  if(checking)log(error instanceof Error?error.stack||error.message:String(error));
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

async function openWindow({root,home,board,services,store}:WindowOptions){
  const view=new BrowserWindow({width:980,height:740,minWidth:770,minHeight:555,
    title:'Buffer512',show:false,backgroundColor:'#101317',autoHideMenuBar:true,
    icon:join(__dirname,'../../assets/clip512.png'),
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
  const status=observeExchange(services.onError);
  const local=(event:Electron.IpcMainEvent|Electron.IpcMainInvokeEvent)=>
    event.sender===web&&event.senderFrame===web.mainFrame&&event.senderFrame.url===pageURL;
  const bridgeError=(event:Electron.IpcMainEvent,action:unknown)=>{
    if(local(event)&&isAction(action))status.failed(action,'IPC');
  };
  ipcMain.on('clip512:bridge-error',bridgeError);
  const project=guest?createWorker(board,{home,version,logRoot:root,config:checking?root:undefined},error=>{
    services.onError({source:'ui',action:'worker',cause:error});
    fatal(error);
  }):null;
  const transfer=guest?null:createApp(board,{platform:'darwin',store,onError:services.onError});
  const updates=createUpdates(version);
  let remembered=false,closing=false,closed=false;
  view.on('close',event=>{
    if(closed)return;
    event.preventDefault();
    if(closing)return;
    closing=true;
    ipcMain.removeHandler('clip512:request');
    ipcMain.removeListener('clip512:bridge-error',bridgeError);
    if('vault' in services)services.indexMonitor.watch(false);
    const cleanup=project?project.close():transfer!({action:'cancel'});
    cleanup.catch(()=>{}).finally(()=>{
      closed=true;
      if(!view.isDestroyed())view.destroy();
    });
  });
  async function handle(message:UiRequest):Promise<UiReply>{
    const {action,seq}=message;
    if(project&&(isGuestRequest(message)||isEditorRequest(message))){
      let chosen;
      if((action==='mcpChooseFolder'||action==='mcpAddFolder')&&!checking){
        const adding=action==='mcpAddFolder';
        const selected=await dialog.showOpenDialog(view,{
          title:adding?'Разрешить доступ к проекту из Studio':'Выбери папку проекта',
          buttonLabel:adding?(message.git?'Добавить с Git':'Добавить без Git'):'Выбрать папку',
          properties:['openDirectory']});
        if(!selected.canceled)chosen=selected.filePaths[0];
      }
      return project.handle({...message,chosen});
    }
    if('vault' in services){
      if(transfer&&isEditorRequest(message)){
        const {error,...result}=await transfer(message);
        if(result.message)result.message=hostText(result.message,platform);
        return (error===undefined?{...result,seq}:{...result,seq,error}) satisfies UiReply<typeof message.action>;
      }
      if(action==='indexWatch')
        return {seq,indexStatus:services.indexMonitor.watch(message.watch)} satisfies UiReply<typeof action>;
      if(action==='mcpLog'||action==='clearMcpLog'){
        if(action==='clearMcpLog')services.clearLog();
        return {seq,entries:services.entries()} satisfies UiReply<typeof action>;
      }
      if(action==='mcpPath'||action==='forgetProject'){
        let forgotten=false;
        if(action==='forgetProject'&&!checking){
          const {response}=await dialog.showMessageBox(view,{type:'warning',message:'Удалить сохранённый снимок?',
            detail:'Файлы на Ubuntu останутся без изменений.',buttons:['Отмена','Удалить снимок'],defaultId:0,cancelId:0});
          if(response===1){await services.vault.forget();forgotten=true}
        }
        return {seq,path:process.execPath,viewer:await services.viewer(),saved:services.vault.exists(),forgotten} satisfies UiReply<typeof action>;
      }
    }
    if(action==='readErrorLog'){
      try{return {seq,...await readExchangeLog(root)} satisfies UiReply<typeof action>}
      catch{return {seq,error:'Не удалось прочитать журнал ошибок. Проверь доступ к папке данных Buffer512.'}}
    }
    if(action==='openErrorLog'){
      const opened=!checking&&(await shell.openPath(logDirectory(root)))==='';
      return {seq,opened} satisfies UiReply<typeof action>;
    }
    if(action==='openRelease'&&!checking){
      await shell.openExternal(releases);
      return {seq} satisfies UiReply<typeof action>;
    }
    if(action==='signout'){
      const {update}=await updates({action:'updateLogout'});
      try{
        await services.forgetToken();
        remembered=false;
      }catch{
        return {seq,update,remembered,nativeNotice:'Не удалось удалить сохранённый вход. Повтори выход из GitHub.'} satisfies UiReply<typeof action>;
      }
      return {seq,update,remembered} satisfies UiReply<typeof action>;
    }
    if(action==='authorize'&&!checking){
      const {text,remember}=message;
      const {update}=await updates({seq,action:'updateLogin',text});
      const result:ReleaseReply={update,remembered};
      if(['current','available','empty'].includes(update.status)){
        try{
          if(remember)await services.saveToken(text);
          else await services.forgetToken();
          remembered=result.remembered=remember;
        }catch{result.nativeNotice='Не удалось изменить сохранённый вход. Проверь доступ к защищённому хранилищу.'}
      }
      return {seq,...result} satisfies UiReply<typeof action>;
    }
    if(action==='updates'||action==='updateState'){
      const {update}=await updates({seq,action});
      return {seq,update,remembered} satisfies UiReply<typeof action>;
    }
    return {seq,error:'Неизвестная команда.'};
  }
  ipcMain.handle('clip512:request',async(event,message:unknown):Promise<UiReply>=>{
    if(!local(event)||!isUiRequest(message))throw Error('Invalid request');
    try{
      const reply=await handle(message);
      status.receive(message.action,reply);
      return reply;
    }catch(cause){
      status.failed(message.action,cause);
      return {seq:message.seq,error:'Не удалось выполнить действие.',nativeNotice:'Проверь доступ к папке данных приложения.'};
    }
  });
  if(!checking){
    const token=await services.loadToken().catch(()=>null);
    if(token){remembered=true;void updates({action:'updateLogin',text:token})}
  }
  await view.loadFile(page);
  if(!checking){view.show();return}
  await verify(web,platform,app.isPackaged);
  log('UI and MCP log OK');
  view.close();
}

app.on('window-all-closed',()=>{if(!rpc)app.quit()});
app.whenReady().then(async()=>{
  const root=app.getPath('userData');
  const home=checking?root:app.getPath('home');
  const store=makeStore(platform,platform==='win32'?root:home);
  const services=createServices(root,safeStorage,platform,{version,...checking?{home,runMac:async()=>null}:{}});
  const board=makeBoard(checking?{readText:()=>'',writeText:()=>{throw Error('Clipboard disabled')}}:clipboard,platform);
  if(!rpc)return openWindow({root,home,board,services,store});
  const flags=args.slice(1);
  if(!('vault' in services)||flags.some(flag=>!['--snapshot-only','--session-edits'].includes(flag)))return app.exit(64);
  await serveHost({board,store,services,version,platform,flags});
  app.exit(0);
}).catch(fatal);
