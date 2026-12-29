// Local preview only. The caller owns the folder selection and approval dialog.
import fs, { type FileHandle } from 'node:fs/promises';
import { constants, type Stats } from 'node:fs';
import path from 'node:path';
import { homedir, type } from 'node:os';
import { TextDecoder } from 'node:util';
import { maxSourceBytes, maxSnapshotBytes as maxSnapshot } from '../shared/text-capacity.cjs';

export interface ProjectEntry {
  stat: Stats;
  dir: boolean;
  anchor: string;
  absolute: string;
  fd: FileHandle;
}
export type SnapshotRow = readonly [path: string, text: string];
export type Snapshot = readonly SnapshotRow[];
interface WalkOptions {
  parts?: string[];
  listing?: boolean;
  reading?: boolean;
  snapshot?: boolean;
  add(path: string, text: string): boolean;
}

const {O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK} = constants;
const linux = type() === 'Linux';
// In the worst case each UTF-8 byte becomes one JS code unit. Use the
// runtime's string capacity for all readers, editors and backup readers.
const readChunk = 64 * 1024;
const maxOutput = 32 * 1024;
const systemRoots = new Set(['/','/home','/Users','/root','/tmp','/opt','/srv','/var','/private','/private/var']);
const systemTrees = ['/dev','/sys','/proc','/etc','/run','/usr','/lib','/lib32','/lib64','/bin','/sbin',
  '/boot','/System','/Library','/Applications','/private/etc','/var/db','/var/lib','/var/log','/var/run',
  '/private/var/db','/private/var/lib','/private/var/log','/private/var/run'];
const incomplete = 'Не удалось собрать всю подборку. Выбери подпапку меньшего размера и проверь доступ к файлам.';
const invalid = 'Некорректная подборка исходников.';
const excludedFile = Error('Исключённый файл.');
const shortened = '… Вывод сокращён. Уточни путь, запрос или диапазон строк.';
const unavailable = 'Путь недоступен. Выбери обычный файл исходников или папку внутри проекта.';
const badArgs = 'Проверь параметры запроса к проекту.';
const source = /\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|inl|inc|ipp|s|asm|ld|dts|dtsi|m|mm|swift|go|rs|java|kt|cs|py|rb|sh|bash|js|mjs|cjs|jsx|ts|cts|mts|tsx|vue|css|scss|html|sql|lua|mk|cmake|md|rst|txt)$/i;
const special = /^(?:Makefile|GNUmakefile|Kbuild|Kconfig|CMakeLists\.txt|README|LICENSE|COPYING)$/i;
const ignored = /^(?:build|dist|out|target|node_modules|coverage|vendor|__pycache__|CMakeFiles|cmake-build-.*|logs?|cache|generated|artifacts|bin|obj)$/i;
const sensitive = /(?:^|[-_. ])(?:secrets?|credentials?|passwords?|passwd|tokens?|private[-_]?key|keys?|id_rsa|id_ed25519|env|config|settings|auth[-_]?data|logs?)(?:[-_. ]|$)/i;
const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const integer = (n: unknown, max: number): n is number => typeof n==='number' && Number.isSafeInteger(n) && n >= 1 && n <= max;
const allowed = (s: string) => !!s && !s.startsWith('.') && !/[\\:]/.test(s) && !unsafe.test(s) &&
  !ignored.test(s) && !sensitive.test(s) && Buffer.byteLength(s) <= 255;
const isSource = (s: string | undefined) => s!==undefined && (source.test(s) || special.test(s));
export function extensionFilter(extensions?:readonly string[]){
  const names=new Set(extensions?.map(s=>s.replace(/^\./,'').toLowerCase()));
  return (file:string)=>!names.size||names.has(path.extname(file).slice(1).toLowerCase());
}
const sourceText = (text: unknown): text is string => typeof text==='string' && !/(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text) &&
  !/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/.test(text);

function relativeParts(rel: unknown) {
  if (typeof rel!=='string' || Buffer.byteLength(rel)>1024) throw Error(unavailable);
  const parts=rel==='.' ? [] : rel.split('/');
  if (parts.length>32 || !parts.every(allowed)) throw Error(unavailable);
  return parts;
}

