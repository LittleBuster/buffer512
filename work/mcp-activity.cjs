'use strict';
const fs=require('node:fs');
const {join}=require('node:path');
const {randomUUID}=require('node:crypto');

const labels={
  project_status:'Статус проекта',open_project:'Приём проекта',close_project:'Закрытие проекта',
  check_connection:'Проверка связи с Ubuntu',list_files:'Список файлов',read_file:'Чтение файла',
  grep:'Поиск текста',find_symbol:'Поиск символа'
};
// Only use validated paths. Never put search terms, arbitrary errors, file
// contents, clipboard frames, absolute paths or protocol arguments in the log.
function describe(name,args={}){
  const label=Object.hasOwn(labels,name)?labels[name]:'Запрос MCP';
  const file=args.path&&args.path!=='.'?' · '+args.path:'';
  const first=args.start_line??1;
  return label+file+(name==='read_file'?' · строки '+first+'–'+(args.end_line??first+99):'');
}

function directory(home){
  const parent=join(home,'Library','Application Support','Clip512');
  const dir=join(parent,'Session');
  for(const path of [parent,dir]){
    try{fs.mkdirSync(path,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
    const st=fs.lstatSync(path);
    if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&(path===dir?0o077:0o022)))
      throw Error('Небезопасный каталог журнала.');
  }
  return dir;
}

function readLog(file){
  let fd;
  try{
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o077)||st.size>524288)
      throw Error('Недоступный журнал.');
    const data=JSON.parse(fs.readFileSync(fd,'utf8'));
    if(!Array.isArray(data))return [];
    return data.slice(-100).filter(x=>x&&typeof x.id==='string'&&typeof x.action==='string'&&
      x.action.length<=320&&Number.isSafeInteger(x.start)&&(x.end===null||Number.isSafeInteger(x.end))&&
      ['running','done','cancelled','error'].includes(x.status));
  }catch(e){
    if(e.code==='ENOENT'||e instanceof SyntaxError)return [];
    throw e;
  }finally{if(fd!==undefined)fs.closeSync(fd)}
}

// Several Codex windows may share a log. The lock only covers the bounded
// read/rename, never a request, a Keychain prompt or a clipboard transfer.
function updateLog(home,change){
  const dir=directory(home),file=join(dir,'activity.json'),lock=file+'.lock';
  const until=performance.now()+150;
  for(;;){
    try{fs.mkdirSync(lock,{mode:0o700});break}
    catch(e){
      if(e.code!=='EEXIST'||performance.now()>=until)throw e;
      try{if(Date.now()-fs.lstatSync(lock).mtimeMs>30000)fs.rmdirSync(lock)}catch{}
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

function createActivity(home){
  const entries=[];
  function change(fn){
    fn(entries);
    if(entries.length>100)entries.shift();
    if(home)try{updateLog(home,fn)}catch{/* A broken log must not interrupt an approved operation. */}
  }
  function begin(action){
    const id=randomUUID(),start=Date.now();
    const clean=text=>[...text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu,' ')].slice(0,160).join('');
    change(rows=>rows.push({id,start,end:null,action:clean(action),status:'running'}));
    function update(status,description){
      const end=status==='running'?null:Math.max(start,Date.now());
      change(rows=>{
        const row=rows.find(x=>x.id===id);
        if(!row||row.status!=='running')return;
        if(description)row.action=clean(description);
        Object.assign(row,{status,end});
      });
    }
    return {rename:text=>update('running',text),finish:(status='done')=>update(status)};
  }
  return {begin,list:()=>entries.map(e=>({...e})),clear:()=>change(rows=>rows.splice(0))};
}
module.exports={describe,createActivity};
