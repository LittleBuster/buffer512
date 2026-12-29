// The renderer only sees the data copied through the preload bridge.
// File handles, session keys and the selected project root stay on the Node side.
export type EditorAction = 'state' | 'copy' | 'clear' | 'reset' | 'send' | 'receive' | 'test' | 'cancel' | 'result';
export type ReleaseAction = 'authorize' | 'signout' | 'updates' | 'openRelease' | 'updateState';
export type AccessMode = 'index' | 'edits' | 'both';
export type GrantAction = `mcpEnable${Capitalize<AccessMode>}${'' | 'Git'}`;
export type GuestAction =
  | GrantAction
  | 'mcpState' | 'mcpCancel' | 'mcpClearLog' | 'mcpProbe' | 'mcpStartEdits'
  | 'mcpListen' | 'mcpListenChange' | 'mcpPrepare' | 'mcpPrepareSaved'
  | 'mcpChooseFolder' | 'mcpForgetFolder' | 'mcpAddFolder' | 'mcpRemoveFolder'
  | 'mcpAutoOn' | 'mcpFullAccess' | 'mcpAutoOff'
  | 'mcpPreview' | 'mcpApprove' | 'mcpDecline' | 'mcpApplyChange' | 'mcpShare';

export interface LogEntry {
  id: string;
  action: string;
  start: number;
  end: number | null;
  noResponse?: boolean;
  status: 'running' | 'done' | 'error' | 'cancelled';
}

export interface ExchangeErrorEntry {
  time: string;
  platform: string;
  version?: string;
  source: 'mcp' | 'transfer' | 'ui';
  action: string;
  reason: string;
  code?: string;
  underlying?: {reason: string; code?: string};
  id?: string;
  elapsedMs?: number;
  current?: number;
  total?: number;
}

export interface ErrorLogView {
  folder: string;
  entries: ExchangeErrorEntry[];
  truncated: boolean;
  skipped: number;
}

export interface IndexStatus {
  phase: 'counting' | 'indexing' | 'finalizing' | 'ready' | 'error';
  processed: number;
  total: number | null;
  eta: number | null;
  elapsed: number;
  rate: number | null;
  files: number | null;
  functions: number | null;
  structs: number | null;
  macros: number | null;
  skipped: number | null;
  revision: number | null;
  updatedAt?: number;
}

export interface TransferDirection {
  bytes: number;
  packet: number;
  atLeast: boolean;
}

export interface TransferProfile {
  up: TransferDirection;
  down: TransferDirection;
  rtt: number;
  p95: number;
  interval: number;
  retry: number;
  samples: number;
  rate: number;
  measuredAt: number;
}

export interface TransferState {
  phase: 'idle' | 'sending' | 'receiving' | 'testing' | 'done' | 'error';
  message: string;
  backend: string;
  current: number;
  total: number;
  progress: number;
  resultId: number;
  profile: TransferProfile | null;
  persisted: boolean;
  text?: string;
}

export interface ReleaseInfo {
  status: 'signed-out' | 'checking' | 'current' | 'available' | 'empty' | 'unauthorized' | 'offline' | 'error';
  current: string;
  latest?: string;
  authorized: boolean;
  message: string;
}

export interface StudioView {
  active: string;
  folders: {id: string; path: string; git: boolean}[];
}

export type GuestState = {
  message: string;
  progress: number;
  request: string;
  preview: string;
  auto?: boolean;
  reconnecting?: boolean;
  saved?: boolean;
  log: LogEntry[];
  indexStatus?: IndexStatus | null;
} & (
  | {phase: 'editing'; mode: AccessMode; git: boolean}
  | {phase: 'idle' | 'done' | 'error' | 'pairing' | 'confirmEdits'
      | 'waiting' | 'request' | 'loading' | 'preview' | 'sending'
      | 'probing' | 'inviting' | 'review' | 'reviewChange'}
);

export interface GuestReply {
  mcp: GuestState;
  folder: string;
  savedFolder: string;
  autoEnabled: boolean;
  autoGit: boolean;
  studio?: StudioView;
  nativeNotice?: string;
}

export interface ReleaseReply {
  update: ReleaseInfo;
  remembered: boolean;
  nativeNotice?: string;
}

export interface StorageReply {
  path: string;
  viewer: string;
  saved: boolean;
  forgotten: boolean;
}

type Replies = Record<EditorAction, TransferState>
  & Record<GuestAction, GuestReply>
  & Record<Exclude<ReleaseAction, 'openRelease'>, ReleaseReply>
  & {openErrorLog: {opened: boolean}; readErrorLog: ErrorLogView}
  & {openRelease: {update?: never; remembered?: never}}
  & Record<'mcpPath' | 'forgetProject', StorageReply>
  & Record<'clearMcpLog' | 'mcpLog', {entries: LogEntry[]}>
  & {indexWatch: {indexStatus: IndexStatus | null}};

export type UiAction = keyof Replies;
export interface UiValues {
  text: string;
  git: boolean;
  remember: boolean;
  folderId: string;
  watch: boolean;
}

// The same list of required fields also checks the runtime parser in the main process.
export type UiFields<A extends UiAction> =
  A extends 'copy' | 'send' ? ['text'] :
  A extends 'authorize' ? ['text', 'remember'] :
  A extends GrantAction ? ['remember'] :
  A extends 'mcpAutoOn' | 'mcpAddFolder' ? ['git'] :
  A extends 'mcpRemoveFolder' ? ['folderId'] :
  A extends 'indexWatch' ? ['watch'] : [];

export type UiCommand<A extends UiAction = UiAction> = {
  [K in A]: {action: K} & Pick<UiValues, UiFields<K>[number]>
    & Partial<Record<Exclude<keyof UiValues, UiFields<K>[number]>, never>>;
}[A];

export type UiRequest<A extends UiAction = UiAction> = UiCommand<A> & {seq: number};

export type UiReply<A extends UiAction = UiAction> = {seq: number} & (
  | (Replies[A] & {error?: never})
  | {error: string; nativeNotice?: string}
);

export interface UiBridge {
  readonly platform: string;
  request<A extends UiAction>(message: UiRequest & {action: A}): Promise<UiReply<A>>;
}

declare global {
  interface Window {
    readonly clip512: UiBridge;
  }
}
