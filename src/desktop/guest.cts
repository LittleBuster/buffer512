import type {Board,Timing,ProfileStore} from '../transport/transport.cjs';
import {createActivity,type Activity} from '../mcp/mcp-activity.cjs';
import type {ErrorSink} from '../shared/exchange-log.cjs';
import type {Panel} from '../mcp/mcp-types.cjs';
import {guestActions} from './ui-request.cjs';
import type {Grant,Studio,folderStore} from './folder.cjs';
import type {UiRequest,UiReply,GuestAction,GuestState,EditorAction} from '../shared/ui-types';
import {randomUUID} from 'node:crypto';
import {createApp} from '../transport/protocol.cjs';
import {createSessionGuest} from '../mcp/mcp-session.cjs';
import {queryProject} from '../project/project.cjs';
import {prepareChange,projectIdentity} from '../edits/project-change.cjs';
import {createIndex} from '../project/project-index.cjs';
import {runGit} from '../git/git-project.cjs';
import {runEdit} from '../edits/advanced-edits.cjs';
import {runMemory} from '../project/project-memory.cjs';
import {validFolder,studioView,validStudio} from './folder.cjs';

interface GuestOptions {
  store:ProfileStore;
  folders:ReturnType<typeof folderStore>;
  version:string;
  activity?:Activity;
  onError?:ErrorSink;
  timing?:Timing;
}
export type GuestRequest=UiRequest<GuestAction|EditorAction> & {chosen?:string};
export type ProjectReply=UiReply<GuestAction|EditorAction>;

function guestState(panel:Panel & Pick<GuestState,'log'>):GuestState{
  const {phase,mode,git}=panel;
  if(phase!=='editing')return {...panel,phase};
  if(!mode||typeof git!=='boolean')throw Error('Не удалось определить права сессии MCP.');
  return {...panel,phase,mode,git};
}
const starts=['mcpListen','mcpListenChange','mcpStartEdits','mcpPrepare','mcpPrepareSaved'];
const grants=['Index','Edits','Both'].flatMap(mode=>['','Git'].map(git=>'mcpEnable'+mode+git));

