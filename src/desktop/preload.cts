import type {UiAction,UiBridge,UiReply,UiRequest} from '../shared/ui-types';
import {contextBridge,ipcRenderer} from 'electron';

// Sandboxed preload has no access to the app's local modules. Check the
// correlation ID and the response kind before exposing a reply to the page.
function matches<A extends UiAction>(message:UiRequest & {action:A},reply:unknown):reply is UiReply<A>{
  if(!reply||typeof reply!=='object'||!('seq' in reply)||reply.seq!==message.seq)return false;
  if('error' in reply)return typeof reply.error==='string';
  switch(message.action){
    case 'openRelease':return Object.keys(reply).length===1;
    case 'openErrorLog':return 'opened' in reply&&typeof reply.opened==='boolean';
    case 'readErrorLog':
      return 'folder' in reply&&typeof reply.folder==='string'&&
        'truncated' in reply&&typeof reply.truncated==='boolean'&&
        'skipped' in reply&&typeof reply.skipped==='number'&&Number.isSafeInteger(reply.skipped)&&reply.skipped>=0&&
        'entries' in reply&&Array.isArray(reply.entries)&&reply.entries.every((entry:unknown)=>
          !!entry&&typeof entry==='object'&&'time' in entry&&typeof entry.time==='string'&&
          'action' in entry&&typeof entry.action==='string'&&'reason' in entry&&typeof entry.reason==='string'&&
          'platform' in entry&&typeof entry.platform==='string'&&'source' in entry&&
          (entry.source==='mcp'||entry.source==='transfer'||entry.source==='ui'));
    case 'authorize':case 'updates':case 'updateState':case 'signout':
      return 'update' in reply&&!!reply.update&&typeof reply.update==='object'&&'status' in reply.update&&
        'remembered' in reply&&typeof reply.remembered==='boolean';
    case 'indexWatch':return 'indexStatus' in reply;
    case 'mcpPath':case 'forgetProject':
      return 'path' in reply&&typeof reply.path==='string'&&'saved' in reply&&typeof reply.saved==='boolean'&&
        'viewer' in reply&&typeof reply.viewer==='string'&&'forgotten' in reply&&typeof reply.forgotten==='boolean';
    case 'mcpLog':case 'clearMcpLog':return !('truncated' in reply)&&'entries' in reply&&Array.isArray(reply.entries);
    default:
      if(message.action.startsWith('mcp'))
        return 'mcp' in reply&&!!reply.mcp&&typeof reply.mcp==='object'&&'phase' in reply.mcp&&
          'log' in reply.mcp&&Array.isArray(reply.mcp.log);
      return 'phase' in reply&&'resultId' in reply&&'backend' in reply&&
        (message.action!=='result'||'text' in reply&&typeof reply.text==='string');
  }
}
const brokenPolls=new Set<UiAction>();
async function request<A extends UiAction>(message:UiRequest & {action:A}):Promise<UiReply<A>>{
  const {action}=message;
  try{
    const reply:unknown=await ipcRenderer.invoke('clip512:request',message);
    if(!matches<A>(message,reply))throw Error('Неверный ответ приложения.');
    brokenPolls.delete(action);
    return reply;
  }catch(error){
    // No application error reply reached the UI. Report the operation only,
    // never the IPC payload, exception or renderer-provided text.
    if(action!=='readErrorLog'&&!brokenPolls.has(action)){
      if(['mcpState','state','mcpLog','indexWatch'].includes(action))brokenPolls.add(action);
      try{ipcRenderer.send('clip512:bridge-error',action)}catch{/* Window already closed. */}
    }
    throw error;
  }
}
contextBridge.exposeInMainWorld('clip512',{
  platform:process.argv.includes('--clip512-self-test-guest')?'linux':process.platform,
  request
} satisfies UiBridge);
