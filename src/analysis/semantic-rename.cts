import {clangd,type Position,type TextEdit} from './analysis-clangd.cjs';
import {identifierTokens,parseSource} from './c-outline.cjs';
import type {SourceUnit} from './analysis-pp.cjs';
import type {AnalysisProfile} from './analysis-tools.cjs';
import {includeCandidates} from './includes.cjs';
import {relativeParts} from '../project/project.cjs';

interface Rename {
  path:string;
  text:string;
  line:number;
  column:number;
  new_name:string;
  language?:'c'|'cpp';
  files?:ReadonlyMap<string,string>;
  profile?:AnalysisProfile;
  config?:ReadonlyMap<string,string>;
  exists?:(path:string)=>Promise<boolean>;
  signal?:AbortSignal;
}
export class SemanticRenameError extends Error {}
const unavailable='clangd не смог подготовить точное переименование. Проверь позицию, зависимости и доступность clangd.';
const invalid=()=>new SemanticRenameError('Изменения clangd не совпадают с исходными идентификаторами. Файлы не изменены.');
const incomplete=()=>new SemanticRenameError('Неполное переименование. Проверь заголовки в paths, профиль и диагностику всех выбранных файлов.');
const conflict=()=>new SemanticRenameError('Конфликт имён или изменились ссылки на символ. Выбери другое имя и проверь профиль.');

function lineStarts(text:string){
  const starts=[0];
  for(let i=0;i<text.length;i++)if(text[i]==='\n')starts.push(i+1);
  return starts;
}
function applyEdits(original:string,edits:TextEdit[],oldName:string,replacement:string){
  const starts=lineStarts(original);
  const valid=new Set(identifierTokens(original).filter(t=>t.value===oldName).map(t=>t.position));
  const rows=edits.map(({range:{start,end},newText})=>{
    const from=starts[start.line]+start.character,to=starts[end.line]+end.character;
    if(!Number.isInteger(start.line)||!Number.isInteger(start.character)||!Number.isInteger(end.character)||
      start.character<0||start.line!==end.line||to>(starts[start.line+1]??original.length)||
      newText!==replacement||!valid.has(from)||original.slice(from,to)!==oldName)
      throw invalid();
    return {from,to,line:start.line+1};
  }).sort((a,b)=>a.from-b.from);
  let index=0;
  const output:string[]=[];
  for(const {from,to} of rows){
    if(index>from)throw invalid();
    output.push(original.slice(index,from),replacement);
    index=to;
  }
  output.push(original.slice(index));
  return {content:output.join(''),occurrences:rows.length,first_lines:rows.slice(0,10).map(row=>row.line)};
}

// All file contents come from the edit planner. Never read a path supplied
// by an LSP reply, and never retry with a lexical replacement.
export async function semanticRename(input:Rename){
  const {path:main,text,line,column,new_name,signal,profile,config=new Map<string,string>()}=input;
  signal?.throwIfAborted();
  const lineStart=lineStarts(text)[line-1],start=lineStart+column-1;
  const token=identifierTokens(text).find(t=>t.line===line&&t.position<=start&&start<t.position+t.value.length);
  if(!token||!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(new_name)||!identifierTokens(new_name).length||token.value===new_name)
    throw new SemanticRenameError('Укажи позицию на идентификаторе и новое имя C/C++.');
  if(config.has(new_name))throw conflict();
  const selected=new Map(input.files);
  selected.set(main,text);
  const files=new Map<string,SourceUnit>();
  for(const [name,source] of selected){
    signal?.throwIfAborted();
    const normalized=source.replaceAll('\r\n','\n');
    const includes:SourceUnit['includes']=[];
    for(const {path:target,line,angled} of parseSource(normalized).includes){
      const candidates=includeCandidates(name,target,profile,angled);
      let resolved=candidates.find(p=>selected.has(p))??null;
      // Do not substitute a lower-priority header when the actual one exists
      // in the project but was not included in the edit request.
      if(resolved&&input.exists)for(const candidate of candidates){
        if(candidate===resolved)break;
        if(await input.exists(candidate)){resolved=null;break}
      }
      includes.push({line,resolved});
    }
    files.set(name,{text:normalized,includes});
  }
  const cpp=profile?.standard?profile.standard.includes('++'):/\.(?:cc|cpp|cxx|hh|hpp|hxx|ipp|C)$/.test(main);
  const language=input.language??(cpp?'cpp':'c');
  const context={main,config,language,signal,profile};
  const position:Position={line:line-1,character:token.position-lineStart};
  const result=await clangd({...context,files,rename:new_name,position});
  if(result.available&&result.missingInclude){
    const {path,line}=result.missingInclude;
    const file=parseSource(files.get(path)!.text).includes.find(row=>row.line===line)?.path.split('/').at(-1);
    // Never echo raw directives, absolute paths or sensitive file names.
    if(file&&/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$/.test(file)){
      try{relativeParts(file)}catch{throw incomplete()}
      throw new SemanticRenameError('Неполное переименование. Добавь заголовок «'+file+'» в paths и проверь profile.include_paths.');
    }
    throw incomplete();
  }
  if(result.available&&result.conflict)throw conflict();
  if(result.available&&(result.incomplete||result.diagnostics.some(d=>d.severity==='error')))
    throw incomplete();
  if(!result.available||!result.changes?.get(main)?.length)throw new SemanticRenameError(unavailable);
  if(!result.changes.get(main)!.some(e=>e.range.start.line===line-1&&
    e.range.start.character<=column-1&&e.range.end.character>=column))throw invalid();
  const changes=[];
  const updated=new Map(files);
  for(const [name,edits] of result.changes){
    if(!edits.length)continue;
    const source=selected.get(name);
    if(source===undefined)throw invalid();
    const change=applyEdits(source,edits,token.value,new_name);
    changes.push({path:name,...change});
    updated.set(name,{...files.get(name)!,text:change.content.replaceAll('\r\n','\n')});
  }
  // A rename can compile and still capture an unrelated local variable. In a
  // fresh AST, renaming back from the same token must restore every snapshot.
  const prior=result.changes.get(main)!.filter(e=>e.range.start.line===position.line&&
    e.range.start.character<position.character).length;
  const back=await clangd({...context,files:updated,rename:token.value,position:{
    line:position.line,character:position.character+prior*(new_name.length-token.value.length)}});
  if(!back.available||back.conflict||back.incomplete||!back.changes||
     back.diagnostics.some(d=>d.severity==='error'))throw conflict();
  for(const [name,unit] of updated){
    const edits=back.changes.get(name);
    const restored=edits?.length?applyEdits(unit.text,edits,new_name,token.value).content:unit.text;
    if(restored!==files.get(name)!.text)throw conflict();
  }
  changes.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  return {...changes.find(change=>change.path===main)!,old_name:token.value,changes};
}
