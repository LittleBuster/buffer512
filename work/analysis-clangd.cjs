'use strict';
// No project cwd, .clangd, build database, driver command, plugin or flags.
// clangd receives only selected source copies, in a fresh private directory.
const fs=require('node:fs/promises');
const {rmSync}=require('node:fs');
const {join}=require('node:path');
const {pathToFileURL}=require('node:url');
const {spawn}=require('node:child_process');
const {packaged,bundledTool}=require('./bundled-llvm.cjs');
const unavailable=packaged?'Встроенный clangd не завершил анализ. Проверь целостность Buffer512 и права запуска в кэше.':
  'Нужен системный clangd с поддержкой LLVM VFS. На Ubuntu установи пакет clangd.';
async function executable(){
  const embedded=await bundledTool('clangd');
  if(embedded)return embedded;
  for(const name of ['clangd',...Array.from({length:11},(_,n)=>'clangd-'+(24-n))]){
    const target='/usr/bin/'+name;
    try{await fs.access(target,fs.constants.X_OK);return target}catch{}
  }
}

// The clangd LSP can serve diagnostics and type information during one session.
// Only responses for the requested file and hover position are accepted.
function consult(exe,temp,document,text,language,position,signal){
  signal?.throwIfAborted();
  const uri=pathToFileURL(document).href;
  return new Promise((resolve,reject)=>{
    const child=spawn(exe,['--background-index=false','--enable-config=false','--clang-tidy=false',
      '--compile-commands-dir='+temp,'--pch-storage=disk','--header-insertion=never','--log=error','-j=1'],{
        cwd:temp,env:{PATH:'/usr/bin:/bin',HOME:temp,TMPDIR:join(temp,'cache'),LANG:'C',
          XDG_CONFIG_HOME:temp,XDG_CACHE_HOME:temp},stdio:['pipe','pipe','pipe']});
    const abort=()=>stop(Error('Анализ отменён.'));
    const kill=()=>child.kill('SIGKILL');
    process.once('exit',kill);
    let pending=Buffer.alloc(0),remaining=2*1024*1024,errors='',sent=false,done=false,failure,diagnostics,hover;
    const timeout=setTimeout(()=>stop(Error('Время ожидания clangd истекло.')),15000);
    function stop(error){
      if(done)return;
      done=true;
      failure=error;
      clearTimeout(timeout);
      signal?.removeEventListener('abort',abort);
      child.stdin.destroy();
      child.kill('SIGKILL');
    }
    function send(method,params,id){
      const body=JSON.stringify({jsonrpc:'2.0',id,method,params});
      child.stdin.write('Content-Length: '+Buffer.byteLength(body)+'\r\n\r\n'+body);
    }
    function receive(m){
      if(m.id===1&&!sent){
        if(!m.result?.capabilities)throw Error();
        sent=true;
        send('initialized',{});
        send('textDocument/didOpen',{textDocument:{uri,languageId:language,version:1,text}});
        // A hover reply also verifies that an empty diagnostics list really
        // corresponds to a parsed translation unit, not an AST build failure.
        send('textDocument/hover',{textDocument:{uri},position:position||{line:0,character:0}},2);
      }else if(m.id===2){
        if(m.error)throw Error();
        hover=m.result?.contents?.value||'';
      }else if(m.method==='textDocument/publishDiagnostics'&&m.params?.uri===uri&&Array.isArray(m.params.diagnostics)){
        diagnostics=m.params.diagnostics;
      }
      if(hover!==undefined&&diagnostics!==undefined)stop();
    }
    child.stdout.on('data',data=>{
      if(done)return;
      remaining-=data.length;
      if(remaining<0)return stop(Error('Слишком много данных от clangd.'));
      pending=Buffer.concat([pending,data]);
      try{
        while(!done){
          const end=pending.indexOf('\r\n\r\n');
          if(end<0)return;
          const len=Number(pending.subarray(0,end).toString().match(/Content-Length:\s*(\d+)/i)?.[1]);
          if(!Number.isSafeInteger(len)||len<=0||len>2*1024*1024)throw Error();
          if(pending.length<end+4+len)return;
          const msg=JSON.parse(pending.subarray(end+4,end+4+len));
          pending=pending.subarray(end+4+len);
          receive(msg);
        }
      }catch{stop(Error(unavailable))}
    });
    child.stderr.on('data',chunk=>{if(errors.length<4096)errors+=chunk.toString().slice(0,4096)});
    child.on('error',()=>stop(Error(unavailable)));
    child.stdin.on('error',()=>stop(Error(unavailable)));
    child.on('close',()=>{
      process.removeListener('exit',kill);
      if(!done)stop(Error(unavailable));
      if(failure||/BeginSourceFile\(\) failed|invalid virtual filesystem/i.test(errors))reject(failure||Error(unavailable));
      else resolve({diagnostics,hover});
    });
    signal?.addEventListener('abort',abort,{once:true});
    send('initialize',{processId:process.pid,rootUri:pathToFileURL(temp).href,capabilities:{}},1);
  });
}

