import type {ToolCall} from '../mcp/mcp-types.cjs';
import type {Board,ProfileStore} from '../transport/transport.cjs';
import type {HostServices} from './services.cjs';
import {serveMcp} from '../mcp/mcp-server.cjs';
import {createSessionClient} from '../mcp/mcp-session.cjs';
import {sessionTools} from '../mcp/mcp-tools.cjs';
import {allTools} from '../mcp/dev-tools.cjs';

interface HostOptions {board:Board;store:ProfileStore;services:HostServices;version:string;platform:string;flags:string[]}

const hostText=(s:string,platform:string)=>platform==='win32'?s.replace(/\bMac\b/g,'Windows'):s;
async function serveHost({board,store,services,version,platform,flags}:HostOptions){
  const label=(text:string)=>hostText(text,platform);
  const local=createSessionClient(board,{store,...services,snapshotOnly:flags.includes('--snapshot-only'),
    sessionEditsOnly:flags.includes('--session-edits')});
  const call:ToolCall=async(name,params,signal,report)=>{
    try{
      const answer=await local(name,params,signal,msg=>report(label(msg)));
      // Never translate identifiers or source fragments returned by the guest.
      return sessionTools.some(t=>t.name===name)?label(answer):answer;
    }catch(error){throw Error(label((error as Error).message))}
  };
  await serveMcp({tools:allTools.map(t=>({...t,description:label(t.description)})),call,version});
}
export {serveHost,hostText};