function validate(name: string, args: Record<string, unknown>) {
  const fields: Record<string, string[]> = {
    list_files:['path','limit'], read_file:['path','start_line','end_line'],
    grep:['path','limit','query'], find_symbol:['path','limit','symbol']
  };
  if (typeof name !== 'string' || !Object.hasOwn(fields,name) ||
      !args || Object.getPrototypeOf(args)!==Object.prototype ||
      Object.keys(args).some(k => !fields[name].includes(k))) throw Error(badArgs);
  const {path:rel='.', start_line:start=1,
    limit=name==='list_files'?100:30, query, symbol} = args;
  const parts = relativeParts(rel);
  if (!integer(start,10_000_000) || (args.end_line!==undefined && !integer(args.end_line,10_000_000))) throw Error(badArgs);
  const end=args.end_line??start+99;
  if (!integer(limit,name==='list_files'?200:100) ||
      end<start || end-start>=300 ||
      (name==='read_file' && !parts.length) ||
      (name==='grep' && (typeof query!=='string' || !query.length || [...query].length>256 || unsafe.test(query))) ||
      (name==='find_symbol' && (typeof symbol!=='string' || !/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(symbol)))) {
    throw Error(badArgs);
  }
  return {parts, start, end, limit, query:typeof query==='string'?query:'',symbol:typeof symbol==='string'?symbol:''};
}

// Ubuntu has no openat() binding in Node. Walk one component at a time relative to
// pinned directory descriptors. O_PATH on Linux x86-64 lets us reject links and
// devices before opening anything for reading. A missing procfs fails closed.
const O_PATH = 0x200000;
async function openEntry(parent: ProjectEntry | null, leaf: string): Promise<ProjectEntry> {
  const target = parent ? path.join(parent.anchor,leaf) : leaf;
  const absolute = parent ? path.join(parent.absolute,leaf) : leaf;
  const before = await fs.lstat(target);
  const dir = before.isDirectory();
  if (!dir && (!parent || !before.isFile() || !isSource(leaf))) throw Error(unavailable);
  if (!dir && before.nlink!==1) throw excludedFile;
  const flags = linux ? O_PATH : O_RDONLY | O_NONBLOCK | (dir?O_DIRECTORY:0);
  const fd = await fs.open(target, flags | O_NOFOLLOW);
  try {
    const stat = await fd.stat();
    if (before.ino!==stat.ino || before.dev!==stat.dev || (parent && stat.dev!==parent.stat.dev) ||
        (dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink!==1)) throw Error(unavailable);
    const anchor = linux ? '/proc/self/fd/'+fd.fd : absolute;
    if ((linux ? await fs.readlink(anchor) : await fs.realpath(anchor)) !== absolute) throw Error(unavailable);
    return {stat, dir, anchor, absolute, fd};
  } catch (error) {
    await fd.close();
    throw error;
  }
}

async function withEntry<T>(parent: ProjectEntry | null, leaf: string, fn: (entry: ProjectEntry)=>Promise<T>) {
  const entry=await openEntry(parent,leaf);
  try { return await fn(entry); }
  finally { await entry.fd.close(); }
}

async function readSource(node: Pick<ProjectEntry,'stat'|'fd'|'anchor'>, exact=false) {
  const {stat, anchor} = node;
  if (stat.size>maxSourceBytes) throw Error(unavailable);
  const fd = linux ? await fs.open(anchor, O_RDONLY | O_NONBLOCK) : node.fd;
  try {
    // Never allocate a whole file based on stat alone. Reject binary or
    // sparse inputs early while preserving UTF-8 split across read boundaries.
    const data = Buffer.allocUnsafe(Math.min(stat.size,readChunk));
    const decoder = new TextDecoder('utf-8',{fatal:true,ignoreBOM:exact});
    let text='';
    for (let offset=0; offset<stat.size;) {
      const {bytesRead} = await fd.read(data,0,Math.min(data.length,stat.size-offset),offset);
      if (!bytesRead) throw Error(unavailable);
      offset += bytesRead;
      const bytes=data.subarray(0,bytesRead);
      if (bytes.includes(0)) throw excludedFile;
      try { text+=decoder.decode(bytes,{stream:offset<stat.size}); }
      catch { throw excludedFile; }
    }
    const after = await fd.stat();
    if (after.dev!==stat.dev || after.ino!==stat.ino || after.nlink!==1 ||
        after.size!==stat.size || after.ctimeMs!==stat.ctimeMs) throw Error(unavailable);
    const normalized=text.replaceAll('\r\n','\n');
    if (!sourceText(normalized)) throw excludedFile;
    return exact ? text : normalized;
  } finally { if (linux) await fd.close(); }
}

