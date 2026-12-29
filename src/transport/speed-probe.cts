import type {Connection} from '../mcp/mcp-types.cjs';
import type {DelayNotice} from './transport.cjs';
import {verify} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {MAX,patterned} from './calibrate.cjs';

// Studio starts each run with a short signed probe. Never forward a large
// clipboard to the worker indefinitely or change the limit for W512 packets.
const question=/^B512 SPEED\? ([-_A-Za-z0-9]{16}) ([1-9]\d{0,14}) ([-_A-Za-z0-9]{16}) (0|[1-9]\d{0,4}) ([-_A-Za-z0-9]+) ([-_A-Za-z0-9]{86})$/;
const speedLimit=(ctx:Connection)=>performance.now()<(ctx.speedUntil??0)?MAX:512;
async function answerSpeed(ctx:Connection,line:string,onDelay?:DelayNotice,timeout?:number){
  const {board,signal,id,publicKey}=ctx;
  if(signal.aborted||!publicKey||ctx.platform!=='linux'||Buffer.byteLength(line)>speedLimit(ctx))return;
  const match=question.exec(line);
  if(!match||match[1]!==id)return;
  const number=Number(match[2]),n=Number(match[4]);
  if(number<=(ctx.speedNumber??0)||(n!==0&&(n<192||n>MAX||match[5]!=='-')))return;
  const signature=Buffer.from(match[6],'base64url');
  if(signature.toString('base64url')!==match[6]||
    !verify(null,Buffer.from(line.slice(0,line.lastIndexOf(' '))),publicKey,signature))return;

  // Consume the sequence even when a newer frame wins the race to the board.
  ctx.speedNumber=number;
  ctx.speedUntil=performance.now()+10_000;
  ctx.probeFrame=line;
  const header='B512 SPEED '+match[3];
  const response=n===0?header:patterned(header+' ',n);
  if(await board.read(line.length,signal,onDelay,timeout)!==line||
    signal.aborted||ctx.id!==id||ctx.publicKey!==publicKey||ctx.speedNumber!==number||ctx.probeFrame!==line)return;
  ctx.probeFrame=response;
  if(board.writeIfCurrent){
    if(!await board.writeIfCurrent(line,response,signal,onDelay,timeout))return;
  }else await board.write(response,signal,onDelay,timeout);
  ctx.meter?.write(response);
}
export {answerSpeed,speedLimit};
