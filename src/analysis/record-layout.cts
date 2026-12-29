import type {DocumentSymbol,Position} from './analysis-clangd.cjs';

export interface LayoutRequest {symbol:string;line?:number;offset?:number;limit?:number}
interface Field {
  name:string;
  line:number;
  type:string;
  offsetBits:number|null;
  sizeBits:number|null;
  paddingBits:number|null;
  alignment:number|null;
}
export interface Layout {
  fields:Field[];
  size?:number;
  alignment?:number;
  total?:number;
  partial?:boolean;
  error?:string;
  matches?:number[];
}

// Use the target ABI reported by clangd, including packing and bit-field
// boundaries. Unsupported hover formats are never approximated on the host.
function measure(raw:string|undefined){
  if(!raw)return null;
  let bits=0;
  for(const part of raw.split(' and ')){
    const value=/^(\d+) (byte|bit)s?$/.exec(part);
    if(!value)return null;
    bits+=Number(value[1])*(value[2]==='byte'?8:1);
  }
  return Number.isSafeInteger(bits)?bits:null;
}
function bytes(raw:string|undefined){
  const n=measure(raw);
  return n===null?null:n/8;
}
function dimensions(info:string) {
  const match=/^Size: ([^(\n,]+?)(?: \(\+([^)\n]+) padding\))?, alignment ([^\n]+)/m.exec(info);
  return {sizeBits:measure(match?.[1]),paddingBits:match?.[2]?measure(match[2]):match?0:null,
    alignment:bytes(match?.[3])};
}
function compare(a:Position,b:Position){return a.line-b.line||a.character-b.character}
function isRecord(item:DocumentSymbol){
  return (item.kind===5||item.kind===23)&&item.detail!=='type alias';
}
export async function readLayout(symbols:DocumentSymbol[],request:LayoutRequest,
  hover:(where:Position)=>Promise<string>,text:string):Promise<Layout>{
  const matches:DocumentSymbol[]=[];
  const queue=symbols.slice();
  for(const item of queue){
    if(item.children)queue.push(...item.children);
    if(item.name!==request.symbol||(request.line&&item.selectionRange.start.line+1!==request.line))continue;
    if(isRecord(item))matches.push(item);
  }
  // For "typedef struct { ... } Name", clangd reports two sibling symbols.
  // Only accept the direct alias of the enclosed record, never a pointer.
  if(!matches.length){
    const aliases=queue.filter(item=>item.detail==='type alias'&&item.name===request.symbol&&
      (!request.line||item.selectionRange.start.line+1===request.line));
    if(aliases.length){
      const starts=[0];
      for(let i=0;i<text.length;i++)if(text[i]==='\n')starts.push(i+1);
      const at=(p:Position)=>starts[p.line]+p.character;
      for(const alias of aliases){
        const item=queue.find(s=>isRecord(s)&&compare(s.range.start,alias.range.start)>=0&&
          compare(s.range.end,alias.selectionRange.start)<=0&&
          !text.slice(at(s.range.end),at(alias.selectionRange.start)).trim());
        if(item)matches.push(item);
      }
    }
  }
  const definitions=matches.filter(m=>m.children?.length);
  const candidates=definitions.length?definitions:matches;
  if(candidates.length!==1)return {fields:[],error:candidates.length?'Уточни строку определения.':'Укажи файл и имя определения структуры.',
    matches:candidates.slice(0,20).map(item=>item.selectionRange.start.line+1)};
  const record=candidates[0];
  const info=await hover(record.selectionRange.start);
  const {sizeBits,alignment}=dimensions(info);
  if(sizeBits===null||alignment===null)return {fields:[],error:'clangd не определил размер и выравнивание структуры.'};
  // clangd emits an unnamed union/struct as a nested type. With a named
  // declarator ("union {...} u;") it also emits a field at the same start.
  const children=record.children??[];
  const start=(child:DocumentSymbol)=>child.range.start.line+':'+child.range.start.character;
  const named=new Set(children.filter(child=>child.kind===8).map(start));
  const members=children.filter(child=>child.kind===8||
    (isRecord(child)&&/^\(anonymous (?:struct|union)\)$/.test(child.name)&&!named.has(start(child))));
  const offset=request.offset??0;
  const fields:Field[]=[];
  // A type hover gives the aggregate size but not its enclosing field's
  // padding or offset. Mark the whole layout partial even on later pages.
  let partial=members.some(item=>item.kind!==8);
  for(const item of members.slice(offset,offset+(request.limit??30)+1)){
    const details=await hover(item.selectionRange.start);
    const offsetBits=record.detail==='union'?0:measure(/^Offset: ([^\n]+)/m.exec(details)?.[1]);
    const field=dimensions(details);
    if(item.kind!==8)field.paddingBits=null;
    if(offsetBits===null||field.sizeBits===null||field.alignment===null||field.paddingBits===null)partial=true;
    fields.push({
      name:item.name.slice(0,256),line:item.selectionRange.start.line+1,
      type:(/^Type: ([^\n]+)/m.exec(details)?.[1]??(item.kind===8?'':item.detail??'')).slice(0,256),
      offsetBits,...field,
    });
  }
  return {fields,partial,size:sizeBits/8,alignment,total:members.length};
}