// All query formatting, matching and output limits are independent of storage.
function makeQuery(name: string, args: Record<string, unknown>) {
  const {parts, start, end, limit, query, symbol:identifier} = validate(name,args);
  const listing = name==='list_files', reading = name==='read_file';
  const symbol = name==='find_symbol' && new RegExp('(?<![A-Za-z0-9_$])'+identifier.replaceAll('$','\\$')+'(?![A-Za-z0-9_$])');
  let remaining=maxOutput-Buffer.byteLength(shortened)-1;
  let stopped=false, partial=false;
  const lines:string[]=[];
  function append(line: string) {
    if (!reading && lines.length===limit) { stopped=true; return; }
    const size = Buffer.byteLength(line);
    if (size>remaining) {
      // Only split a row when it is too large to return even by itself.
      if (!lines.length) lines.push(Buffer.from(line.slice(0,remaining)).subarray(0,remaining).toString().replace(/\uFFFD$/,''));
      stopped=true;
      return;
    }
    lines.push(line);
    remaining-=size+1;
  }
  function inspect(text: string, rel: string) {
    let pos=0;
    for (let i=1; pos<text.length && !stopped; i++) {
      if (reading && i>end) { if (args.end_line===undefined) partial=true; break; }
      const next=text.indexOf('\n',pos);
      const line=text.slice(pos,next<0?text.length:next);
      pos=next<0?text.length:next+1;
      if (reading) {
        if (i>=start) append(i+': '+line);
      } else if (symbol ? symbol.test(line) : line.includes(query)) {
        append(rel+':'+i+': '+line);
      }
    }
  }

  return {parts,listing,reading,
    add(rel: string,text: string) {
      if (listing) append(rel);
      else inspect(text,rel);
      return !stopped;
    },
    finish(truncated=false) {
      if (truncated || partial || stopped) lines.push(shortened);
      if (lines.length) return lines.join('\n');
      if (reading) return 'Нет строк в указанном диапазоне.';
      return listing ? 'Нет доступных файлов исходников.' : 'Совпадений нет.';
    }
  };
}

function checkedRoot(root: unknown) {
  if (typeof root!=='string' || !path.isAbsolute(root)) throw Error(unavailable);
  const folder = path.resolve(root);
  if (folder===homedir() || systemRoots.has(folder) ||
      systemTrees.some(base=>folder===base || folder.startsWith(base+'/')) ||
      folder.split('/').some(s=>s.startsWith('.')) || !allowed(path.basename(folder))) throw Error(unavailable);
  return folder;
}

async function walkProject(root: string, {parts=[],listing=false,reading=false,snapshot=false,add}: WalkOptions) {
  const folder=checkedRoot(root);
  const until=performance.now()+(snapshot?90000:4000);
  let stopped=false, partial=false;

  async function visit(node: ProjectEntry, rel: string, depth: number): Promise<void> {
    if (performance.now()>until) { stopped=true; return; }
    if (!node.dir) {
      if (listing) { stopped=!add(rel,''); return; }
      // The optional UTF-8 BOM is removed. Escaped LF occupies as many
      // bytes in the snapshot JSON as the original CRLF.
      if (snapshot && node.stat.size>maxSnapshot+3) { stopped=true; return; }
      stopped=!add(rel,await readSource(node));
      return;
    }
    if (reading) throw Error(unavailable);
    if (depth>=32) { partial=true; return; }
    const names=[];
    const directory=await fs.opendir(node.anchor);
    for await (const item of directory) {
      if (performance.now()>until) { partial=true; break; }
      if (!allowed(item.name)) continue;
      // Include the separator when sorting so the order matches full snapshot paths.
      if (item.isDirectory()) names.push(item.name+'/');
      else if (item.isFile() && isSource(item.name)) names.push(item.name);
    }
    for (const name of names.sort()) {
      if (stopped || (partial && snapshot)) break;
      const leaf=name.replace(/\/$/,'');
      const child=rel ? rel+'/'+leaf : leaf;
      if (Buffer.byteLength(child)>1024) { partial=true; continue; }
      try { await withEntry(node,leaf,n=>visit(n,child,depth+1)); }
      catch (e) {
        // Binary files and hard links are outside the set. All other errors
        // must invalidate a snapshot, including a file replaced during a read.
        if (!snapshot || e!==excludedFile) partial=true;
      }
    }
  }

  async function descend(node: ProjectEntry,i: number): Promise<void> {
    if (i===parts.length) return visit(node,parts.join('/'),i);
    if (!node.dir) throw Error(unavailable);
    return withEntry(node,parts[i],n=>descend(n,i+1));
  }
  try {
    await withEntry(null,folder,node=>descend(node,0));
  } catch (e) {
    if (snapshot) throw Error(incomplete);
    throw Error(unavailable);
  }
  return partial || stopped;
}

