// The desktop window and the stdio MCP server are different processes. Only
// the owner of the grant can poll Ubuntu. The GUI renews a short local lease.
import * as fs from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {randomUUID,randomBytes,sign,verify,type KeyObject} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {sessionDirectory,readPrivate,privateFile} from './mcp-activity.cjs';
import type {IndexStatus} from '../shared/ui-types';
import type {Board,Timing} from '../transport/transport.cjs';

interface Meter { write(line:string):void }
export interface IndexProbeContext {
  id:string;
  board:Board;
  signal:AbortSignal;
  publicKey?:KeyObject;
  index?:{status?():unknown};
  lastProbe?:string;
  probeNumber?:number;
  probeFrame?:string;
  meter?:Meter;
}
interface Grant {
  id:string;
  privateKey:KeyObject;
  meter:Meter;
}

const fields=['processed','total','rate','eta','elapsed','files','functions','structs','macros','skipped','revision'] as const;
const phases:ReadonlySet<string>=new Set(['counting','indexing','finalizing','ready','error']);
const maxLease=7000;
function record(value:unknown):value is Record<string,unknown>{
  return !!value&&typeof value==='object'&&!Array.isArray(value);
}
function integer(value:unknown):value is number {
  return typeof value==='number'&&Number.isSafeInteger(value);
}
function isStatus(value:unknown):value is Omit<IndexStatus,'updatedAt'> {
  if(!record(value)||typeof value.phase!=='string'||!phases.has(value.phase))return false;
  for(const key of fields){
    const n=value[key];
    if(n===null)continue;
    if(typeof n!=='number'||!(key==='rate'?Number.isFinite(n):integer(n))||n<0||n>Number.MAX_SAFE_INTEGER)return false;
  }
  return value.processed!==null&&value.elapsed!==null;
}
function counters(value:unknown):IndexStatus|null {
  if(!isStatus(value))return null;
  // Only the approved counter fields may cross the clipboard.
  const {phase,processed,total,rate,eta,elapsed,files,functions,structs,macros,skipped,revision}=value;
  return {phase,processed,total,rate,eta,elapsed,files,functions,structs,macros,skipped,revision};
}

// A best-effort, one-frame status read while the guest is idle. No paths,
// source, commands, or edits. A missing reply cannot consume a command
// sequence number or cause a timeout of the signed edit session.
const question=/^B512 INDEX\? ([-_A-Za-z0-9]{16}) ([1-9]\d{0,14}) ([-_A-Za-z0-9]{16}) ([-_A-Za-z0-9]{86})$/;
async function answerIndex(ctx:IndexProbeContext,line:string){
  if(!ctx.index?.status||!ctx.publicKey||ctx.lastProbe===line)return;
  ctx.lastProbe=line;
  const match=question.exec(line);
  if(!match||match[1]!==ctx.id||Number(match[2])<=(ctx.probeNumber??0))return;
  const signed=Buffer.from(line.slice(0,line.lastIndexOf(' ')));
  if(!verify(null,signed,ctx.publicKey,Buffer.from(match[4],'base64url')))return;
  ctx.probeNumber=Number(match[2]);
  ctx.probeFrame=line;
  const status=counters(ctx.index.status());
  if(!status)return;
  const response='B512 INDEX '+match[3]+' '+JSON.stringify(status);
  if(Buffer.byteLength(response)<=512&&(await ctx.board.read(512)).trim()===line&&!ctx.signal.aborted){
    ctx.probeFrame=response;
    await ctx.board.write(response);
    ctx.meter?.write(response);
  }
}