function createGuestApp(board:Board,{store,folders,version,onError,activity=createActivity(undefined,{onError}),timing}:GuestOptions){
  const guest=createSessionGuest(board,{store,version,activity,timing,query:queryProject,prepareChange,
    projectIdentity,createIndex:(root,options)=>createIndex(root,{...options,onError}),runGit,runEdit,runMemory,studioFolders,studioSelect});
  const transfer=createApp(board,{platform:'linux',store,onError});
  const saved=folders.read();
  let savedFolder=saved?.path||'',folder=savedFolder,auto=saved?.auto,remember=false;
  let studio=saved?.studio;
  function configure(next:Studio){
    // Publish the new choice only after the private, atomic write succeeds.
    folders.saveStudio(next);
    studio=next;
    const item=next.folders.find(row=>row.id===next.active)!;
    savedFolder=folder=item.path;
    auto={rootId:item.rootId,git:item.git};
  }
  function enableStudio(policy:Grant){
    const id=randomUUID();
    configure({active:id,folders:[{id,path:folder,...policy}]});
  }
  // Upgrade a v1 grant once. A plain remembered path never becomes an auto grant.
  if(auto&&!studio){
    try{enableStudio(auto)}catch{/* Keep the original single-folder grant if storage is read-only. */}
  }
  async function studioFolders(){
    if(!auto||!studio)throw Error('Список папок Studio недоступен.');
    return studioView(studio);
  }
  async function studioSelect(id:string,signal:AbortSignal){
    signal.throwIfAborted();
    const item=studio?.folders.find(row=>row.id===id);
    if(!auto||!item)throw Error('Нет доступа к этой папке в Buffer512.');
    const rootId=await projectIdentity(item.path);
    // A local revocation or cancellation may have arrived while opening the directory.
    signal.throwIfAborted();
    if(!studio?.folders.includes(item)||rootId!==item.rootId)
      throw Error('Папка изменилась или доступ отозван. Проверь папки Studio на Ubuntu.');
    if(studio.active!==id)configure({...studio,active:id});
    return {root:folder,auto};
  }
  async function editFolders(action:string,chosen?:string,git?:boolean,folderId?:string){
    if(!auto||!studio)return 'Сначала включи автоприём MCP.';
    if(action==='mcpRemoveFolder'){
      if(folderId===studio.active)return 'Сначала переключись на другой проект в Studio.';
      const remaining=studio.folders.filter(row=>row.id!==folderId);
      if(remaining.length===studio.folders.length)return 'Папка не найдена.';
      configure({...studio,folders:remaining});
    }else if(chosen){
      if(!validFolder(chosen))return 'Выбери локальную папку с корректным путём.';
      const rootId=await projectIdentity(chosen);
      if(!studio)return 'Автоприём отключён.';
      if(studio.folders.some(row=>row.path===chosen||row.rootId===rootId))return 'Эта папка уже в списке.';
      const entry={id:randomUUID(),path:chosen,rootId,git:git===true};
      const next={...studio,folders:[...studio.folders,entry]};
      if(!validStudio(next))return 'Список папок заполнен. Убери одну из папок и попробуй снова.';
      configure(next);
    }
    return '';
  }
  const startAuto=()=>guest.handle({action:'mcpStartEdits',text:folder,auto});
  // Start in the worker, independently of renderer polls and window visibility.
  const startup=auto?startAuto():null;
  function settings(){
    return {folder,savedFolder,autoEnabled:!!auto,autoGit:!!auto?.git,...studio&&{studio:studioView(studio)}};
  }
  async function handle({seq,action,text,chosen,remember:save,git,folderId}:GuestRequest):Promise<ProjectReply>{
    await startup;
    if(!guestActions.has(action)){
      if(guest.busy()&&!['state','result'].includes(action)){
        const error='Заверши запрос MCP.';
        onError?.({source:'transfer',action,cause:error});
        return {...await transfer({action:'state',seq}),seq,error};
      }
      const {error,...result}=await transfer({seq,action,text});
      return error===undefined?{...result,seq}:{...result,seq,error};
    }
    const command=action;
    let notice='';
    if(action==='mcpAddFolder'||action==='mcpRemoveFolder'){
      try{notice=await editFolders(action,chosen,git,folderId)}
      catch{notice='Не удалось обновить список папок Studio. Проверь путь и права доступа.'}
      action='mcpState';
    }
    if(action==='mcpAutoOff'){
      if(auto){
        await guest.handle({action:'mcpCancel'});
        try{folders.save(folder);auto=studio=undefined}
        catch{notice='Поиск остановлен. Не удалось отключить автоприём при следующем запуске.'}
      }
      action='mcpState';
    }
    if(action==='mcpChooseFolder'||action==='mcpForgetFolder'){
      if(guest.busy())notice='Сначала заверши сессию.';
      else if(action==='mcpForgetFolder'){
        try{
          folders.save('');
          if(folder===savedFolder)folder='';
          savedFolder='';
          auto=studio=undefined;
          notice='Сохранённый путь удалён на Ubuntu.';
        }catch{notice='Не удалось удалить сохранённый путь на Ubuntu.'}
      }else if(chosen){
        if(!validFolder(chosen))notice='Выбери локальную папку с корректным путём.';
        else{
          try{
            if(auto&&chosen!==folder){folders.save('');auto=studio=undefined;savedFolder=''}
            folder=chosen;
          }catch{notice='Не удалось отключить автоприём для прежней папки.'}
        }
      }
      action='mcpState';
    }
    const full=action==='mcpFullAccess';
    const usesFolder=starts.includes(action)||action==='mcpAutoOn'||full;
    if(usesFolder||action==='mcpProbe'){
      const current=await transfer({action:'state'});
      if(['sending','receiving','testing'].includes(current.phase))notice='Сначала заверши передачу в редакторе.';
      if(usesFolder&&!folder)notice='Сначала выбери папку проекта.';
      if(notice)action='mcpState';
    }
    if(action==='mcpAutoOn'||action==='mcpFullAccess'){
      if(!guest.busy()){
        try{
          const rootId=await projectIdentity(folder);
          if(auto&&auto.rootId!==rootId)notice='Папка изменилась. Отключи автоприём и выбери проект заново.';
          else{
            // Full access is a local choice for the displayed folder only.
            // Keep Studio IDs and other projects' permissions unchanged.
            if(!studio)enableStudio({rootId,git:full||(auto?.git??(git===true))});
            else if(full&&!auto?.git){
              configure({...studio,folders:studio.folders.map(item=>
                item.id===studio!.active?{...item,git:true}:item)});
            }
            remember=false;
            await startAuto();
          }
        }catch{notice='Не удалось включить автоприём. Проверь папку проекта и доступ к настройкам.'}
      }
      action='mcpState';
    }
    if(action==='mcpCancel')remember=false;
    if(usesFolder&&!guest.busy())remember=action==='mcpPrepareSaved';
    if(grants.includes(action)){
      const current=await guest.handle({seq,action:'mcpState'});
      if(current.mcp.phase!=='confirmEdits')return {seq,mcp:guestState(current.mcp),...settings()};
      remember=save===true;
    }
    // The renderer never chooses the root via text, even when it supplies an
    // editor payload or an unexpected property on an MCP action.
    const {mcp}=await guest.handle({seq,action,text:usesFolder?folder:undefined});
    if(remember&&(mcp.phase==='editing'||mcp.phase==='done'&&mcp.saved)){
      try{if(!studio)folders.save(folder,auto);savedFolder=folder}
      catch{notice='Не удалось запомнить папку на Ubuntu.'}
      remember=false;
    }
    if(!guest.busy())remember=false;
    if(notice&&notice!=='Сохранённый путь удалён на Ubuntu.')onError?.({source:'ui',action:command,cause:notice});
    return {seq,mcp:guestState(mcp),...settings(),...notice&&{nativeNotice:notice}};
  }
  return {handle,async close(){
    await startup;
    if(guest.busy())await guest.handle({action:'mcpCancel'});
    await transfer({action:'cancel'});
  }};
}
export {createGuestApp,guestActions};