async function queryProject(root: string,name: string,args: Record<string, unknown>={}) {
  const query=makeQuery(name,args);
  return query.finish(await walkProject(root,query));
}

// Count the exact JSON encoding, including escaping, brackets and commas.
function snapshotBudget() {
  let bytes=2, count=0;
  return (row: SnapshotRow)=>{
    if (row[1].length>maxSnapshot) return false;
    bytes+=Buffer.byteLength(JSON.stringify(row))+(count++ ? 1 : 0);
    return bytes<=maxSnapshot;
  };
}
const byPath=([a]: SnapshotRow,[b]: SnapshotRow)=>a<b ? -1 : a>b ? 1 : 0;

async function prepareSnapshot(root: string): Promise<Snapshot> {
  const files:SnapshotRow[]=[], fits=snapshotBudget();
  const partial=await walkProject(root,{snapshot:true,add(rel,text) {
    const row=Object.freeze([rel,text] as const);
    if (!fits(row)) return false;
    files.push(row);
    return true;
  }});
  if (partial) throw Error(incomplete);
  if (!files.length) throw Error('Подходящих исходников нет. Выбери другую папку.');
  files.sort(byPath);
  validateSnapshot(files);
  return Object.freeze(files);
}

function arrayData(a: unknown,max: number): asserts a is readonly unknown[] {
  if (!Array.isArray(a) || Object.getPrototypeOf(a)!==Array.prototype ||
      !integer(a.length,max) || Reflect.ownKeys(a).length!==a.length+1) throw Error(invalid);
  for (let i=0;i<a.length;i++) {
    const d=Object.getOwnPropertyDescriptor(a,i);
    if (!d?.enumerable || !Object.hasOwn(d,'value')) throw Error(invalid);
  }
}

function validateSnapshot(files: unknown): files is Snapshot {
  // Every row occupies at least the bytes in ["a.c",""] plus a separator.
  arrayData(files,Math.floor(maxSnapshot/10));
  const paths=new Set<string>(), folders=new Set<string>(), fits=snapshotBudget();
  for (const row of files) {
    arrayData(row,2);
    const [rel,text]=row;
    if(typeof rel!=='string')throw Error(invalid);
    const parts=relativeParts(rel);
    if (!parts.length || !isSource(parts.at(-1)) || typeof text!=='string' ||
        !fits([rel,text]) || !sourceText(text) || paths.has(rel) || folders.has(rel)) throw Error(invalid);
    paths.add(rel);
    for (let i=1;i<parts.length;i++) {
      const parent=parts.slice(0,i).join('/');
      if (paths.has(parent)) throw Error(invalid);
      folders.add(parent);
    }
  }
  return true;
}

// Never resolve missing paths against a real filesystem.
function querySnapshot(files: unknown,name: string,args: Record<string, unknown>={}) {
  if(!validateSnapshot(files))throw Error(invalid);
  const query=makeQuery(name,args);
  const prefix=query.parts.join('/');
  let found=false;
  for (const [rel,text] of [...files].sort(byPath)) {
    if (prefix && rel!==prefix && (query.reading || !rel.startsWith(prefix+'/'))) continue;
    found=true;
    if (!query.add(rel,text)) break;
  }
  if (!found) throw Error('Путь отсутствует в подборке.');
  return query.finish();
}
export {queryProject,prepareSnapshot,validateSnapshot,querySnapshot,
  checkedRoot,relativeParts,isSource,sourceText,openEntry,readSource,maxSourceBytes};
