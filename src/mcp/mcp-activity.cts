import type {ErrorSink} from '../shared/exchange-log.cjs';
import {privateDirectory,privateFile,readPrivate} from '../shared/private-files.cjs';
import type {LogEntry} from '../shared/ui-types';
import * as fs from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

type LogChange=(rows:LogEntry[])=>void;
export type Activity=ReturnType<typeof createActivity>;
export type ActivityEvent=ReturnType<Activity['begin']>;

const labels: Record<string,string>={
  start_edit_session:'Открытие сессии MCP',end_edit_session:'Завершение сессии MCP',
  project_status:'Статус проекта',open_project:'Приём проекта',close_project:'Закрытие проекта',
  check_connection:'Проверка связи с Ubuntu',list_files:'Список файлов',read_file:'Чтение файла',
  grep:'Поиск текста',find_symbol:'Поиск символа'
};
// Only use validated paths. Never put search terms, arbitrary errors, file
// contents, clipboard frames, absolute paths or protocol arguments in the log.
function describe(name: string,args: {path?:string;start_line?:number;end_line?:number}={}){
  const label=Object.hasOwn(labels,name)?labels[name]:'Запрос MCP';
  const file=args.path&&args.path!=='.'?' · '+args.path:'';
  const first=args.start_line??1;
  return label+file+(name==='read_file'?' · строки '+first+'–'+(args.end_line??first+99):'');
}

function sessionDirectory(parent:string,create:true): string;
function sessionDirectory(parent:string,create?:boolean): string|null;
function sessionDirectory(parent:string,create=false){
  return privateDirectory(parent,'Session',create);
}

function readLog(file:string): LogEntry[]{
  try{
    const bytes=readPrivate(file,524288);
    if(!bytes)return [];
    const data=JSON.parse(bytes.toString('utf8'));
    if(!Array.isArray(data))return [];
    return data.slice(-100).filter(x=>x&&typeof x.id==='string'&&typeof x.action==='string'&&
      x.action.length<=320&&Number.isSafeInteger(x.start)&&(x.end===null||Number.isSafeInteger(x.end))&&
      ['running','done','cancelled','error'].includes(x.status))
      .map(({id,action,start,end,status})=>({id,action,start,end,status}));
  }catch(e){
    if((e as NodeJS.ErrnoException).code==='ENOENT'||e instanceof SyntaxError)return [];
    throw e;
  }
}

// Several Codex windows may share a log. The lock only covers the bounded
// read/rename, never a request, a Keychain prompt or a clipboard transfer.
function updateLog(parent:string,change:LogChange){
  const dir=sessionDirectory(parent,true),file=join(dir,'activity.json'),lock=file+'.lock';
  const until=performance.now()+150;
  for(;;){
    try{fs.mkdirSync(lock,{mode:0o700});break}
    catch(e){
      if((e as NodeJS.ErrnoException).code!=='EEXIST'||performance.now()>=until)throw e;
      try{
        const st=fs.lstatSync(lock);
        if(st.isDirectory()&&!st.isSymbolicLink()&&Date.now()-st.mtimeMs>30000)fs.rmdirSync(lock);
      }catch{}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,4);
    }
  }
  const tmp=join(dir,'.log-'+randomUUID());
  try{
    const entries=readLog(file);
    change(entries);
    fs.writeFileSync(tmp,JSON.stringify(entries.slice(-100)),{mode:0o600,flag:'wx'});
    fs.renameSync(tmp,file);
  }finally{
    try{fs.unlinkSync(tmp)}catch{}
    fs.rmdirSync(lock);
  }
}

function createActivity(home?:string,{folder,onError}:{folder?:string;onError?:ErrorSink}={}){
  const parent=folder||(home&&join(home,'Library','Application Support','Clip512'));
  const entries: LogEntry[]=[];
  function change(fn:LogChange){
    fn(entries);
    if(entries.length>100)entries.shift();
    if(parent)try{updateLog(parent,fn)}catch{/* A broken log must not interrupt an approved operation. */}
  }
  function begin(action:string){
    const id=randomUUID(),start=Date.now();
    const clean=(text:string)=>[...text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu,' ')].slice(0,160).join('');
    change(rows=>rows.push({id,start,end:null,action:clean(action),status:'running'}));
    let closed=false;
    function update(status:LogEntry['status'],description?:string,cause?:unknown){
      if(closed)return false;
      if(description)action=description;
      closed=status!=='running';
      const end=status==='running'?null:Math.max(start,Date.now());
      change(rows=>{
        const row=rows.find(x=>x.id===id);
        if(!row||row.status!=='running')return;
        if(description)row.action=clean(description);
        Object.assign(row,{status,end});
      });
      // change runs twice for persistent activity. Report once, even if the
      // row was cleared or evicted while the operation was still running.
      if(status==='error'&&end!==null)onError?.({source:'mcp',action,id,elapsedMs:end-start,cause});
      return true;
    }
    return {rename:(text:string)=>update('running',text),finish:(status:LogEntry['status']='done',cause?:unknown)=>update(status,undefined,cause)};
  }
  function history(){
    const dir=parent&&sessionDirectory(parent);
    return dir?readLog(join(dir,'activity.json')):[];
  }
  return {begin,history,list:()=>entries.map(e=>({...e})),clear:()=>change(rows=>rows.splice(0))};
}
export {describe,createActivity,sessionDirectory,privateFile,readPrivate};
