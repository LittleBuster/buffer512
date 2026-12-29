// Local to the Ubuntu approval dialog. Only the result of apply() (no file
// contents) may be acknowledged to the requester.
import * as fs from 'node:fs/promises';
import {constants,type BigIntStats} from 'node:fs';
import {type} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {type ProjectEntry,checkedRoot,relativeParts,isSource,sourceText,openEntry,readSource,maxSourceBytes} from '../project/project.cjs';

const {O_WRONLY,O_CREAT,O_EXCL,O_NOFOLLOW,O_RDONLY,O_DIRECTORY}=constants;

type Inode=Pick<BigIntStats,'dev'|'ino'>;
type FileVersion=ReturnType<typeof version>;
type PinnedEntry=ProjectEntry & {privateCopy:boolean;version:FileVersion};
interface Location {parent:PinnedEntry;leaf:string;path:string}
interface Inspection {
  target:Location;
  dest:Location|null;
  entry?:PinnedEntry;
  snapshot:{before?:string;versions:FileVersion[]};
  root:PinnedEntry;
  pin(parent:ProjectEntry|null,leaf:string,dir:boolean,privateCopy?:boolean):Promise<PinnedEntry>;
  recheck():Promise<void>;
}
export interface EditOptions {rootId?:string;signal?:AbortSignal}
export interface EditState {
  path:string;
  content:string|null;
  mode:number|null;
  parents:string[];
  id:string|null;
  version:FileVersion|null;
}
export interface FileChange {state:EditState;content:string|null;mode?:number|null}
type BatchRow=Required<FileChange>;

const unavailable='Путь недоступен. Выбери обычный исходный файл или папку внутри проекта.';
const changed='После просмотра файл или папка изменились. Подготовь запрос заново.';
const oversized='Размер исходника превышает возможности текстового движка.';
class ChangeError extends Error {}
function check(ok:unknown,message=unavailable):asserts ok{if(!ok)throw new ChangeError(message)}

function partsFor(path:unknown,directory=false){
  const parts=relativeParts(path);
  check(parts.length && (directory||isSource(parts.at(-1))));
  return parts;
}
function textFor(text:unknown){
  check(typeof text==='string');
  check(Buffer.byteLength(text)<=maxSourceBytes,oversized);
  check(sourceText(text.replaceAll('\r\n','\n')),'Недопустимое содержимое исходного файла.');
  return text;
}
function replacement(before:string,oldText:unknown,newText:unknown){
  const old=textFor(oldText);
  check(old.length>0,'Нужен непустой фрагмент для замены.');
  textFor(newText);
  const pos=before.indexOf(old);
  check(pos>=0 && before.indexOf(old,pos+1)<0,'Искомый фрагмент должен встречаться ровно один раз.');
  check(oldText!==newText,'Новый фрагмент совпадает с исходным.');
  // Slicing keeps $&, $1 and similar replacement characters literal.
  return textFor(before.slice(0,pos)+newText+before.slice(pos+old.length));
}
function replaceLines(before:string,start:unknown,end:unknown,text:unknown,expected:unknown){
  // The index hashes readSource() text. Keep original bytes for untouched
  // lines, the backup and the second inspection, including CRLF separators.
  const hash=createHash('sha256').update(before.replaceAll('\r\n','\n')).digest('hex');
  check(typeof expected==='string'&&expected.toLowerCase()===hash,
    'SHA-256 файла не совпадает. Запроси актуальную версию перед правкой.');
  // Locate just the requested range, without retaining an offset per line.
  const rangeError='Проверь диапазон строк.';
  check(typeof start==='number'&&typeof end==='number'&&Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start>=1&&end>=start-1,rangeError);
  const next=(offset:number)=>{
    check(offset<before.length,rangeError);
    const lf=before.indexOf('\n',offset);
    return lf===-1?before.length:lf+1;
  };
  let from=0;
  for(let n=1;n<start;n++)from=next(from);
  let to=from;
  for(let n=start;n<=end;n++)to=next(to);
  let block=textFor(text).replaceAll('\r\n','\n');
  if(block){
    if(from>0&&before[from-1]!=='\n')block='\n'+block;
    if((to<before.length||before.endsWith('\n'))&&!block.endsWith('\n'))block+='\n';
    const eol=before.slice(from,to).match(/\r?\n/)?.[0]??before.match(/\r?\n/)?.[0];
    if(eol==='\r\n')block=block.replaceAll('\n',eol);
  }
  const result=textFor(before.slice(0,from)+block+before.slice(to));
  check(result!==before,'В запросе нет изменений.');
  return result;
}
async function absent(target:string){
  try{await fs.lstat(target)}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e}
  throw new ChangeError('Имя уже занято. Перезапись запрещена.');
}

