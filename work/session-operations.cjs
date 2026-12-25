'use strict';
const {isGit}=require('./git-tools.cjs');
const {isAdvancedEdit}=require('./edit-tools.cjs');
const {isMemory}=require('./memory-tools.cjs');
const {indexRead,changesTree,summaryFor}=require('./dev-tools.cjs');
const {runBatch}=require('./session-transfer.cjs');

const safeMessages=new Set(['GitError','MemoryError','EditError','AnalysisError']);
function operationError(name,e){
  if(e instanceof Error&&safeMessages.has(e.constructor.name))return e.message;
  if(isGit(name))return 'Проверь репозиторий и журнал Ubuntu.';
  if(isMemory(name))return 'Проверь каталог памяти проекта и доступ к нему на Ubuntu.';
  if(isAdvancedEdit(name))return 'Проверь состояние файлов и журнал Ubuntu перед повтором.';
  return 'Проверь индекс, путь к исходнику и журнал Ubuntu.';
}

function createOperations({activity,projectIdentity,runGit,runMemory,runEdit}){
  async function execute(ctx,name,args){
    const options={rootId:ctx.rootId,signal:ctx.signal};
    ctx.signal.throwIfAborted();
    if(indexRead(name))return ctx.index.query(name,args);
    if(isMemory(name))return runMemory(ctx.root,name,args,options);
    if(isGit(name)){
      if(!runGit||await projectIdentity(ctx.root)!==ctx.rootId)throw Error('Репозиторий недоступен.');
      ctx.signal.throwIfAborted();
      try{return await runGit(ctx.root,name,args,options)}
      finally{
        // A failed checkout or rebase may already have written conflict markers.
        if(!ctx.signal.aborted&&changesTree.has(name))ctx.index?.invalidate();
      }
    }
    if(isAdvancedEdit(name)){
      if(!runEdit||await projectIdentity(ctx.root)!==ctx.rootId)throw Error('Недоступная папка.');
      ctx.signal.throwIfAborted();
      let paths;
      try{
        const {changedPaths,...answer}=await runEdit(ctx.root,name,args,options);
        paths=changedPaths;
        return answer;
      }finally{
        if(!ctx.signal.aborted&&(!paths||paths.length))ctx.index?.invalidate(paths||undefined);
      }
    }
    if(name==='batch_query'){
      return runBatch(args.requests,async (child,params)=>{
        const event=activity.begin(summaryFor(child,params));
        try{
          const result=await execute(ctx,child,params);
          ctx.signal.throwIfAborted();
          event.finish();
          return {name:child,ok:true,result};
        }catch(e){
          event.finish(ctx.signal.aborted?'cancelled':'error');
          return {name:child,ok:false,error:operationError(child,e)};
        }
      },ctx.signal);
    }
    throw Error('Неизвестный запрос.');
  }
  return execute;
}
module.exports={createOperations,operationError};
