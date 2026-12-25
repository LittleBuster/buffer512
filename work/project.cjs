'use strict';
// Local preview only. The caller owns the folder selection and approval dialog.
const fs = require('node:fs/promises');
const {O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK} = require('node:fs').constants;
const path = require('node:path');
const {homedir, type} = require('node:os');
const {TextDecoder} = require('node:util');

const linux = type() === 'Linux';
const maxFile = 1024 * 1024;
const maxOutput = 32 * 1024;
const shortened = '… Вывод сокращён. Уточни путь, запрос или диапазон строк.';
const unavailable = 'Путь недоступен. Выбери обычный файл исходников или папку внутри проекта.';
const badArgs = 'Проверь параметры запроса к проекту.';
const source = /\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|inl|inc|ipp|s|asm|ld|dts|dtsi|m|mm|swift|go|rs|java|kt|cs|py|rb|sh|bash|js|mjs|cjs|jsx|ts|tsx|vue|css|scss|html|sql|lua|mk|cmake|md|rst|txt)$/i;
const special = /^(?:Makefile|GNUmakefile|Kbuild|Kconfig|CMakeLists\.txt|README|LICENSE|COPYING)$/i;
const ignored = /^(?:build|dist|out|target|node_modules|coverage|vendor|__pycache__|CMakeFiles|cmake-build-.*|logs?|cache|generated|artifacts|bin|obj)$/i;
const sensitive = /(?:^|[-_. ])(?:secrets?|credentials?|passwords?|passwd|tokens?|private[-_]?key|keys?|id_rsa|id_ed25519|env|config|settings|auth[-_]?data|logs?)(?:[-_. ]|$)/i;
const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const integer = (n, max) => Number.isSafeInteger(n) && n >= 1 && n <= max;
const allowed = s => s && !s.startsWith('.') && !s.includes('\\') && !unsafe.test(s) &&
  !ignored.test(s) && !sensitive.test(s) && Buffer.byteLength(s) <= 255;
const isSource = s => source.test(s) || special.test(s);

function validate(name, args) {
  const fields = {
    list_files:['path','limit'], read_file:['path','start_line','end_line'],
    grep:['path','limit','query'], find_symbol:['path','limit','symbol']
  };
  if (typeof name !== 'string' || !Object.hasOwn(fields,name) ||
      !args || Object.getPrototypeOf(args)!==Object.prototype ||
      Object.keys(args).some(k => !fields[name].includes(k))) throw Error(badArgs);
  const {path:rel='.', start_line:start=1, end_line:end=start+99,
    limit=name==='list_files'?100:30, query, symbol} = args;
  const parts = rel==='.' ? [] : typeof rel==='string' ? rel.split('/') : null;
  if (!parts || Buffer.byteLength(rel)>1024 || parts.length>32 || !parts.every(allowed)) throw Error(unavailable);
  if (!integer(limit,name==='list_files'?200:100) || !integer(start,10_000_000) ||
      (args.end_line!==undefined && !integer(end,10_000_000)) || end<start || end-start>=300 ||
      (name==='read_file' && !parts.length) ||
      (name==='grep' && (typeof query!=='string' || !query.length || [...query].length>256 || unsafe.test(query))) ||
      (name==='find_symbol' && (typeof symbol!=='string' || !/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(symbol)))) {
    throw Error(badArgs);
  }
  return {parts, start, end, limit};
}

// Ubuntu has no openat() binding in Node. Walk one component at a time relative to
// pinned directory descriptors. O_PATH on Linux x86-64 lets us reject links and
// devices before opening anything for reading. A missing procfs fails closed.
const O_PATH = 0x200000;
async function withEntry(parent, leaf, fn) {
  const target = parent ? path.join(parent.anchor,leaf) : leaf;
  const absolute = parent ? path.join(parent.absolute,leaf) : leaf;
  const before = await fs.lstat(target);
  const dir = before.isDirectory();
  if (!dir && (!parent || !before.isFile() || !isSource(leaf) || before.nlink!==1)) throw Error(unavailable);
  const flags = linux ? O_PATH : O_RDONLY | O_NONBLOCK | (dir?O_DIRECTORY:0);
  const fd = await fs.open(target, flags | O_NOFOLLOW);
  try {
    const stat = await fd.stat();
    if (before.ino!==stat.ino || before.dev!==stat.dev || (parent && stat.dev!==parent.stat.dev) ||
        (dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink!==1)) throw Error(unavailable);
    const anchor = linux ? '/proc/self/fd/'+fd.fd : absolute;
    if ((linux ? await fs.readlink(anchor) : await fs.realpath(anchor)) !== absolute) throw Error(unavailable);
    return await fn({stat, dir, anchor, absolute, fd});
  } finally { await fd.close(); }
}