// Inodes cannot be recycled while their descriptors are held. Between the two
// inspections also compare timestamps, which may change on link()/chmod().
const same=(a:Inode,b:Inode)=>a.dev===b.dev && a.ino===b.ino;
const version=({dev,ino,birthtimeNs,ctimeNs,mtimeNs,mode,nlink,size}:BigIntStats)=>
  ({dev,ino,birthtimeNs,ctimeNs,mtimeNs,mode,nlink,size});
const metadata=(path:string)=>fs.lstat(path,{bigint:true});
const identity=(stat:Pick<BigIntStats,'dev'|'ino'|'birthtimeNs'>)=>[stat.dev,stat.ino,stat.birthtimeNs].join(':');

async function projectIdentity(root:string){
  try{
    check(checkedRoot(root)===root);
    const node=await openEntry(null,root);
    try{
      const id=identity(await node.fd.stat({bigint:true}));
      check(identity(await metadata(root))===id,changed);
      return id;
    }finally{await node.fd.close()}
  }catch{throw Error(unavailable)}
}

const trashName='.buffer512-trash';
const backupError='Не удалось сохранить резервную копию. Проверь место и права на папку .buffer512-trash.';
function checkPrivate(stat:BigIntStats,directory:boolean){
  check(process.geteuid&&stat.uid===BigInt(process.geteuid()) && (stat.mode&0o7777n)===(directory?0o700n:0o600n) &&
    (directory?stat.isDirectory():stat.isFile()&&stat.nlink===1n),backupError);
}

// Keep every parent descriptor open through the operation. On Linux openEntry
// uses O_PATH + O_NOFOLLOW and the paths below are /proc/self/fd/<dir>/<leaf>.
// No selected descriptor needs to be kept alive while waiting for the user.
async function inspect<T>(folder:string,source:string[],destination:string[]|null,directory:boolean,
    creating:boolean|'either',rootId:string|undefined,visit:(context:Inspection)=>T|Promise<T>):Promise<T>{
  const pins:PinnedEntry[]=[];
  async function pin(parent:ProjectEntry|null,leaf:string,dir:boolean,privateCopy=false){
    const entry=await openEntry(parent,leaf);
    try{
      check(entry.dir===dir);
      const stat=await entry.fd.stat({bigint:true});
      if(privateCopy)checkPrivate(stat,dir);
      const pinned={...entry,privateCopy,version:version(stat)};
      pins.push(pinned);
      return pinned;
    }catch(error){await entry.fd.close();throw error}
  }
  async function recheck(){
    for(const entry of pins){
      const live=await metadata(entry.absolute);
      if(entry.privateCopy)checkPrivate(live,entry.dir);
      // A staging file changes directory times but must never change identity.
      check(entry.dir?same(live,entry.version):isDeepStrictEqual(version(live),entry.version),changed);
    }
  }
  try{
    const root=await pin(null,folder,true);
    if(rootId!==undefined)check(identity(root.version)===rootId,changed);
    async function locate(parts:string[]){
      let parent=root;
      for(const component of parts.slice(0,-1))parent=await pin(parent,component,true);
      const leaf=parts[parts.length-1];
      return {parent,leaf,path:join(parent.anchor,leaf)};
    }
    const target=await locate(source);
    const dest=destination?await locate(destination):null;
    let entry,before;
    if(creating==='either'){
      // Only a missing leaf may be created. Its existing parent is pinned.
      creating=await metadata(target.path).then(()=>false,e=>{if((e as NodeJS.ErrnoException).code==='ENOENT')return true;throw e});
    }
    if(creating)await absent(target.path);
    else{
      entry=await pin(target.parent,target.leaf,directory);
      if(directory){
        const dir=await fs.opendir(entry.anchor);
        try{check(!await dir.read(),'Удалить можно только пустую папку.')}
        finally{await dir.close()}
      }else{
        check(entry.stat.size<=maxSourceBytes,oversized);
        before=await readSource(entry,true);
      }
    }
    if(dest)await absent(dest.path);
    await recheck();
    const snapshot={before,versions:pins.map(n=>n.version)};
    return await visit({target,dest,entry,recheck,snapshot,root,pin});
  }finally{await Promise.all(pins.map(node=>node.fd.close()))}
}