function createIndexMonitor(parent=join(homedir(),'Library','Application Support','Clip512')){
  function read(name:string):Record<string,unknown>|null{
    try{
      const dir=sessionDirectory(parent);
      if(dir){
        const value:unknown=JSON.parse(readPrivate(join(dir,name),2048)?.toString()||'null');
        if(record(value))return value;
      }
    }catch{}
    return null;
  }
  function save(name:string,value:unknown){
    let tmp:string|undefined;
    try{
      const dir=sessionDirectory(parent,true),file=join(dir,name);
      privateFile(file,2048);
      tmp=join(dir,'.index-'+randomUUID());
      fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600,flag:'wx'});
      fs.renameSync(tmp,file);
      return true;
    }catch{
      if(tmp)try{fs.unlinkSync(tmp)}catch{}
      return false;
    }
  }
  function watch(enabled:boolean):IndexStatus|null{
    const record=read('index.json');
    if(typeof record?.owner!=='string'||!integer(record.pid)||record.pid<1)return null;
    try{process.kill(record.pid,0)}catch{return null}
    save('watch.json',{owner:record.owner,until:enabled?Date.now()+maxLease:0});
    const status=counters(record.status);
    return status&&integer(record.updatedAt)?{...status,updatedAt:record.updatedAt}:null;
  }
  function open(board:Board,grant:Grant,timing:Timing){
    // Use an unrelated local owner ID. Session IDs, signatures and keys stay in memory.
    const owner=randomUUID(),pid=process.pid;
    if(!save('index.json',{owner,pid,status:null}))return;
    let timer:NodeJS.Timeout|undefined,pending:Promise<void>|undefined;
    let last='',sequence=0,done=false,replyPrefix='';
    const current=()=>read('index.json')?.owner===owner;
    function publish(value:unknown){
      const status=counters(value);
      if(!status||!current())return;
      done=status.phase==='ready'||status.phase==='error';
      save('index.json',{owner,pid,status,updatedAt:Date.now()});
    }
    function consume(line:string){
      if(line==='B512 STOP '+grant.id){
        done=true;
        if(current())save('index.json',null);
        return;
      }
      if(!replyPrefix||!line.startsWith(replyPrefix))return;
      const status=counters(JSON.parse(line.slice(replyPrefix.length)));
      if(!status)return;
      last=line;
      replyPrefix='';
      publish(status);
    }
    async function probe(){
      const lease=read('watch.json'),now=Date.now();
      if(lease?.owner!==owner||!integer(lease.until)||lease.until<=now||lease.until>now+maxLease||!current())return;
      // Do not overwrite text copied by the user or another client's frames.
      const line=(await board.read(512)).trim();
      if(!last||line!==last){consume(line);return}
      if(lease.until<=Date.now())return;
      const nonce=randomBytes(12).toString('base64url');
      const request='B512 INDEX? '+grant.id+' '+(++sequence)+' '+nonce;
      const signed=request+' '+sign(null,Buffer.from(request),grant.privateKey).toString('base64url');
      replyPrefix='B512 INDEX '+nonce+' ';
      await board.write(signed);
      grant.meter.write(signed);
      last=signed;
      const end=Date.now()+(timing.probeWait??850);
      do{
        await pause(timing.poll??60);
        const answer=(await board.read(512)).trim();
        if(answer!==last){consume(answer);return}
      }while(Date.now()<end);
    }
    function resume(){
      if(done||timer)return;
      timer=setTimeout(()=>{
        timer=undefined;
        pending=probe().catch(()=>{}).finally(()=>{
          pending=undefined;
          resume();
        });
      },timing.probeInterval??2000);
      timer.unref();
    }
    function suspend():Promise<void>|void{
      if(pending)return pending.then(suspend);
      clearTimeout(timer);
      timer=undefined;
    }
    return {publish,suspend,resume,
      frame(line?:string){last=line??'';replyPrefix='';done=false},
      close(){clearTimeout(timer);if(current())save('index.json',null)}
    };
  }
  return {open,watch};
}
export type IndexMonitor=ReturnType<typeof createIndexMonitor>;
export type IndexWatch=NonNullable<ReturnType<IndexMonitor['open']>>;
export {createIndexMonitor,answerIndex};
