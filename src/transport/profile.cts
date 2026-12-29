import type {TransferProfile} from '../shared/ui-types';
import {homedir} from 'node:os';
import * as fs from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

const ranges = {
  rtt:[1,10000], p95:[1,10000], interval:[1,3000], retry:[100,10000],
  rate:[1,10000000], samples:[1,100], measuredAt:[1,Number.MAX_SAFE_INTEGER]
} as const;
const integer = (n: unknown,min: number,max: number): n is number => typeof n==="number" && Number.isSafeInteger(n) && n >= min && n <= max;
function exact(obj: unknown,keys: string[]): obj is Record<string,unknown> {
  if (!obj || typeof obj !== 'object' || ![null,Object.prototype].includes(Object.getPrototypeOf(obj))) return false;
  return Reflect.ownKeys(obj).length === keys.length && keys.every(k => {
    const d = Object.getOwnPropertyDescriptor(obj,k);
    return d?.enumerable && Object.hasOwn(d,'value');
  });
}
const direction = (d: unknown) => exact(d,['atLeast','bytes','packet']) && typeof d.atLeast === 'boolean' &&
  integer(d.bytes,128,65536) && integer(d.packet,112,Math.min(4096,d.bytes));
function validate(p: unknown): p is TransferProfile {
  try {
    return exact(p,['up','down',...Object.keys(ranges)]) && direction(p.up) && direction(p.down) &&
      Object.entries(ranges).every(([k,r]) => integer(p[k],r[0],r[1]));
  } catch { return false; }
}

function makeStore(platform: string=process.platform, home=homedir()) {
  const dir = join(home,platform==='darwin' ? 'Library/Application Support/Clip512' : '.config/clip512');
  const file = join(dir,'profile.json');
  function load() {
    let fd;
    try { fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK); }
    catch (e) { if ((e as NodeJS.ErrnoException).code==='ENOENT') return null; throw e; }
    try {
      const st=fs.fstatSync(fd);
      if (!st.isFile() || st.size>4096) throw Error('Некорректный файл профиля.');
      let data;
      try { data=JSON.parse(fs.readFileSync(fd,'utf8')); }
      catch (e) { if (e instanceof SyntaxError) throw Error('Файл профиля повреждён.'); throw e; }
      if (!exact(data,['version','profile']) || data.version!==1 || !validate(data.profile))
        throw Error('Недопустимый формат профиля.');
      return data.profile;
    } finally { fs.closeSync(fd); }
  }
  function save(profile: TransferProfile) {
    if (!validate(profile)) throw Error('Некорректные параметры профиля.');
    const data=JSON.stringify({version:1,profile:structuredClone(profile)})+'\n';
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const tmp=file+'.'+randomUUID();
    const fd=fs.openSync(tmp,'wx',0o600);
    try {
      try { fs.writeFileSync(fd,data); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fs.renameSync(tmp,file);
    } catch (e) { fs.rmSync(tmp,{force:true}); throw e; }
  }
  function clear() {
    try { fs.unlinkSync(file); }
    catch(e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e; }
  }
  return {load,save,clear};
}
export {makeStore,validate};
