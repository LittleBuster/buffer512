import type {TransferProfile} from '../shared/ui-types';
import type {ErrorSink} from '../shared/exchange-log.cjs';
import type {ActivityEvent} from '../mcp/mcp-activity.cjs';

export type Progress=(message:string,current:number,total:number)=>void;
export type DelayNotice=(operation:'read'|'write')=>ActivityEvent|undefined;

export interface Board {
  backend:string;
  read(limit:number,signal?:AbortSignal,onDelay?:DelayNotice,budget?:number):Promise<string>;
  write(text:string,signal?:AbortSignal,onDelay?:DelayNotice,budget?:number):Promise<void>;
  writeIfCurrent?(expected:string,text:string,signal?:AbortSignal,onDelay?:DelayNotice,budget?:number):Promise<boolean>;
}
export type CalibrationTiming=Partial<Record<'poll'|'hello'|'idle'|'rounds'|'finish'|'timeout',number>>;
export type Timing=Partial<Record<'poll'|'retry'|'handshake'|'watchdog'|'wait'|'finish'|'tick'|
  'invite'|'invitePoll'|'total'|'review'|'findInterval'|'snapshotReview'|'acceptWait'|'probeInterval'|'probeWait'|'reconnect',number>>;
export interface ProfileStore {
  load():TransferProfile|null;
  save?(profile:TransferProfile):void;
  clear?():void;
}
export interface TransferOptions extends Timing {
  onError?:ErrorSink;
  platform?:string;
  receiveLimit?: number;
  store?:ProfileStore|null;
  testTiming?:CalibrationTiming;
}
export interface TransferIO {
  packet?:number;
  retry?:number;
  interval?:number;
  read():Promise<string>;
  write(frame:string):Promise<void>;
  signalCancel?(frame:string):void;
}
