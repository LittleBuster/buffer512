// No project cwd, .clangd, build database, driver command, plugin or flags.
// clangd receives only selected source copies, in a fresh private directory.
import fs from 'node:fs/promises';
import {rmSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {packaged,bundledTool} from './bundled-llvm.cjs';
import type {SourceUnit} from './analysis-pp.cjs';
import type {AnalysisProfile} from './analysis-tools.cjs';
import {readLayout,type LayoutRequest,type Layout} from './record-layout.cjs';

export interface Position {line: number; character: number}
export interface TextEdit {range:{start:Position; end:Position};newText:string}
type Language = 'cpp'|'c';
const targets:Record<NonNullable<AnalysisProfile['arch']>,string>={
  arm:'armv7-linux-gnueabihf',arm64:'aarch64-linux-gnu',x86:'i686-linux-gnu',x86_64:'x86_64-linux-gnu',
  mips:'mips-linux-gnu',mipsel:'mipsel-linux-gnu',mips64:'mips64-linux-gnuabi64',mips64el:'mips64el-linux-gnuabi64',
  riscv32:'riscv32-linux-gnu',riscv64:'riscv64-linux-gnu',powerpc:'powerpc-linux-gnu',powerpc64:'powerpc64-linux-gnu',
};
interface Options {
  main: string;
  files: ReadonlyMap<string,SourceUnit>;
  config: ReadonlyMap<string,string>;
  language: Language;
  position?: Position;
  profile?: AnalysisProfile;
  layout?: LayoutRequest;
  unused?: boolean;
  rename?: string;
  signal?: AbortSignal;
}
interface Diagnostic {
  range:{start: Position};
  message: string;
  severity?: number;
  code?: string|number;
}
export interface DocumentSymbol {
  name:string;
  kind:number;
  detail?:string;
  range:{start:Position;end:Position};
  selectionRange:{start:Position};
  children?:DocumentSymbol[];
}
interface Response {
  id?: number;
  method?: string;
  error?: {message?:string};
  result?: {capabilities?: unknown; contents?: {value?: string};changes?:Record<string,TextEdit[]>};
  params?: {uri?: string; diagnostics?: Diagnostic[]};
}
interface Finding {
  diagnostics:Diagnostic[];
  hover:string;
  layout?:Layout;
  changes?:Map<string,TextEdit[]>;
  incomplete?:boolean;
  conflict?:boolean;
}
const labels: Readonly<Record<number,string>>={1:'error',2:'warning',3:'information',4:'hint'};
const unavailable=packaged?'Встроенный clangd не завершил анализ. Проверь целостность AppImage и разрешение на запуск.':
  'Нужен системный clangd с поддержкой LLVM VFS. На Ubuntu установи пакет clangd.';
async function executable(){
  const embedded=await bundledTool('clangd');
  if(embedded)return embedded;
  for(const name of ['clangd',...Array.from({length:11},(_,n)=>'clangd-'+(24-n))]){
    const target='/usr/bin/'+name;
    try{await fs.access(target,fs.constants.X_OK);return target}catch{}
  }
  return undefined;
}

// All related requests share one AST and the same isolated VFS.
function consult(exe:string,temp:string,document:string,documents:Map<string,{path:string;text:string}>,
  {language,position,signal,rename,layout}:Options): Promise<Finding>{
  signal?.throwIfAborted();
  const uri=pathToFileURL(document).href;
  return new Promise<Finding>((resolve,reject)=>{
    const child=spawn(exe,['--background-index=false','--enable-config=false','--clang-tidy=false',
      '--compile-commands-dir='+temp,'--pch-storage=disk','--header-insertion=never','--log=error','-j=1'],{
        cwd:temp,env:{PATH:'/usr/bin:/bin',HOME:temp,TMPDIR:join(temp,'cache'),LANG:'C',
          XDG_CONFIG_HOME:temp,XDG_CACHE_HOME:temp},stdio:['pipe','pipe','pipe']});
    const abort=()=>stop(Error('Анализ отменён.'));
    const kill=()=>child.kill('SIGKILL');
    process.once('exit',kill);
    let pending:Buffer=Buffer.alloc(0),remaining=2*1024*1024,errors='',sent=false,done=false;
    let failure:Error|undefined,conflict=false;
    const diagnostics=new Map<string,Diagnostic[]>();
    let answer:Omit<Finding,'diagnostics'>|undefined;
    const timeout=setTimeout(()=>stop(Error('Время ожидания clangd истекло.')),15000);
    function stop(error?: Error){
      if(done)return;
      done=true;
      failure=error;
      clearTimeout(timeout);
      signal?.removeEventListener('abort',abort);
      child.stdin.destroy();
      child.kill('SIGKILL');
    }
    function send(method: string,params: object,id?: number){
      const body=JSON.stringify({jsonrpc:'2.0',id,method,params});
      child.stdin.write('Content-Length: '+Buffer.byteLength(body)+'\r\n\r\n'+body);
    }
    const callbacks=new Map<number,(value:Response['result'])=>void>();
    let sequence=1;
    function ask(method:string,params:object){
      if(done)throw Error(unavailable);
      return new Promise<Response['result']>(accept=>{
        const id=++sequence;
        callbacks.set(id,accept);
        send('textDocument/'+method,params,id);
      });
    }
    async function hover(where:Position,target=uri){
      const reply=await ask('hover',{textDocument:{uri:target},position:where});
      return reply?.contents?.value||'';
    }
    async function query():Promise<Omit<Finding,'diagnostics'>>{
      send('initialized',{});
      const start={line:0,character:0};
      for(const [doc,copy] of documents){
        if(doc!==uri&&!rename)continue;
        send('textDocument/didOpen',{textDocument:{uri:doc,languageId:language,version:1,text:copy.text}});
      }
      // Wait until each selected translation unit has been parsed and its
      // references are visible in clangd's in-memory index.
      if(rename)for(const doc of documents.keys())if(doc!==uri)await hover(start,doc);
      const info=await hover(position??start);
      if(rename){
        const references=await ask('references',{textDocument:{uri},position,context:{includeDeclaration:true}});
        if(!Array.isArray(references))return {hover:info,incomplete:true};
        const edit=await ask('rename',{textDocument:{uri},position,newName:rename});
        const changes=new Map<string,TextEdit[]>();
        const covered=new Set<string>();
        for(const [doc,items] of Object.entries(edit?.changes??{})){
          const copy=documents.get(doc);
          if(!copy||!Array.isArray(items))throw Error();
          changes.set(copy.path,items);
          for(const {range:{start}} of items)covered.add(doc+':'+start.line+':'+start.character);
        }
        // A WorkspaceEdit can omit occurrences that clangd cannot rewrite
        // (e.g. macro expansions). Never apply a partial set of references.
        const incomplete=references.some(({uri:doc,range:{start}})=>!covered.has(doc+':'+start.line+':'+start.character));
        return {hover:info,changes,incomplete};
      }
      if(layout){
        const symbols=await ask('documentSymbol',{textDocument:{uri}});
        if(!Array.isArray(symbols))throw Error();
        return {hover:info,layout:await readLayout(symbols,layout,hover,documents.get(uri)!.text)};
      }
      return {hover:info};
    }
    function receive(m: Response){
      if(m.id===1&&!sent){
        if(!m.result?.capabilities)throw Error();
        sent=true;
        void query().then(result=>{
          answer=result;
          if(diagnostics.size===documents.size)stop();
        }).catch(()=>stop(Error(unavailable)));
      }else if(m.id!==undefined&&callbacks.has(m.id)){
        // A missing declaration can make a rename fail before clangd sends
        // diagnostics. Wait for those diagnostics to explain the failure.
        if(m.error&&!rename)throw Error();
        if(m.error?.message?.startsWith('invalid name: conflict'))conflict=true;
        callbacks.get(m.id)!(m.result);
        callbacks.delete(m.id);
      }else if(m.method==='textDocument/publishDiagnostics'&&m.params?.uri&&
        documents.has(m.params.uri)&&Array.isArray(m.params.diagnostics)){
        diagnostics.set(m.params.uri,m.params.diagnostics);
      }
      if(answer&&diagnostics.size===documents.size)stop();
    }
    child.stdout.on('data',(data: Buffer)=>{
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
          const msg:Response=JSON.parse(pending.toString('utf8',end+4,end+4+len));
          pending=pending.subarray(end+4+len);
          receive(msg);
        }
      }catch{stop(Error(unavailable))}
    });
    child.stderr.on('data',(chunk: Buffer)=>{if(errors.length<4096)errors+=chunk.toString().slice(0,4096)});
    child.on('error',()=>stop(Error(unavailable)));
    child.stdin.on('error',()=>stop(Error(unavailable)));
    child.on('close',()=>{
      process.removeListener('exit',kill);
      if(!done)stop(Error(unavailable));
      if(failure||diagnostics.size!==documents.size||!answer||/BeginSourceFile\(\) failed|invalid virtual filesystem/i.test(errors))reject(failure||Error(unavailable));
      else resolve({diagnostics:[...diagnostics.values()].flat(),...answer,conflict});
    });
    signal?.addEventListener('abort',abort,{once:true});
    send('initialize',{processId:process.pid,rootUri:pathToFileURL(temp).href,capabilities:{
      textDocument:{documentSymbol:{hierarchicalDocumentSymbolSupport:true}}
    }},1);
  });
}