async function readSource(node) {
  const {stat, anchor} = node;
  const fd = linux ? await fs.open(anchor, O_RDONLY | O_NONBLOCK) : node.fd;
  try {
    const data = Buffer.alloc(stat.size);
    for (let offset=0; offset<data.length;) {
      const {bytesRead} = await fd.read(data,offset,data.length-offset,offset);
      if (!bytesRead) throw Error(unavailable);
      offset += bytesRead;
    }
    const after = await fd.stat();
    if (after.dev!==stat.dev || after.ino!==stat.ino || after.nlink!==1 ||
        after.size!==stat.size || after.ctimeMs!==stat.ctimeMs) throw Error(unavailable);
    const text = new TextDecoder('utf-8',{fatal:true}).decode(data).replaceAll('\r\n','\n');
    if (unsafe.test(text.replace(/[\n\t]/g,''))) throw Error(unavailable);
    return text;
  } finally { if (linux) await fd.close(); }
}

async function queryProject(root, name, args={}) {
  const {parts, start, end, limit} = validate(name,args);
  if (typeof root!=='string' || !path.isAbsolute(root)) throw Error(unavailable);
  const folder = path.resolve(root);
  if (folder==='/' || folder===homedir() || /^\/(?:dev|sys|proc|etc|run)(?:\/|$)/.test(folder) ||
      folder.split('/').some(s=>s.startsWith('.')) || !allowed(path.basename(folder))) throw Error(unavailable);

  const listing = name==='list_files', reading = name==='read_file';
  const symbol = name==='find_symbol' && new RegExp('(?<![A-Za-z0-9_$])'+args.symbol.replaceAll('$','\\$')+'(?![A-Za-z0-9_$])');
  const until = performance.now()+4000;
  const oversized = Error('Размер файла превышает 1 МиБ.');
  let entries=4096, bytes=16*1024*1024, remaining=maxOutput-Buffer.byteLength(shortened)-1;
  let stopped=false, partial=false;
  const lines=[];
  function append(line) {
    if (!reading && lines.length===limit) { stopped=true; return; }
    const size = Buffer.byteLength(line);
    if (size>remaining) {
      // Only split a row when it is too large to return even by itself.
      if (!lines.length) lines.push(Buffer.from(line).subarray(0,remaining).toString().replace(/\uFFFD$/,''));
      stopped=true;
      return;
    }
    lines.push(line);
    remaining-=size+1;
  }
  function inspect(text, rel) {
    let pos=0;
    for (let i=1; pos<text.length && !stopped; i++) {
      if (reading && i>end) { if (args.end_line===undefined) partial=true; break; }
      const next=text.indexOf('\n',pos);
      const line=text.slice(pos,next<0?text.length:next);
      pos=next<0?text.length:next+1;
      if (reading) {
        if (i>=start) append(i+': '+line);
      } else if (symbol ? symbol.test(line) : line.includes(args.query)) {
        append(rel+':'+i+': '+line);
      }
    }
  }

  async function visit(node, rel, depth, direct=false) {
    if (performance.now()>until) { stopped=true; return; }
    if (!node.dir) {
      if (listing) { append(rel); return; }
      if (node.stat.size>maxFile) {
        if (direct) throw oversized;
        partial=true;
        return;
      }
      bytes-=node.stat.size;
      if (bytes<0) { stopped=true; return; }
      inspect(await readSource(node),rel);
      return;
    }
    if (reading) throw Error(unavailable);
    if (depth>=32) { partial=true; return; }
    const names=[];
    const directory=await fs.opendir(node.anchor);
    for await (const item of directory) {
      if (entries<=0 || performance.now()>until) { partial=true; break; }
      entries--;
      if (allowed(item.name) && (item.isDirectory() || (item.isFile() && isSource(item.name)))) names.push(item.name);
    }
    for (const leaf of names.sort()) {
      if (stopped) break;
      const child=rel ? rel+'/'+leaf : leaf;
      if (Buffer.byteLength(child)>1024) { partial=true; continue; }
      try { await withEntry(node,leaf,n=>visit(n,child,depth+1)); }
      catch { partial=true; } // Omit unreadable, non-text and concurrently replaced entries.
    }
  }

  async function descend(node,i) {
    if (i===parts.length) return visit(node,parts.join('/'),i,true);
    if (!node.dir) throw Error(unavailable);
    return withEntry(node,parts[i],n=>descend(n,i+1));
  }
  try {
    await withEntry(null,folder,node=>descend(node,0));
  } catch (e) {
    if (e===oversized) throw e;
    throw Error(unavailable);
  }
  if (partial || stopped) lines.push(shortened);
  if (lines.length) return lines.join('\n');
  if (reading) return 'Нет строк в указанном диапазоне.';
  return listing ? 'Нет доступных файлов исходников.' : 'Совпадений нет.';
}
module.exports={queryProject};
