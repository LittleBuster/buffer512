import {createExchangeLog,type ErrorSink} from '../shared/exchange-log.cjs';
import * as fs from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createActivity,sessionDirectory,privateFile,readPrivate,type Activity} from '../mcp/mcp-activity.cjs';
import {createIndexMonitor,type IndexMonitor} from '../mcp/index-monitor.cjs';
import {maxMessageBytes} from '../shared/text-capacity.cjs';
import {validateSnapshot,type Snapshot} from '../project/project.cjs';
import {macServices,type MacOptions} from './mac-services.cjs';

export interface StoredProject {
  v:1;
  created:number;
  files:Snapshot;
}
interface StorageSpec<T> {
  file:string;
  prefix:string;
  limit:number;
  valid(value:unknown):value is T;
}
export interface Vault<T> {
  exists():boolean;
  save(value:T,signal?:AbortSignal):Promise<void>;
  load():Promise<T|null>;
  forget():Promise<void>;
}
type ServiceOptions=MacOptions & {version?:string};
export interface GuestServices {
  onError:ErrorSink;
  loadToken:Vault<string>['load'];
  saveToken:Vault<string>['save'];
  forgetToken:Vault<string>['forget'];
  viewer:ReturnType<typeof macServices>['viewer'];
}
export interface HostServices extends GuestServices {
  activity:Activity;
  indexMonitor:IndexMonitor;
  entries:Activity['list'];
  clearLog:Activity['clear'];
  vault:Vault<StoredProject>;
}

const project:StorageSpec<StoredProject> = {
  file:'project.b512', prefix:'B512/project/1\n', limit:maxMessageBytes,
  valid(value):value is StoredProject {
    return !!value && typeof value==='object' && 'v' in value && value.v===1 &&
       'created' in value && typeof value.created==='number' && Number.isSafeInteger(value.created) &&
       value.created>0 && 'files' in value && Object.keys(value).length===3 && validateSnapshot(value.files);
  }
};
const token:StorageSpec<string> = {
  file:'github.b512', prefix:'B512/github/1\n', limit:512,
  valid(value):value is string {
    return typeof value==='string' && /^github_pat_[A-Za-z0-9_]{20,244}$/.test(value);
  }
};