async function clangd(options: Options){
  const {main,files,config,language,signal,profile,rename}=options;
  signal?.throwIfAborted();
  let exe;
  try{exe=await executable()}catch{
    return {available:false as const,error:'Не удалось распаковать встроенный clangd. Проверь место на диске и целостность Buffer512.'};
  }
  if(!exe)return {available:false as const,error:unavailable};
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
    const names=new Map([...files.keys()].map((path,i)=>[path,path===main?(cpp?'main.cpp':'main.c'):'file'+i+(
      rename&&/\.(?:c|cc|cpp|cxx)$/i.test(path)?(cpp?'.cpp':'.c'):'.h')]));
    const doc=join(src,names.get(main)!);
    const documents=new Map<string,{path:string;text:string}>();
    const missing=new Map<string,{path:string;line:number}>();
    let unresolved=0;
    for(const [path,file] of files){
      signal?.throwIfAborted();
      const lines=file.text.split('\n');
      for(const {line,resolved} of file.includes){
        const name=resolved===null?undefined:names.get(resolved);
        if(!name)unresolved++;
        // Use generated, flat header names. Preserve line numbering, including
        // backslash continuations, without ever giving clangd a project path.
        let end=line;
        while(end<lines.length&&lines[end-1].endsWith('\\'))end++;
        if(!name&&rename){
          // Let clang's preprocessor decide whether the missing header is
          // active. No untrusted name or path is inserted into the directive.
          const marker='B512_MISSING_INCLUDE_'+unresolved;
          missing.set(marker,{path,line});
          lines[line-1]='#error '+marker;
        }else lines[line-1]='#include "'+(name||'unresolved.h')+'"';
        for(let i=line;i<end;i++)lines[i]='';
      }
      const copy=lines.join('\n');
      const local=join(src,names.get(path)!);
      if(path===main||rename)documents.set(pathToFileURL(local).href,{path,text:copy});
      await fs.writeFile(local,copy,{mode:0o600,flag:'wx'});
    }
    const argv=['/usr/bin/clang',cpp?'-xc++':'-xc','-std='+(profile?.standard??(cpp?'gnu++17':'gnu11')),'-nostdinc',
      '-fno-modules','-ivfsoverlay',overlay,'-I'+src,'-fsyntax-only','-ferror-limit=64'];
    if(profile?.arch)argv.push('--target='+targets[profile.arch]);
    if(options.unused)argv.push('-Wunused-variable','-Wunused-function','-Wunused-const-variable','-Wunused-macros');
    if(config.size){
      const header=join(src,'kconfig.h');
      await fs.writeFile(header,[...config].map(([key,v])=>'#define '+key+' '+v).join('\n')+'\n',{mode:0o600});
      argv.push('-include',header);
    }
    const commands=[...names.values()].map(name=>join(src,name)).filter(file=>file===doc||rename)
      .map(file=>({directory:src,file,arguments:[...argv,file]}));
    await fs.writeFile(join(temp,'compile_commands.json'),JSON.stringify(commands),{mode:0o600});
    const result=await consult(exe,temp,doc,documents,options);
    const marker=result.diagnostics.find(d=>missing.has(d.message.trim()))?.message.trim();
    const clean=(s: unknown,n: number)=>String(s).replaceAll(temp,'<анализ>').replace(/[\p{Cc}\p{Cf}]/gu,c=>c==='\n'?c:' ').slice(0,n);
    return {available:true as const,unresolved,hover:clean(result.hover,3000),layout:result.layout,changes:result.changes,
      incomplete:result.incomplete,conflict:result.conflict,missingInclude:marker?missing.get(marker):undefined,
      diagnostics:result.diagnostics.map(d=>({
        line:d.range.start.line+1,column:d.range.start.character+1,
        severity:labels[d.severity??0]||'unknown',
        code:clean(d.code??'',100),message:clean(d.message,800)
      }))};
  }catch(error){
    signal?.throwIfAborted();
    return {available:false as const,error:error instanceof Error&&error.message==='Время ожидания clangd истекло.'?error.message:unavailable};
  }finally{
    await fs.rm(temp,{force:true,recursive:true});
    process.removeListener('exit',cleanup);
  }
}
export {clangd};
