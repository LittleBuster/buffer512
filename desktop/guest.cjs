'use strict';
const {randomUUID}=require('node:crypto');
const {createApp}=require('../work/protocol.cjs');
const {createSessionGuest}=require('../work/mcp-session.cjs');
const {queryProject}=require('../work/project.cjs');
const {prepareChange,projectIdentity}=require('../work/project-change.cjs');
const {createIndex}=require('../work/project-index.cjs');
const {runGit}=require('../work/git-project.cjs');
const {runEdit}=require('../work/advanced-edits.cjs');
const {runMemory}=require('../work/project-memory.cjs');
const {validFolder,studioView,validStudio}=require('./folder.cjs');
const starts=['mcpListen','mcpListenChange','mcpStartEdits','mcpPrepare','mcpPrepareSaved'];
const grants=['Index','Edits','Both'].flatMap(mode=>['','Git'].map(git=>'mcpEnable'+mode+git));
const guestActions=new Set([...starts,...grants,'mcpChooseFolder','mcpForgetFolder','mcpAddFolder','mcpRemoveFolder','mcpAutoOn','mcpFullAccess','mcpAutoOff','mcpState','mcpCancel',
  'mcpClearLog','mcpProbe','mcpPreview','mcpApprove','mcpDecline','mcpApplyChange','mcpShare']);

function createGuestApp(board,{store,folders,version,activity,timing}){
  const guest=createSessionGuest(board,{store,version,activity,timing,query:queryProject,prepareChange,
    projectIdentity,createIndex,runGit,runEdit,runMemory,studioFolders,studioSelect});
  const transfer=createApp(board,{platform:'linux',store});
  const saved=folders.read();
  let savedFolder=saved?.path||'',folder=savedFolder,auto=saved?.auto,remember=false;
  let studio=saved?.studio;
  function configure(next){
    // Publish the new choice only after the private, atomic write succeeds.
    folders.saveStudio(next);
    studio=next;
    const item=studio.folders.find(row=>row.id===studio.active);
    savedFolder=folder=item.path;
    auto={rootId:item.rootId,git:item.git};
  }
  function enableStudio(policy){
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
  async function studioSelect(id,signal){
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
  async function editFolders(action,chosen,git,folderId){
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
  async function handle({seq,action,text,chosen,remember:save,git,folderId}){
    await startup;
    if(!guestActions.has(action)){
      if(guest.busy()&&!['state','result'].includes(action))
        return {...await transfer({action:'state',seq}),error:'Заверши запрос MCP.'};
      return transfer({seq,action,text});
    }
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
            else if(full&&!auto.git){
              configure({...studio,folders:studio.folders.map(item=>
                item.id===studio.active?{...item,git:true}:item)});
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
      if(current.mcp.phase!=='confirmEdits')return {...current,...settings()};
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
    return {seq,mcp,...settings(),...notice&&{nativeNotice:notice}};
  }
  return {handle,async close(){
    await startup;
    if(guest.busy())await guest.handle({action:'mcpCancel'});
    await transfer({action:'cancel'});
  }};
}
module.exports={createGuestApp,guestActions};
