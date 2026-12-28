'use strict';
const {createApp}=require('../work/protocol.cjs');
const {createSessionGuest}=require('../work/mcp-session.cjs');
const {queryProject}=require('../work/project.cjs');
const {prepareChange,projectIdentity}=require('../work/project-change.cjs');
const {createIndex}=require('../work/project-index.cjs');
const {runGit}=require('../work/git-project.cjs');
const {runEdit}=require('../work/advanced-edits.cjs');
const {runMemory}=require('../work/project-memory.cjs');
const {validFolder}=require('./folder.cjs');
const starts=['mcpListen','mcpListenChange','mcpStartEdits','mcpPrepare','mcpPrepareSaved'];
const grants=['Index','Edits','Both'].flatMap(mode=>['','Git'].map(git=>'mcpEnable'+mode+git));
const guestActions=new Set([...starts,...grants,'mcpChooseFolder','mcpForgetFolder','mcpAutoOn','mcpAutoOff','mcpState','mcpCancel',
  'mcpClearLog','mcpProbe','mcpPreview','mcpApprove','mcpDecline','mcpApplyChange','mcpShare']);

function createGuestApp(board,{store,folders,version,activity,timing}){
  const guest=createSessionGuest(board,{store,version,activity,timing,query:queryProject,prepareChange,
    projectIdentity,createIndex,runGit,runEdit,runMemory});
  const transfer=createApp(board,{platform:'linux',store});
  const saved=folders.read();
  let savedFolder=saved?.path||'',folder=savedFolder,auto=saved?.auto,remember=false;
  const startAuto=()=>guest.handle({action:'mcpStartEdits',text:folder,auto});
  // Start in the worker, independently of renderer polls and window visibility.
  const startup=auto?startAuto():null;
  function settings(){
    return {folder,savedFolder,autoEnabled:!!auto,autoGit:!!auto?.git};
  }
  async function handle({seq,action,text,chosen,remember:save,git}){
    await startup;
    if(!guestActions.has(action)){
      if(guest.busy()&&!['state','result'].includes(action))
        return {...await transfer({action:'state',seq}),error:'Заверши запрос MCP.'};
      return transfer({seq,action,text});
    }
    let notice='';
    if(action==='mcpAutoOff'){
      if(auto){
        await guest.handle({action:'mcpCancel'});
        try{folders.save(folder);auto=undefined}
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
          auto=undefined;
          notice='Сохранённый путь удалён на Ubuntu.';
        }catch{notice='Не удалось удалить сохранённый путь на Ubuntu.'}
      }else if(chosen){
        if(!validFolder(chosen))notice='Выбери локальную папку с корректным путём.';
        else{
          try{
            if(auto&&chosen!==folder){folders.save('');auto=undefined;savedFolder=''}
            folder=chosen;
          }catch{notice='Не удалось отключить автоприём для прежней папки.'}
        }
      }
      action='mcpState';
    }
    const usesFolder=starts.includes(action)||action==='mcpAutoOn';
    if(usesFolder||action==='mcpProbe'){
      const current=await transfer({action:'state'});
      if(['sending','receiving','testing'].includes(current.phase))notice='Сначала заверши передачу в редакторе.';
      if(usesFolder&&!folder)notice='Сначала выбери папку проекта.';
      if(notice)action='mcpState';
    }
    if(action==='mcpAutoOn'){
      if(!guest.busy()){
        try{
          const rootId=await projectIdentity(folder);
          if(auto&&auto.rootId!==rootId)notice='Папка изменилась. Отключи автоприём и выбери проект заново.';
          else{
            const policy=auto||{rootId,git:git===true};
            folders.save(folder,policy);
            savedFolder=folder;
            auto=policy;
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
      try{folders.save(folder,auto);savedFolder=folder}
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
