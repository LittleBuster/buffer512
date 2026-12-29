import {once} from 'node:events';
import {join} from 'node:path';
import {Worker} from 'node:worker_threads';
import type {IndexRequest} from './index-tools.cjs';
import type {Hit,Result} from './regex-worker.cjs';
import {extensionFilter} from './project.cjs';

type Search=Extract<IndexRequest,{name:'search_regex'}>['args'];
class RegexError extends Error {}

export async function searchRegex(paths:readonly {path:string}[],args:Search,
  read:(path:string)=>Promise<string|null>,check:()=>void,signal?:AbortSignal){
  const {pattern,case_sensitive,limit=30}=args;
  const bases=new Set(args.paths??[args.path??'.']);
  const allowed=extensionFilter(args.extensions);
  const matches=(path:string)=>{
    if(!allowed(path))return false;
    if(bases.has('.')||bases.has(path))return true;
    for(let i=path.indexOf('/');i>=0;i=path.indexOf('/',i+1))if(bases.has(path.slice(0,i)))return true;
    return false;
  };
  const items:(Hit&{path:string})[]=[];
  let offset=args.offset??0;
  const deadline=performance.now()+90000;
  // A pathological RegExp can block a JS thread inside a single match.
  // Terminate that thread on expiry instead of timing only the outer loop.
  const worker=new Worker(join(__dirname,'regex-worker.cjs'),{workerData:{pattern,case_sensitive}});
  const stopped=new AbortController();
  worker.on('error',()=>stopped.abort());
  worker.on('exit',()=>stopped.abort());
  const lifetime=signal?AbortSignal.any([signal,stopped.signal]):stopped.signal;
  try{
    for(const {path} of paths){
      check();
      if(performance.now()>=deadline)return {items,partial:true};
      if(!matches(path))continue;
      const text=await read(path);
      if(text===null)continue;
      const remaining=Math.ceil(deadline-performance.now());
      if(remaining<=0)return {items,partial:true};
      const timeout=AbortSignal.timeout(Math.min(remaining,1500));
      try{
        lifetime.throwIfAborted();
        worker.postMessage({text,offset,limit:limit+1-items.length});
        const [result]=await once(worker,'message',{signal:AbortSignal.any([lifetime,timeout])}) as [Result];
        offset=result.offset;
        for(const hit of result.hits)items.push({path,...hit});
        if(items.length>limit)break;
      }catch{
        check();
        if(timeout.aborted)throw new RegexError('Превышено время поиска по регулярному выражению. Упрости шаблон.');
        throw new RegexError('Не удалось выполнить поиск по регулярному выражению.');
      }
    }
    return {items,partial:false};
  }finally{await worker.terminate()}
}