async function clangd({main,files,config,language,position,signal}){
  signal?.throwIfAborted();
  let exe;
  try{exe=await executable()}catch{
    return {available:false,error:'Не удалось распаковать встроенный clangd. Проверь место на диске и целостность Buffer512.'};
  }
  if(!exe)return {available:false,error:unavailable};
  signal?.throwIfAborted();
  const temp=await fs.mkdtemp(join(await fs.realpath('/tmp'),'b512-clangd-'));
  const cleanup=()=>{try{rmSync(temp,{force:true,recursive:true})}catch{}};
  process.once('exit',cleanup);
  try{
    const src=join(temp,'sources'),cache=join(temp,'cache');
    await fs.mkdir(src,{mode:0o700});
    await fs.mkdir(cache,{mode:0o700});
    const overlay=join(temp,'filesystem.json');
    // Without fallthrough even absolute includes, macro-generated paths and
    // __has_include can only address these private snapshots and clangd's PCH.
    const roots=[src,cache].map(name=>({type:'directory-remap',name,'external-contents':name}));
    await fs.writeFile(overlay,JSON.stringify({version:0,fallthrough:false,roots}),{mode:0o600});
    const cpp=language==='cpp';
    const names=new Map([...files.keys()].map((path,i)=>[path,path===main?(cpp?'main.cpp':'main.c'):'header'+i+'.h']));
    const doc=join(src,names.get(main));
    let text,unresolved=0;
    for(const [path,file] of files){
      signal?.throwIfAborted();
      const lines=file.text.split('\n');
      for(const {line,resolved} of file.includes){
        const name=names.get(resolved);
        if(!name)unresolved++;
        // Use generated, flat header names. Preserve line numbering, including
        // backslash continuations, without ever giving clangd a project path.
        let end=line;
        while(end<lines.length&&lines[end-1].endsWith('\\'))end++;
        lines[line-1]='#include "'+(name||'unresolved.h')+'"';
        for(let i=line;i<end;i++)lines[i]='';
      }
      const copy=lines.join('\n');
      if(path===main)text=copy;
      await fs.writeFile(join(src,names.get(path)),copy,{mode:0o600,flag:'wx'});
    }
    const argv=['/usr/bin/clang',cpp?'-xc++':'-xc',cpp?'-std=gnu++17':'-std=gnu11','-nostdinc',
      '-fno-modules','-ivfsoverlay',overlay,'-I'+src,'-fsyntax-only','-ferror-limit=64'];
    if(config.size){
      const header=join(src,'kconfig.h');
      await fs.writeFile(header,[...config].map(([key,v])=>'#define '+key+' '+v).join('\n')+'\n',{mode:0o600});
      argv.push('-include',header);
    }
    argv.push(doc);
    await fs.writeFile(join(temp,'compile_commands.json'),JSON.stringify([{directory:src,file:doc,arguments:argv}]),{mode:0o600});
    const result=await consult(exe,temp,doc,text,language,position,signal);
    const clean=(s,n)=>String(s).replaceAll(temp,'<анализ>').replace(/[\p{Cc}\p{Cf}]/gu,c=>c==='\n'?c:' ').slice(0,n);
    return {available:true,unresolved,hover:clean(result.hover,3000),
      diagnostics:result.diagnostics.map(d=>({
        line:d.range.start.line+1,column:d.range.start.character+1,
        severity:({1:'error',2:'warning',3:'information',4:'hint'})[d.severity]||'unknown',
        code:clean(d.code??'',100),message:clean(d.message,800)
      }))};
  }catch(error){
    signal?.throwIfAborted();
    return {available:false,error:error.message==='Время ожидания clangd истекло.'?error.message:unavailable};
  }finally{
    await fs.rm(temp,{force:true,recursive:true});
    process.removeListener('exit',cleanup);
  }
}
module.exports={clangd};
