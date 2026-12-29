import type {ActiveGuestOptions,Args,BatchItem,ProjectAccess} from './mcp-types.cjs';
import {isGit} from '../git/git-tools.cjs';
import {isAdvancedEdit} from '../edits/edit-tools.cjs';
import {isMemory} from '../project/memory-tools.cjs';
import {indexRead,changesTree,summaryFor} from './dev-tools.cjs';
import {runBatch} from './session-transfer.cjs';

type OperationContext=Pick<ProjectAccess,'index'> & {root:string;rootId:string;signal:AbortSignal};

// Controlled index messages (invalid ranges, expired baselines, etc.)
// are returned as data by the index API. Promote them before caching a
// successful receipt or marking an individual batch row as successful.
class IndexQueryError extends Error {}

const safeMessages=new Set(['GitError','MemoryError','EditError','AnalysisError','RegexError','ChangeError']);
function operationError(name:string,e:unknown){
  if(e instanceof Error&&safeMessages.has(e.constructor.name))return e.message;
  if(isGit(name))return 'Проверь репозиторий и журнал Ubuntu.';
  if(isMemory(name))return 'Проверь каталог памяти проекта и доступ к нему на Ubuntu.';
  if(isAdvancedEdit(name))return 'Проверь состояние файлов и журнал Ubuntu перед повтором.';
  return 'Проверь индекс, путь к исходнику и журнал Ubuntu.';
}

// Keep error codes stable and never expose filesystem exceptions (which
// include absolute paths) to the caller.
function operationFailure(name:string,e:unknown){
  if(e instanceof IndexQueryError)return {code:'query_failed',error:e.message};
  const error=operationError(name,e);
  if(name==='file_info'||name==='read_source'||name==='read_ranges'){
    const reason=e instanceof Error&&'code' in e?e.code:undefined;
    if(reason==='ENOENT')return {code:'not_found',error:'Файл не найден. Проверь путь через project_tree.'};
    if(reason==='EACCES'||reason==='EPERM')return {code:'access_denied',error:'Нет доступа к файлу на Ubuntu.'};
    return {code:'source_unavailable',error:'Проверь путь, доступность индекса и формат исходника UTF-8.'};
  }
  if(isAdvancedEdit(name)){
    if(name==='semantic_rename'){
      if(error.startsWith('Конфликт имён'))return {code:'name_conflict',error};
      if(error.startsWith('Неполное переименование'))return {code:'incomplete_rename',error};
      if(error.startsWith('Проверь доступ к .config'))return {code:'config_unavailable',error};
    }
    if(/изменились|SHA-256/.test(error))return {code:'version_changed',error};
    if(/ровно один раз/.test(error))return {code:'match_count',error};
    if(/Контекст патча/.test(error))return {code:'patch_context',error};
    if(/unified diff/.test(error))return {code:'invalid_patch',error};
    if(/Откат неполный/.test(error))return {code:'rollback_incomplete',error};
    return {code:'edit_failed',error};
  }
  return {code:'operation_failed',error};
}

function createOperations({activity,projectIdentity,runGit,runMemory,runEdit}:ActiveGuestOptions){
  async function execute(ctx:OperationContext,name:string,args:Args):Promise<unknown>{
    const options={rootId:ctx.rootId,signal:ctx.signal};
    ctx.signal.throwIfAborted();
    if(indexRead(name)){
      const result=await ctx.index!.query(name,args);
      if('error' in result&&typeof result.error==='string'&&result.error)throw new IndexQueryError(result.error);
      return result;
    }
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
      return runBatch(args.requests as BatchItem[],async (child,params)=>{
        const event=activity.begin(summaryFor(child,params));
        try{
          const result=await execute(ctx,child,params);
          ctx.signal.throwIfAborted();
          event.finish();
          return {name:child,ok:true,result};
        }catch(e){
          event.finish(ctx.signal.aborted?'cancelled':'error',e);
          return {name:child,ok:false,...operationFailure(child,e)};
        }
      },ctx.signal);
    }
    throw Error('Неизвестный запрос.');
  }
  return execute;
}
export {createOperations,operationError,operationFailure};