// Keep existing versions until the user removes them. Never traverse links.
async function checkTrash(trash:PinnedEntry){
  for await(const entry of await fs.opendir(trash.anchor))
    check(!entry.isSymbolicLink(),backupError);
}

// Keep the backup pinned alongside the approved source until the final
// mutation. Every name below the unique version directory must be new.
async function saveOriginal({root,pin,recheck,snapshot}:Inspection,parts:string[]){
  check(snapshot.before!==undefined,backupError);
  const dirs=[root];
  async function newDir(parent:PinnedEntry,name:string,reuse=false){
    try{await fs.mkdir(join(parent.anchor,name),{mode:0o700})}
    catch(e){if(!reuse||(e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
    const node=await pin(parent,name,true,true);
    dirs.push(node);
    return node;
  }
  try{
    const trash=await newDir(root,trashName,true);
    await checkTrash(trash);
    const stamp=new Date().toISOString().replaceAll(':','-')+'-'+randomUUID();
    let parent=await newDir(trash,stamp);
    for(const name of parts.slice(0,-1))parent=await newDir(parent,name);
    const leaf=parts[parts.length-1],file=join(parent.anchor,leaf),pending=join(parent.anchor,'.pending');
    await recheck();
    // A short write or interrupted sync must not look like a completed copy.
    const handle=await fs.open(pending,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0o600);
    let original;
    try{
      original=await handle.stat({bigint:true});
      checkPrivate(original,false);
      await handle.writeFile(snapshot.before,'utf8');
      await handle.sync();
      const current=await metadata(pending);
      checkPrivate(current,false);
      check(same(original,current)&&current.size===BigInt(Buffer.byteLength(snapshot.before)),backupError);
      await recheck();
      await fs.link(pending,file);
      await fs.unlink(pending);
    }finally{await handle.close()}
    const copy=await pin(parent,leaf,false,true);
    check(same(original,copy.version) && copy.stat.size===Buffer.byteLength(snapshot.before) &&
      await readSource(copy,true)===snapshot.before,backupError);
    if(type()==='Linux')for(const dir of dirs.reverse()){
      // O_PATH cannot be synced directly. Reopen through the pinned descriptor.
      const fd=await fs.open(dir.anchor,O_RDONLY|O_DIRECTORY);
      try{await fd.sync()}finally{await fd.close()}
    }
    await recheck();
    return stamp;
  }catch(e){
    if(e instanceof ChangeError)throw e;
    throw new ChangeError(backupError);
  }
}

// link() refuses an existing destination, unlike rename(). Roll back the new
// name only while it still identifies the approved inode.
async function moveFile(source:string,dest:string,approved:FileVersion){
  await fs.link(source,dest);
  try{
    const to=await metadata(dest),from=await metadata(source);
    check(same(approved,to) && same(approved,from) && to.nlink===2n && from.nlink===2n &&
      from.mtimeNs===approved.mtimeNs && from.size===approved.size,changed);
    await fs.unlink(source);
  }catch(error){
    if(same(await metadata(dest),approved))await fs.unlink(dest);
    throw error;
  }
}

// Write and sync the complete contents before exposing the new name. Recheck
// the approved source immediately before replacing it and never clobber a
// concurrent creation. Failed staging leaves the original intact.
async function writeFile({target,entry,recheck}:Pick<Inspection,'target'|'entry'|'recheck'>,text:string,mode?:number){
  const temp=join(target.parent.anchor,'.b512-'+randomUUID());
  const file=await fs.open(temp,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0o600);
  let staged;
  try{
    staged=await file.stat({bigint:true});
    const stagedId=identity(staged);
    await file.writeFile(text,'utf8');
    if(mode!==undefined)await file.chmod(mode);
    else if(entry)await file.chmod(entry.stat.mode&0o777);
    await file.sync();
    const current=await metadata(temp);
    check(same(current,staged)&&current.nlink===1n,changed);
    await recheck();
    if(entry){
      await fs.rename(temp,target.path);
      staged=null;
    }else await fs.link(temp,target.path);
    return stagedId;
  }finally{
    await file.close();
    if(staged&&same(await metadata(temp),staged))await fs.unlink(temp);
  }
}

function preview(name:string,path:string,newPath:unknown,before?:string,after?:string){
  const block=(title:string,text?:string)=>{
    check(text!==undefined);
    return title+' · '+Buffer.byteLength(text)+' Б\n'+text;
  };
  switch(name){
    case 'create_file':return 'Создать файл «'+path+'»\n\n'+block('Содержимое',after);
    case 'edit_file':return 'Изменить файл «'+path+'»\n\n'+block('До',before)+'\n\n'+block('После',after);
    case 'delete_file':return 'Удалить файл «'+path+'»\n\n'+block('Удаляемое содержимое',before);
    case 'rename_file':return 'Переместить файл «'+path+'» в «'+newPath+'» без перезаписи.';
    case 'create_directory':return 'Создать папку «'+path+'».';
    case 'remove_directory':return 'Удалить пустую папку «'+path+'».';
    default:throw new ChangeError(unavailable);
  }
}

async function prepareChange(root:string,name:string,args:unknown,options?:{recoverable?:boolean;rootId?:string}){
  try{
    const recoverable=options!==undefined;
    const rootId=options?.rootId;
    if(recoverable)check(options?.recoverable===true&&typeof rootId==='string'&&rootId.length>0,changed);
    const sessionOnly=['copy_file','append_file','edit_lines'].includes(name);
    check(sessionOnly?recoverable:
      ['create_file','edit_file','delete_file','rename_file','create_directory','remove_directory'].includes(name));
    check(args&&typeof args==='object');
    const {path,new_path:newPath,content,old_text:oldText,new_text:newText,
      start_line:start,end_line:end,expected_sha256:hash}=args as Record<string,unknown>;
    check(typeof path==='string');
    const directory=name==='create_directory'||name==='remove_directory';
    const creating=name==='create_file'||name==='create_directory';
    const folder=checkedRoot(root);
    check(folder===root);
    const source=partsFor(path,directory);
    const dest=name==='rename_file'||name==='copy_file'?partsFor(newPath):null;
    const inspectNow=<T,>(visit:(context:Inspection)=>T|Promise<T>)=>inspect(folder,source,dest,directory,creating,rootId,visit);
    const approved=await inspectNow(({snapshot})=>snapshot);
    let after:string|undefined;
    const before=approved.before??'';
    if(name==='create_file')after=textFor(content);
    if(name==='edit_file')after=replacement(before,oldText,newText);
    if(name==='append_file'){
      check(textFor(content).length>0,'Нужен непустой текст для добавления.');
      after=textFor(before+content);
    }
    if(name==='edit_lines')after=replaceLines(before,start,end,newText,hash);
    let used=false;
    async function apply(){
      check(!used,'Этот запрос уже использован.');
      used=true;
      try{
        await inspectNow(async context=>{
          const {snapshot,target,entry,dest}=context;
          check(isDeepStrictEqual(snapshot,approved),changed);
          if(recoverable&&['edit_file','append_file','edit_lines','delete_file'].includes(name))
            await saveOriginal(context,source);
          switch(name){
            case 'create_file':case 'edit_file':case 'append_file':case 'edit_lines':
              check(after!==undefined);
              await writeFile(context,after);break;
            case 'copy_file':
              check(dest&&snapshot.before!==undefined);
              await writeFile({target:dest,recheck:context.recheck},snapshot.before);break;
            case 'delete_file':await fs.unlink(target.path);break;
            case 'rename_file':check(dest&&entry);await moveFile(target.path,dest.path,entry.version);break;
            case 'create_directory':await fs.mkdir(target.path,{mode:0o700});break;
            case 'remove_directory':await fs.rmdir(target.path);break;
          }
        });
      }catch(e){
        if(e instanceof ChangeError)throw e;
        throw Error('Не удалось применить изменение. Проверь путь и права доступа, затем повтори просмотр.');
      }
    }
    return Object.freeze({preview:recoverable?'':preview(name,path,newPath,approved.before,after),apply});
  }catch(e){
    if(e instanceof ChangeError)throw e;
    throw Error(unavailable);
  }
}
// Multi-file operations hold no descriptors across collection of a plan.
// Compare parent identities (their mtimes change when staging siblings) and
// the exact bytes and version of each leaf before every mutation.
function editState(path:string,{entry,snapshot}:Inspection):EditState{
  const parents=entry?snapshot.versions.slice(0,-1):snapshot.versions;
  return {path,content:snapshot.before??null,mode:entry?entry.stat.mode&0o777:null,
    parents:parents.map(identity),id:entry?identity(entry.version):null,version:entry?.version??null};
}
async function readEditState(root:string,path:string,rootId:string){
  try{
    check(typeof rootId==='string'&&rootId&&checkedRoot(root)===root);
    return await inspect(root,partsFor(path),null,false,'either',rootId,ctx=>editState(path,ctx));
  }catch(e){if(e instanceof ChangeError)throw e;throw new ChangeError(unavailable)}
}
async function applyEditBatch(root:string,changes:FileChange[],{rootId,signal}:EditOptions={}){
  const done:BatchRow[]=[],versions:Record<string,string>=Object.create(null);
  async function visit<T>(state:EditState,undo:boolean,fn:(context:Inspection,parts:string[])=>T|Promise<T>){
    const parts=partsFor(state.path);
    return inspect(root,parts,null,false,state.content===null,rootId,ctx=>{
      const current=editState(state.path,ctx);
      check(current.content===state.content&&current.mode===state.mode&&current.id===state.id&&
        isDeepStrictEqual(current.parents,state.parents)&&
        (undo||isDeepStrictEqual(current.version,state.version)),changed);
      if(!undo)signal?.throwIfAborted();
      return fn(ctx,parts);
    });
  }
  async function apply({state,content,mode}:BatchRow,undo:boolean){
    return visit(state,undo,async ctx=>{
      let id=null;
      if(content===null)await fs.unlink(ctx.target.path);
      else id=await writeFile(ctx,content,mode??undefined);
      if(!undo)done.push({state:{path:state.path,parents:state.parents,id,content,mode,version:null},
        content:state.content,mode:state.mode});
    });
  }
  try{
    check(typeof rootId==='string'&&rootId&&checkedRoot(root)===root);
    check(Array.isArray(changes));
    const paths=new Set<string>(),pending:BatchRow[]=[];
    for(const {state,content,mode:requested} of changes){
      check(!paths.has(state.path),'Путь повторяется в наборе изменений.');
      paths.add(state.path);
      const mode=content===null?null:requested??state.mode??0o600;
      if(content!==null){
        textFor(content);
        check(typeof mode==='number'&&Number.isInteger(mode)&&mode>=0&&mode<=0o777);
      }
      await visit(state,false,()=>{});
      if(state.content!==content||mode!==state.mode)pending.push({state,content,mode});
    }
    // Secure all backups before the first write. If capacity or permissions
    // fail, no source path is touched.
    for(const {state} of pending)if(state.content!==null)
      versions[state.path]=await visit(state,false,saveOriginal);
    for(const row of pending)await apply(row,false);
    signal?.throwIfAborted();
    return {versions};
  }catch(e){
    let failed=false;
    for(const row of done.reverse()){
      try{await apply(row,true)}catch{failed=true}
    }
    if(failed)throw new ChangeError('Откат неполный. Проверь файлы на Ubuntu и копии в .buffer512-trash.');
    if(signal?.aborted)throw new ChangeError('Операция отменена.');
    if(e instanceof ChangeError)throw e;
    throw new ChangeError('Изменения не применены. Проверь доступ к файлам.');
  }
}
export {prepareChange,projectIdentity,readEditState,applyEditBatch,ChangeError};