function createServices(folder:string,safeStorage:Electron.SafeStorage,platform:'linux',options?:ServiceOptions):GuestServices;
function createServices(folder:string,safeStorage:Electron.SafeStorage,platform:'darwin'|'win32',options?:ServiceOptions):HostServices;
function createServices(folder:string,safeStorage:Electron.SafeStorage,platform?:NodeJS.Platform,options?:ServiceOptions):GuestServices|HostServices;
function createServices(folder:string,safeStorage:Electron.SafeStorage,platform=process.platform,options:ServiceOptions={}):GuestServices|HostServices {
  if(!isAbsolute(folder)) throw Error('Укажи папку данных приложения.');
  const onError=createExchangeLog(folder,platform,options.version);
  const mac=platform==='darwin'?macServices(options):null;
  if(mac)folder=mac.folder;
  function directory(create=false){
    mac?.checkPath();
    return sessionDirectory(folder,create);
  }
  // Electron 45 returns {result,shouldReEncrypt} from decryptStringAsync.
  // Never downgrade to the legacy API on a keychain failure.
  const asyncAPI=(['isAsyncEncryptionAvailable','encryptStringAsync','decryptStringAsync'] as const)
    .some(k=>typeof safeStorage?.[k]==='function');
  async function available() {
    const ok=asyncAPI ? await safeStorage.isAsyncEncryptionAvailable() : safeStorage.isEncryptionAvailable();
    if(ok!==true) throw Error();
    // basic_text uses a built-in password. Unknown backends are session-only too.
    if(platform==='linux'&&!['gnome_libsecret','kwallet','kwallet5','kwallet6']
      .includes(safeStorage.getSelectedStorageBackend?.()))throw Error();
  }

  function store<T>(spec:StorageSpec<T>):Vault<T> {
    function checked(value:unknown):T {
      if(!spec.valid(value))throw Error();
      return value;
    }
    const diskLimit=spec.limit+4096;
    let pending:Promise<unknown>=Promise.resolve();
    function run<R>(action:()=>Promise<R>,signal?:AbortSignal) {
      // Preserve invocation order when logout or cancellation races encryption.
      const result=pending.then(action).catch(()=>{
        if(signal?.aborted) throw Error('Сохранение отменено.');
        throw Error('Не удалось открыть защищённое хранилище. Проверь доступ к связке ключей и папке приложения.');
      });
      pending=result.catch(()=>{});
      return result;
    }

    async function encrypt(plain:string) {
      const sealed=asyncAPI ? await safeStorage.encryptStringAsync(plain) : safeStorage.encryptString(plain);
      if(!Buffer.isBuffer(sealed) || !sealed.length || sealed.length>diskLimit || sealed.includes(plain))
        throw Error();
      return sealed;
    }

    function commit(sealed:Buffer,previous?:Buffer) {
      // Recheck the directory after awaiting safeStorage. Never restore a file
      // deleted or replaced by another process during key rotation.
      const dir=directory(!previous);
      if(!dir)return;
      const file=join(dir,spec.file);
      if(previous && !readPrivate(file,diskLimit)?.equals(previous))return;
      privateFile(file,diskLimit);
      const tmp=join(dir,'.save-'+randomUUID());
      const fd=fs.openSync(tmp,'wx',0o600);
      try {
        try {
          fs.writeFileSync(fd,sealed);
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(tmp,file);
      } finally { try{fs.unlinkSync(tmp)}catch{} }
    }

    return {
      exists:()=>{
        const dir=directory();
        return !!(dir&&privateFile(join(dir,spec.file),diskLimit));
      },
      save:(value,signal)=>run(async()=>{
        signal?.throwIfAborted();
        const data=JSON.stringify(checked(value));
        if(Buffer.byteLength(data)>spec.limit) throw Error();
        await available();
        const sealed=await encrypt(spec.prefix+data);
        signal?.throwIfAborted();
        commit(sealed);
      },signal),
      load:()=>run(async()=>{
        const dir=directory();
        const bytes=dir&&readPrivate(join(dir,spec.file),diskLimit);
        if(!bytes){
          if(!mac||spec!==token)return null;
          const value=await mac.loadLogin();
          return value===null?null:checked(value);
        }
        if(!bytes.length)throw Error();
        if(mac&&spec===project&&mac.legacy(bytes)){
          const value=checked(await mac.openProject(bytes));
          // A Keychain prompt may outlive a project closed in another process.
          const current=directory();
          return current&&readPrivate(join(current,spec.file),diskLimit)?.equals(bytes)?value:null;
        }
        await available();
        const decoded=asyncAPI ? await safeStorage.decryptStringAsync(bytes) :
          {result:safeStorage.decryptString(bytes),shouldReEncrypt:false};
        const plain=decoded?.result;
        if(!decoded || ('isTemporarilyUnavailable' in decoded && decoded.isTemporarilyUnavailable) || typeof plain!=='string' || !plain.startsWith(spec.prefix))
          throw Error();
        const data=plain.slice(spec.prefix.length);
        if(Buffer.byteLength(data)>spec.limit)throw Error();
        const value=checked(JSON.parse(data));
        if(decoded.shouldReEncrypt)commit(await encrypt(plain),bytes);
        return value;
      }),
      forget:()=>run(async()=>{
        const dir=directory();
        const file=dir&&join(dir,spec.file);
        if(spec===token){
          if(file&&privateFile(file,Number.MAX_SAFE_INTEGER))fs.unlinkSync(file);
          if(mac)await mac.forgetLogin();
          return;
        }
        if(!file)return;
        if(mac&&(privateFile(file,Number.MAX_SAFE_INTEGER)?.size??Infinity)<=diskLimit){
          const previous=readPrivate(file,diskLimit);
          if(previous&&mac.legacy(previous)){
            await mac.forgetProjectKey();
            if(!directory()||!readPrivate(file,diskLimit)?.equals(previous))return;
          }
        }
        if(privateFile(file,Number.MAX_SAFE_INTEGER))fs.unlinkSync(file);
      })
    };
  }
  const credentials=store(token);
  const common:GuestServices={onError,loadToken:credentials.load,saveToken:credentials.save,forgetToken:credentials.forget,
    viewer:mac?.viewer|| (async()=>'unknown')};
  if(platform==='linux')return common;
  // An inaccessible profile should not stop an in-memory clipboard session.
  let accessible=true;
  try{mac?.checkPath()}catch{accessible=false}
  const activity=createActivity(undefined,{onError,folder:accessible?folder:undefined});
  const indexMonitor=accessible?createIndexMonitor(folder):{watch:()=>null,open:()=>undefined};
  function entries(){
    if(!accessible)return activity.list();
    try{return activity.history().sort((a,b)=>a.start-b.start)}
    catch{return activity.list()}
  }
  return {...common,activity,indexMonitor,entries,clearLog:activity.clear,vault:store(project)};
}

export {createServices};
