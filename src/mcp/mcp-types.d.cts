import type {KeyObject} from 'node:crypto';
import type {Activity,ActivityEvent} from './mcp-activity.cjs';
import type {Board,Timing,ProfileStore} from '../transport/transport.cjs';
import type {IndexMonitor} from './index-monitor.cjs';
import type {createMeter} from './session-transfer.cjs';
import type {Grant} from '../desktop/folder.cjs';
import type {StudioView,AccessMode,GuestState} from '../shared/ui-types';
import type {Vault,StoredProject} from '../desktop/services.cjs';
import type {queryProject,prepareSnapshot} from '../project/project.cjs';
import type {prepareChange,projectIdentity} from '../edits/project-change.cjs';
import type {createIndex} from '../project/project-index.cjs';
import type {runEdit} from '../edits/advanced-edits.cjs';
import type {runGit} from '../git/git-project.cjs';
import type {runMemory} from '../project/project-memory.cjs';

export type Args=Record<string,unknown>;
export type Report=(message:string)=>void;
export type ToolCall=(name:string,args:Args,signal:AbortSignal,report:Report)=>Promise<string>;
export interface BatchItem {name:string;arguments?:Args}
export interface BatchRow {name:string;ok:boolean;result?:unknown;error?:string;code?:string;retrySeparately?:boolean}
export interface EditRequest {
  v:1;
  n:number;
  nonce:string;
  name:string;
  args:Args;
  base?:string;
}
export interface Receipt {v:1;nonce:string;status:string;result?:unknown}
export type Tag='Q512'|'P512'|'H512'|'K512'|'J512'|'E512'|'W512'|'I512'|'R512';
export interface Connection {
  board:Board;
  store?:ProfileStore;
  timing:Timing;
  platform:'linux'|'darwin';
  signal:AbortSignal;
  id:string;
  op?:'share'|'check'|'change';
  invitation?:string;
  connected?:boolean;
  publicKey?:KeyObject;
  meter?:ReturnType<typeof createMeter>;
  index?:ReturnType<typeof createIndex>;
  progress?:((progress:number,current:number,total:number)=>void)|null;
  onDelay?:(tag:Tag,op:'read'|'write')=>ActivityEvent|undefined;
  onFind?:(tag:Tag)=>Promise<void>;
  idleFrame?:string;
  lastAck?:string;
  probeFrame?:string;
  probeNumber?:number;
  speedUntil?:number;
  speedNumber?:number;
}
export interface GuestConnection extends Connection {
  controller:AbortController;
  timer?:NodeJS.Timeout;
  task?:Promise<void>;
  event?:ActivityEvent;
}
export interface ProjectAccess {
  mode:AccessMode;
  git:boolean;
  index?:ReturnType<typeof createIndex>;
}
export type GuestMessage={seq?:number;action:string;text?:string;auto?:Grant};
export type Phase=GuestState['phase'];
export type Panel=Omit<GuestState,'log'> & {mode?:AccessMode;git?:boolean};
export interface SessionOptions {
  store?:ProfileStore;
  timing?:Timing;
  activity?:Activity;
}
export interface GuestOptions extends SessionOptions {
  version:string;
  query:typeof queryProject;
  prepare?:typeof prepareSnapshot;
  prepareChange:typeof prepareChange;
  projectIdentity:typeof projectIdentity;
  createIndex:typeof createIndex;
  runGit:typeof runGit;
  runMemory:typeof runMemory;
  runEdit:typeof runEdit;
  studioFolders?:()=>Promise<StudioView>;
  studioSelect?:(id:string,signal:AbortSignal)=>Promise<{root:string;auto:Grant}>;
}
export type ActiveGuestOptions=GuestOptions & {activity:Activity};
export interface ClientOptions extends SessionOptions {
  vault?:Vault<StoredProject>;
  indexMonitor?:IndexMonitor;
  viewer?:()=>Promise<string>;
  snapshotOnly?:boolean;
  sessionEditsOnly?:boolean;
}
