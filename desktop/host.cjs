'use strict';
const {serveMcp}=require('../work/mcp-server.cjs');
const {createSessionClient}=require('../work/mcp-session.cjs');
const {sessionTools}=require('../work/mcp-tools.cjs');
const {allTools}=require('../work/dev-tools.cjs');

const hostText=(s,platform)=>platform==='win32'?s.replace(/\bMac\b/g,'Windows'):s;
async function serveHost({board,store,services,version,platform,flags}){
  const label=text=>hostText(text,platform);
  const local=createSessionClient(board,{store,...services,snapshotOnly:flags.includes('--snapshot-only'),
    sessionEditsOnly:flags.includes('--session-edits')});
  const call=async(name,params,signal,report)=>{
    try{
      const answer=await local(name,params,signal,msg=>report(label(msg)));
      // Never translate identifiers or source fragments returned by the guest.
      return sessionTools.some(t=>t.name===name)?label(answer):answer;
    }catch(error){throw Error(label(error.message))}
  };
  await serveMcp({tools:allTools.map(t=>({...t,description:label(t.description)})),call,version});
}
module.exports={serveHost,hostText};
