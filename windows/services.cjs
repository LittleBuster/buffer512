'use strict';

const fs = require('node:fs');
const {join,basename,isAbsolute} = require('node:path');
const {randomUUID} = require('node:crypto');
// The portable app carries a flat, allowlisted copy of these modules.
const source = basename(__dirname)==='windows' ? '../work/' : './';
const {createActivity,sessionDirectory,privateFile,readPrivate} = require(source+'mcp-activity.cjs');
const {createIndexMonitor} = require(source+'index-monitor.cjs');
const {validateSnapshot} = require(source+'project.cjs');

const project = {
  file:'project.b512', prefix:'B512/project/1\n', limit:200000,
  check(value) {
    if(!value || value.v!==1 || !Number.isSafeInteger(value.created) || value.created<1 ||
       Object.keys(value).length!==3) throw Error();
    validateSnapshot(value.files);
  }
};
const token = {
  file:'github.b512', prefix:'B512/github/1\n', limit:512,
  check(value) {
    if(typeof value!=='string' || !/^github_pat_[A-Za-z0-9_]{20,244}$/.test(value)) throw Error();
  }
};

function createServices(folder,safeStorage) {
  if(!isAbsolute(folder)) throw Error('Укажи папку данных приложения.');
  const activity=createActivity(null,{folder});
  // Electron 45 returns {result,shouldReEncrypt} from decryptStringAsync.
  // Never downgrade to the legacy API on a keychain failure.
  const asyncAPI=['isAsyncEncryptionAvailable','encryptStringAsync','decryptStringAsync']
    .some(k=>typeof safeStorage?.[k]==='function');
  async function available() {
    const ok=asyncAPI ? await safeStorage.isAsyncEncryptionAvailable() : safeStorage.isEncryptionAvailable();
    if(ok!==true) throw Error();
  }

  function store(spec) {
    const diskLimit=spec.limit+4096;
    let pending=Promise.resolve();
    function run(action,signal) {
      // Preserve invocation order when logout or cancellation races encryption.
      const result=pending.then(action).catch(()=>{
        if(signal?.aborted) throw Error('Сохранение отменено.');
        throw Error('Не удалось открыть защищённое хранилище Windows.');
      });
      pending=result.catch(()=>{});
      return result;
    }

    async function encrypt(plain) {
      const sealed=asyncAPI ? await safeStorage.encryptStringAsync(plain) : safeStorage.encryptString(plain);
      if(!Buffer.isBuffer(sealed) || !sealed.length || sealed.length>diskLimit || sealed.includes(plain))
        throw Error();
      return sealed;
    }

    function commit(sealed,previous) {
      // Recheck the directory after awaiting safeStorage. Never restore a file
      // deleted or replaced by another process during key rotation.
      const dir=sessionDirectory(folder,!previous);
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
      save:(value,signal)=>run(async()=>{
        signal?.throwIfAborted();
        spec.check(value);
        const data=JSON.stringify(value);
        if(Buffer.byteLength(data)>spec.limit) throw Error();
        await available();
        const sealed=await encrypt(spec.prefix+data);
        signal?.throwIfAborted();
        commit(sealed);
      },signal),
      load:()=>run(async()=>{
        const dir=sessionDirectory(folder);
        if(!dir)return null;
        const bytes=readPrivate(join(dir,spec.file),diskLimit);
        if(!bytes)return null;
        if(!bytes.length)throw Error();
        await available();
        const decoded=asyncAPI ? await safeStorage.decryptStringAsync(bytes) :
          {result:safeStorage.decryptString(bytes),shouldReEncrypt:false};
        const plain=decoded?.result;
        if(decoded?.isTemporarilyUnavailable || typeof plain!=='string' || !plain.startsWith(spec.prefix))
          throw Error();
        const data=plain.slice(spec.prefix.length);
        if(Buffer.byteLength(data)>spec.limit)throw Error();
        const value=JSON.parse(data);
        spec.check(value);
        if(decoded.shouldReEncrypt)commit(await encrypt(plain),bytes);
        return value;
      }),
      forget:()=>run(()=>{
        const dir=sessionDirectory(folder);
        if(!dir)return;
        const file=join(dir,spec.file);
        if(privateFile(file,Number.MAX_SAFE_INTEGER))fs.unlinkSync(file);
      })
    };
  }
  const credentials=store(token);
  function entries(){
    try{return activity.history().sort((a,b)=>a.start-b.start)}
    catch{return activity.list()}
  }
  return {activity, indexMonitor:createIndexMonitor(folder), entries, clearLog:activity.clear, vault:store(project),
    loadToken:credentials.load,saveToken:credentials.save,forgetToken:credentials.forget};
}

module.exports={createServices};
