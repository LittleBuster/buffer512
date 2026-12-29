import type {ErrorSink} from '../shared/exchange-log.cjs';
import type {LogEntry,UiAction,UiReply} from '../shared/ui-types';

// Only conditions that arise while displaying a status belong here. The
// underlying transfer and MCP jobs already report their own failures.
export function observeExchange(onError:ErrorSink){
  let overdue=new Set<string>(),indexFailed=false;
  const polling=new Set<UiAction>(['mcpState','state','mcpLog','indexWatch']);
  const unavailable=new Set<UiAction>();
  function rows(entries:LogEntry[]){
    const now=Date.now(),current=new Set<string>();
    for(const entry of entries){
      // An armed auto listener has no deadline until a client starts pairing.
      if(entry.status!=='running'||entry.action==='Автоприём сессии MCP'||now-entry.start<600000)continue;
      entry.noResponse=true;
      current.add(entry.id);
      if(!overdue.has(entry.id))onError({source:'ui',action:entry.action,id:entry.id,
        elapsedMs:now-entry.start,cause:'Нет ответа за 10 минут'});
    }
    overdue=current;
  }
  function receive(action:UiAction,reply:UiReply){
    unavailable.delete(action);
    if('entries' in reply&&!('truncated' in reply))rows(reply.entries);
    if('mcp' in reply)rows(reply.mcp.log);
    if('indexStatus' in reply){
      const index=reply.indexStatus;
      // The local Linux index writes its own diagnostics. On the host the
      // index is remote and only its progress counters cross the clipboard.
      if(index?.phase==='error'&&!indexFailed)onError({source:'ui',action:'indexWatch',
        cause:'Ошибка индексации',current:index.processed,total:index.total??undefined});
      indexFailed=index?.phase==='error';
    }
  }
  function failed(action:UiAction,cause:unknown){
    if(['authorize','updates','updateState','signout','openRelease','openErrorLog','readErrorLog'].includes(action))return;
    if(unavailable.has(action))return;
    if(polling.has(action))unavailable.add(action);
    onError({source:'ui',action,cause});
  }
  return {receive,failed};
}
