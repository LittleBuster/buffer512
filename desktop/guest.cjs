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
const guestActions=new Set([...starts,...grants,'mcpChooseFolder','mcpForgetFolder','mcpState','mcpCancel',
  'mcpClearLog','mcpProbe','mcpPreview','mcpApprove','mcpDecline','mcpApplyChange','mcpShare']);

function createGuestApp(board,{store,folders,version,activity}){
  const guest=createSessionGuest(board,{store,version,activity,query:queryProject,prepareChange,
    projectIdentity,createIndex,runGit,runEdit,runMemory});
  const transfer=createApp(board,{platform:'linux',store});
  let savedFolder=folders.load(),folder=savedFolder,remember=false;
  async function handle({seq,action,text,chosen,remember:save}){
    if(!guestActions.has(action)){
      if(guest.busy()&&!['state','result'].includes(action))
        return {...await transfer({action:'state',seq}),error:'Заверши запрос MCP.'};
      return transfer({seq,action,text});
    }
    let notice='';
    if(action==='mcpChooseFolder'||action==='mcpForgetFolder'){
      if(guest.busy())notice='Сначала заверши сессию.';
      else if(action==='mcpForgetFolder'){
        try{
          folders.save('');
          if(folder===savedFolder)folder='';
          savedFolder='';
          notice='Сохранённый путь удалён на Ubuntu.';
        }catch{notice='Не удалось удалить сохранённый путь на Ubuntu.'}
      }else if(chosen){
        if(validFolder(chosen))folder=chosen;
        else notice='Выбери локальную папку с корректным путём.';
      }
      action='mcpState';
    }
    const usesFolder=starts.includes(action);
    if(usesFolder||action==='mcpProbe'){
      const current=await transfer({action:'state'});
      if(['sending','receiving','testing'].includes(current.phase))notice='Сначала заверши передачу в редакторе.';
      if(usesFolder&&!folder)notice='Сначала выбери папку проекта.';
      if(notice)action='mcpState';
    }
    if(action==='mcpCancel')remember=false;
    if(usesFolder&&!guest.busy())remember=action==='mcpPrepareSaved';
    if(grants.includes(action)){
      const current=await guest.handle({seq,action:'mcpState'});
      if(current.mcp.phase!=='confirmEdits')return {...current,folder,savedFolder};
      remember=save===true;
    }
    // The renderer never chooses the root via text, even when it supplies an
    // editor payload or an unexpected property on an MCP action.
    const {mcp}=await guest.handle({seq,action,text:usesFolder?folder:undefined});
    if(remember&&(mcp.phase==='editing'||mcp.phase==='done'&&mcp.saved)){
      try{folders.save(folder);savedFolder=folder}
      catch{notice='Не удалось запомнить папку на Ubuntu.'}
      remember=false;
    }
    if(!guest.busy())remember=false;
    return {seq,mcp,folder,savedFolder,...notice&&{nativeNotice:notice}};
  }
  return {handle,async close(){
    if(guest.busy())await guest.handle({action:'mcpCancel'});
    await transfer({action:'cancel'});
  }};
}
module.exports={createGuestApp,guestActions};
