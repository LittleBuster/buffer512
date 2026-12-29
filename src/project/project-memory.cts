// Deliberately separate durable project notes from the disposable source index.
import fs from 'node:fs/promises';
import {join,basename} from 'node:path';
import {homedir} from 'node:os';
import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {databaseName,type ProjectOptions} from './project-index.cjs';
import {projectIdentity} from '../edits/project-change.cjs';
import {parseMemory,memoryReadOnly,topics,type MemoryRequest} from './memory-tools.cjs';

type WriteRequest = Extract<MemoryRequest, {name:'memory_save'|'memory_delete'}>;
type ReadRequest = Exclude<MemoryRequest, WriteRequest>;
function writing(request: MemoryRequest): request is WriteRequest {
  return !memoryReadOnly(request.name);
}

class MemoryError extends Error {}
function ensure(value: unknown,message='Недоступна база памяти проекта на Ubuntu.'): asserts value {
  if(!value)throw new MemoryError(message);
}
const meta='id,topic,title,path,revision,updated';
const folded=(s: string)=>s.normalize('NFC').toLowerCase();
const bytes=(value: unknown)=>Buffer.byteLength(JSON.stringify(value));
async function openNotes(root: string,id: string,home: string,writing: boolean){
  const {DatabaseSync}:typeof import('node:sqlite')=require('node:sqlite');
  let dir=home;
  for(const name of ['.local','share','buffer512','memory']){
    dir=join(dir,name);
    if(writing)try{await fs.mkdir(dir,{mode:0o700})}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
    const st=await fs.lstat(dir).catch(e=>{if(e.code!=='ENOENT')throw e});
    if(!st&&!writing)return null;
    ensure(st?.isDirectory()&&st.uid===process.geteuid?.()&&!(st.mode&(['.local','share'].includes(name)?0o022:0o077)));
  }
  const file=join(dir,databaseName(root,id));
  if(writing)try{const fd=await fs.open(file,'wx',0o600);await fd.close()}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
  for(const suffix of ['','-journal','-wal','-shm']){
    const st=await fs.lstat(file+suffix).catch(e=>{if(e.code!=='ENOENT')throw e});
    if(!st&&!suffix&&!writing)return null;
    if(st)ensure(st.isFile()&&st.nlink===1&&st.uid===process.geteuid?.()&&!(st.mode&0o077));
  }
  const db=new DatabaseSync(file,{allowExtension:false,readOnly:!writing});
  try{
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=1000;');
    if(writing)db.exec('PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS notes('+
      'id TEXT PRIMARY KEY,topic TEXT,title TEXT,path TEXT,body TEXT,revision INTEGER,updated TEXT,search TEXT);'+
      'CREATE INDEX IF NOT EXISTS by_topic ON notes(topic,updated DESC)');
    return db;
  }catch(e){db.close();throw e}
}
function readNotes(db: DatabaseSync|null,root: string,{name,args:a}: ReadRequest){
  if(name==='project_context'){
    const groups=[];
    let total=0;
    if(db)for(const topic of topics){
      const count=Number(db.prepare('SELECT count(*) n FROM notes WHERE topic=?').get(topic)!.n);
      if(!count)continue;
      total+=count;
      const latest=db.prepare('SELECT '+meta+',substr(body,1,320) preview FROM notes WHERE topic=? ORDER BY updated DESC,rowid DESC LIMIT 1').get(topic);
      groups.push({topic,count,latest});
    }
    return {project:basename(root),total,groups};
  }
  if(name==='memory_get'){
    const note=db?.prepare('SELECT '+meta+',body FROM notes WHERE id=?').get(a.id);
    ensure(note,'Запись не найдена в этом проекте.');
    return note;
  }
  const offset=a.offset??0,limit=a.limit??20;
  const rows=db?.prepare('SELECT '+meta+',substr(body,1,160) preview FROM notes WHERE '+
    '(? IS NULL OR topic=?) AND (? IS NULL OR path=? OR substr(path,1,length(?)+1)=?||\'/\') AND instr(search,?)>0 '+
    'ORDER BY updated DESC,rowid DESC LIMIT ? OFFSET ?')
    .all(a.topic??null,a.topic??null,...Array(4).fill(a.path??null),folded(a.query??''),limit+1,offset)??[];
  const items=[];
  let size=0;
  for(const row of rows){
    if(items.length===limit||(size+=bytes(row)+1)>24000)break;
    items.push(row);
  }
  return {items,...(items.length<rows.length?{nextOffset:offset+items.length}:{})};
}
function writeNote(db: DatabaseSync,{name,args:a}: WriteRequest){
  const id=a.id??randomUUID();
  const old=a.id?db.prepare('SELECT revision FROM notes WHERE id=?').get(id):undefined;
  if(a.id)ensure(old&&old.revision===a.expected_revision,'Заметка отсутствует или изменилась. Запроси её заново.');
  if(name==='memory_delete'){
    db.prepare('DELETE FROM notes WHERE id=?').run(id);
    return {id,deleted:true};
  }
  if(!old)ensure(Number(db.prepare('SELECT count(*) n FROM notes').get()!.n)<4096,'Достигнут предел в 4096 заметок на проект.');
  const revision=Number(old?.revision??0)+1;
  const search=folded([a.title,a.path,a.body].join('\n'));
  db.prepare('INSERT INTO notes(id,topic,title,path,body,revision,updated,search) VALUES(?,?,?,?,?,?,?,?) '+
    'ON CONFLICT(id) DO UPDATE SET topic=excluded.topic,title=excluded.title,path=excluded.path,'+
    'body=excluded.body,revision=excluded.revision,updated=excluded.updated,search=excluded.search')
    .run(id,a.topic,a.title,a.path??null,a.body,revision,new Date().toISOString(),search);
  return {id,revision,created:!old};
}
async function runMemory(root: string,name: string,args: unknown,{rootId,signal,home=homedir()}: ProjectOptions){
  const request=parseMemory(name,args);
  async function check(){
    ensure(rootId&&rootId===await projectIdentity(root),'Выбранная папка изменилась.');
    signal?.throwIfAborted();
  }
  await check();
  const db=await openNotes(root,rootId,home,writing(request));
  try{
    await check();
    if(!writing(request))return readNotes(db,root,request);
    ensure(db);
    db.exec('BEGIN IMMEDIATE');
    try{
      const answer=writeNote(db,request);
      db.exec('COMMIT');
      return answer;
    }catch(e){db.exec('ROLLBACK');throw e}
  }finally{db?.close()}
}
export {runMemory,MemoryError};
