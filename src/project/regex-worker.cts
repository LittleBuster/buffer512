// One worker per search. The parent owns all file access and deadlines.
// Only the pattern and one source string at a time enter this isolate.
import {parentPort,workerData} from 'node:worker_threads';

interface Page {text:string; offset:number; limit:number}
export interface Hit {line:number; column:number; text:string}
export interface Result {offset:number; hits:Hit[]}

const pattern=new RegExp(workerData.pattern,workerData.case_sensitive===false?'iu':'u');
parentPort!.on('message',({text,offset,limit}:Page)=>{
  const hits:Hit[]=[];
  let number=0;
  for(let from=0;from<text.length;){
    const newline=text.indexOf('\n',from),to=newline<0?text.length:newline;
    const line=text.slice(from,to);
    from=to+1;
    number++;
    const col=line.search(pattern);
    if(col<0)continue;
    if(offset){offset--;continue}
    hits.push({line:number,column:col+1,text:line.slice(Math.max(0,col-80),col+300).toWellFormed()});
    if(hits.length===limit)break;
  }
  parentPort!.postMessage({offset,hits} satisfies Result);
});
