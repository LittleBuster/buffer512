import type {EditorAction,GuestAction,UiAction,UiFields,UiRequest,UiValues} from '../shared/ui-types';
import {maxMessageBytes} from '../shared/text-capacity.cjs';
import {record} from '../shared/tool-input.cjs';

type Rules<A extends UiAction> = {[K in A]: UiFields<K>};
const editor={
  state:[],copy:['text'],clear:[],reset:[],send:['text'],receive:[],test:[],cancel:[],result:[]
} satisfies Rules<EditorAction>;
const guest={
  mcpEnableIndex:['remember'],mcpEnableIndexGit:['remember'],
  mcpEnableEdits:['remember'],mcpEnableEditsGit:['remember'],
  mcpEnableBoth:['remember'],mcpEnableBothGit:['remember'],
  mcpState:[],mcpCancel:[],mcpClearLog:[],mcpProbe:[],mcpStartEdits:[],
  mcpListen:[],mcpListenChange:[],mcpPrepare:[],mcpPrepareSaved:[],
  mcpChooseFolder:[],mcpForgetFolder:[],mcpAddFolder:['git'],mcpRemoveFolder:['folderId'],
  mcpAutoOn:['git'],mcpFullAccess:[],mcpAutoOff:[],
  mcpPreview:[],mcpApprove:[],mcpDecline:[],mcpApplyChange:[],mcpShare:[]
} satisfies Rules<GuestAction>;
const fields={
  ...editor,...guest,
  authorize:['text','remember'],signout:[],updates:[],openRelease:[],updateState:[],
  openErrorLog:[],readErrorLog:[],mcpPath:[],forgetProject:[],clearMcpLog:[],mcpLog:[],indexWatch:['watch']
} satisfies Rules<UiAction>;
const boolean=(value:unknown)=>typeof value==='boolean';
const valid={
  git:boolean,remember:boolean,watch:boolean,
  text:(value:unknown)=>typeof value==='string'&&Buffer.byteLength(value)<=maxMessageBytes,
  folderId:(value:unknown)=>typeof value==='string'&&value.length===36
} satisfies Record<keyof UiValues,(value:unknown)=>boolean>;

export const guestActions:ReadonlySet<string>=new Set(Object.keys(guest));
export const isGuestRequest=(value:UiRequest):value is UiRequest<GuestAction>=>guestActions.has(value.action);
export const isEditorRequest=(value:UiRequest):value is UiRequest<EditorAction>=>Object.hasOwn(editor,value.action);
export const isAction=(action:unknown):action is UiAction=>typeof action==='string'&&Object.hasOwn(fields,action);

// Do not accept extra keys such as a path or a folder picker result from the renderer.
export function isUiRequest(value:unknown):value is UiRequest{
  if(!record(value)||!isAction(value.action)||typeof value.seq!=='number'||
      !Number.isSafeInteger(value.seq)||value.seq<1)return false;
  const keys=fields[value.action];
  return Object.keys(value).length===2+keys.length&&keys.every(key=>Object.hasOwn(value,key)&&valid[key](value[key]));
}
