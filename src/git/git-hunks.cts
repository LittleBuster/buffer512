import {createHash} from 'node:crypto';
import {displayLines} from './git-display.cjs';

// Only Git-generated patches reach these functions. IDs are local to the
// reviewed version, which binds the full index blob, the path and the diff.
export function diffVersion(rootId:string,path:string,staged:boolean,patch:string){
  return createHash('sha256').update(JSON.stringify([rootId,path,staged])).update(patch).digest('hex');
}

const hunkHeader=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// Keep Git's original hunk numbering even if the display filter hides the
// function name in a header. Redaction can span multiple hunks, so compute it
// once over the entire patch, before pagination or any user selection.
export function reviewPatch(patch:string,root:string){
  const raw=patch.replaceAll('\r\n','\n');
  const rows=raw.split('\n'),redacted=new Set<string>();
  let index=0,number=0;
  for(const visible of displayLines(raw,root,true)){
    const header=hunkHeader.exec(rows[index]);
    if(header)number++;
    if(number&&visible!==rows[index])redacted.add('h'+number);
    rows[index]=header&&visible!==rows[index]?header[0]+' [скрыто]':visible;
    index++;
  }
  return {patch,redacted,rendered:rows.join('\n')};
}
type Review=ReturnType<typeof reviewPatch>;

function hunks(text:string){
  const rows=[];
  const header=new RegExp(hunkHeader.source,'gm');
  for(const match of text.matchAll(header)){
    rows.push({id:'h'+(rows.length+1),start:match.index,body:match.index+match[0].length,
      oldStart:Number(match[1]),oldLines:Number(match[2]??1),newStart:Number(match[3]),newLines:Number(match[4]??1)});
  }
  return rows;
}

// The cursor is an opaque offset in the rendered patch. An individual hunk
// (even one line) can exceed a whole MCP reply, so continue inside it too.
export function diffPage({rendered:text,redacted}:Review,offset=0,limit=15){
  if(offset>text.length||/[\uDC00-\uDFFF]/.test(text.charAt(offset)))return;
  const rows=hunks(text);
  const first=rows.findLastIndex(row=>row.start<=offset);
  const stop=rows[Math.max(0,first)+limit]?.start??text.length;
  // 12 KiB leaves room for 50 hunk headers and escaping in a 32 KB reply.
  const cap=12*1024;
  const bytes=Buffer.from(text.slice(offset,Math.min(stop,offset+cap+2)));
  let length=Math.min(bytes.length,cap);
  while(length&&(bytes[length]&192)===128)length--;
  let part=bytes.toString('utf8',0,length);
  if(offset+part.length<stop&&part.includes('\n'))part=part.slice(0,part.lastIndexOf('\n')+1);
  const end=offset+part.length;
  const visible=[];
  for(let i=Math.max(first,0);i<rows.length&&rows[i].start<end;i++){
    const {id,oldStart,oldLines,newStart,newLines}=rows[i];
    visible.push({id,oldStart,oldLines,newStart,newLines,continued:rows[i].start<offset,
      ...(redacted.has(id)?{redacted:true}:{}),
      more:(rows[i+1]?.start??text.length)>end});
  }
  return {text:part||'Нет изменений.',hunks:visible,totalHunks:rows.length,nextOffset:end<text.length?end:null};
}

// Preserve the original bytes and context. Skipped hunks must not shift
// subsequent target line numbers, especially when contexts repeat.
export function selectedPatch({patch:text,redacted}:Review,ids:string[]){
  if(ids.some(id=>redacted.has(id)))return;
  const rows=hunks(text),wanted=new Set(ids);
  if(!rows.length||!text.startsWith('diff --git ')||text.includes('\ndiff --git '))return;
  // A file's executable bit is a separate change, never stage it implicitly.
  let patch=text.slice(0,rows[0].start).replace(/^(?:old|new) mode 100(?:644|755)\n/gm,'');
  let shift=0;
  for(const [i,row] of rows.entries()){
    if(!wanted.delete(row.id))continue;
    const target=row.oldStart+shift+(row.oldLines===0?1:0)-(row.newLines===0?1:0);
    patch+='@@ -'+row.oldStart+','+row.oldLines+' +'+target+','+row.newLines+' @@';
    patch+=text.slice(row.body,rows[i+1]?.start);
    shift+=row.newLines-row.oldLines;
  }
  return wanted.size?undefined:patch;
}
