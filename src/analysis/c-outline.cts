// Lexical C/C++ outline. No compiler, macro expansion, include resolution or
// project code runs here. Positions refer to physical lines in the input.
import {getHeapStatistics} from 'node:v8';

interface Token {value: string; line: number; space: boolean; close: number; header?: boolean; angled?: boolean}
type RecordKind = 'struct'|'union'|'enum';
type SymbolKind = RecordKind|'macro'|'constant'|'typedef'|'prototype'|'function';
export interface SourceOutline {
  symbols: {name: string; kind: SymbolKind; line: number; end: number; signature: string}[];
  includes: {path: string; line: number; angled:boolean}[];
  calls: {caller: string; callee: string; line: number}[];
  references: {name: string; line: number; occurrences:number}[];
}
export interface IdentifierToken {value: string; line: number; position: number}
type IdentifierVisitor = (value: string, line: number, position: number)=>void;
function emptyOutline(): SourceOutline {
  return {symbols:[],includes:[],calls:[],references:[]};
}

const keywords=new Set((
  'alignas alignof asm auto bool break case catch char char8_t char16_t char32_t class const consteval '+
  'constexpr constinit const_cast continue co_await co_return co_yield decltype default delete do double '+
  'dynamic_cast else enum explicit export extern false float for friend goto if inline int long mutable '+
  'namespace new noexcept nullptr operator override private protected public register reinterpret_cast '+
  'requires return short signed sizeof static static_assert static_cast struct switch template this throw '+
  'thread_local true try typedef typeid typename typeof union unsigned using virtual void volatile wchar_t '+
  'while and and_eq bitand bitor compl not not_eq or or_eq xor xor_eq defined __asm __asm__ __typeof '+
  '__typeof__ __alignof__ __inline __inline__ __restrict __restrict__ _Alignas _Alignof _Atomic _Bool '+
  '_Complex _Generic _Imaginary _Noreturn _Static_assert _Thread_local'
).split(' '));
const attributes=new Set((
  '__attribute __attribute__ __declspec __printf __scanf __aligned __section __alloc_size __acquires '+
  '__releases __cond_lock __init __exit __cold __packed __user __iomem __rcu __must_check __always_inline '+
  '__weak __initdata __initconst __read_mostly __maybe_unused __force noinline asmlinkage __noreturn '+
  '__pure __visible __percpu'
).split(' '));
const identifier=/^[A-Za-z_$][\w$]{0,127}$/;
const nameOf=(s: string|undefined): s is string=>!!s&&identifier.test(s)&&!keywords.has(s)&&!attributes.has(s);
const typeWord=/^(?:int|char|short|long|unsigned|signed|void|bool|double|float|struct|union|enum|class|auto|_Bool|u(?:8|16|32|64)|s(?:8|16|32|64)|size_t)$/;
const delimiters=new Map([['(',')'],['[',']'],['{','}']]);
const oversized=()=>{throw new RangeError('Слишком большой исходник для индекса C/C++.')};

function signature(tokens: Token[],start: number,stop: number){
  let text='';
  for(let i=start;i<stop&&text.length<240;i++){
    const token=tokens[i];
    if(text&&token.space)text+=' ';
    text+=token.value;
  }
  return text.slice(0,240);
}

function lex(source: string,out: SourceOutline,onIdentifier?: IdentifierVisitor,onSyntax?:IdentifierVisitor){
  // Keep each directive outside the C token stream, including continued
  // macros whose replacement text may contain unbalanced braces.
  const re=/[ \t\f\v]+|\\\n|\n|\/\*[\s\S]*?(?:\*\/|$)|\/\/(?:\\\n|[^\n])*|(?:u8?|U|L)?R"([^\s()\\]{0,16})\(|(?:u8?|U|L)?"(?:\\[\s\S]|[^"\\\n])*"?|(?:u8?|U|L)?'(?:\\[\s\S]|[^'\\\n])*'?|[a-zA-Z_$][\w$]*|(?:\d|\.\d)[\w.$']*|./g;
  const words:Token[]=[],stack:Token[]=[],seen=new Map<string,SourceOutline['references'][number]>();
  // Dense generated code can create far more live objects than a much
  // longer source full of comments. Budget per token for the token object,
  // spelling, references, derived symbols and working space on this runtime.
  const capacity=Math.floor(Math.min(getHeapStatistics().total_available_size,process.availableMemory()||Infinity)/512);
  let line=1,first=true,directive:Token[]|null=null,refLine=0,count=0,previousEnd=0;
  function reference(value: string){
    if(line!==refLine){seen.clear();refLine=line}
    if(!nameOf(value))return;
    const previous=seen.get(value);
    if(previous){previous.occurrences++;return}
    const row={name:value,line,occurrences:1};
    seen.set(value,row);
    out.references.push(row);
  }
  function finishDirective(){
    if(!directive)return;
    const tokens=directive;
    directive=null;
    if(onIdentifier)return;
    const [{line:start},op,arg]=tokens;
    if(!arg)return;
    if(op.value==='include'){
      const path=arg.value;
      if(path&&path.length<=1024&&!/[\x00-\x1f\x7f]/.test(path)&&arg.header)
        out.includes.push({path,line:start,angled:!!arg.angled});
    }else if(op.value==='define'&&nameOf(arg.value)){
      let end=3;
      if(tokens[3]?.value==='('&&!tokens[3].space){
        const close=tokens.findIndex(t=>t.value===')');
        if(close>=0)end=close+1;
      }
      out.symbols.push({name:arg.value,kind:'macro',line:start,end:line,signature:signature(tokens,0,end)});
    }
  }
  for(let match;(match=re.exec(source));){
    let value=match[0];
    if(value==='\n'){finishDirective();line++;first=true;continue}
    if(value==='\\\n'){line++;continue}
    if(value.startsWith('/*')||value.startsWith('//')){
      for(const c of value)if(c==='\n'){
        if(value.startsWith('/*')){finishDirective();first=true}
        line++;
      }
      continue;
    }
    if(/^[ \t\v\f]/.test(value))continue;
    if(++count>capacity)oversized();
    const at=line;
    let header=false;
    if(first&&value==='#')directive=[];
    first=false;
    if(directive?.length===2&&directive[1].value==='include'&&(value==='<'||value.startsWith('"'))){
      if(value==='<'){
        const end=/([^>\n]*)>/y;
        end.lastIndex=re.lastIndex;
        const path=end.exec(source);
        if(path){re.lastIndex=end.lastIndex;value=path[1];header=true}
      }else if(value.length>1&&value.endsWith('"')){
        value=value.slice(1,-1);header=true;
      }
    }
    if(!header&&match[1]!==undefined){
      const suffix=')'+match[1]+'"',end=source.indexOf(suffix,re.lastIndex);
      re.lastIndex=end<0?source.length:end+suffix.length;
      value=source.slice(match.index,re.lastIndex);
    }
    if(!header&&(value.includes('"')||value.includes("'"))){
      for(const c of value)if(c==='\n')line++;
      value=value.includes('"')?'""':"''";
    }
    const token:Token={value,line:at,space:match.index!==previousEnd,close:-1};
    previousEnd=re.lastIndex;
    if(onIdentifier){
      if(!directive)onSyntax?.(value,at,match.index);
      if(!header&&identifier.test(value)&&!keywords.has(value)&&
         (!directive||(directive.length>=2&&!['include','include_next','import','pragma','line','error','warning'].includes(directive[1].value))))
        onIdentifier(value,at,match.index);
      // Identifier-only requests don't need a second list of all C tokens.
      if(directive&&directive.length<3)directive.push(token);
      continue;
    }
    if(directive){
      if(header){token.header=true;token.angled=match[0]==='<'}
      if(directive.length>=2&&directive[1].value!=='include')reference(value);
      directive.push(token);
      continue;
    }
    reference(value);
    if(delimiters.has(value))stack.push(token);
    else if(stack.length&&delimiters.get(stack[stack.length-1].value)===value)stack.pop()!.close=words.length;
    words.push(token);
  }
  finishDirective();
  return words;
}

function parseSource(source: string): SourceOutline{
  if(typeof source!=='string')throw new TypeError('Нужен исходный текст C/C++.');
  const out=emptyOutline();
  const words=lex(source.replace(/\r\n?/g,'\n'),out);
  const value=(i: number)=>words[i]?.value;
  function add(name: string|undefined,kind: SymbolKind,start: number,end: number,text: string){
    if(!nameOf(name))return;
    out.symbols.push({name,kind,line:words[start].line,end:words[end].line,signature:text.slice(0,240)});
  }
  function calls(caller: string,start: number,end: number){
    let lastLine=0;
    const seen=new Set<string>();
    for(let i=start;i<end;i++){
      const {value:callee,line}=words[i];
      if(attributes.has(callee)&&value(i+1)==='('&&words[i+1].close>i){i=words[i+1].close;continue}
      if(!nameOf(callee)||value(i+1)!=='('||typeWord.test(value(i-1)))continue;
      if(line!==lastLine){seen.clear();lastLine=line}
      if(!seen.has(callee))out.calls.push({caller,callee,line});
      seen.add(callee);
    }
  }
  function enumerators(start: number,end: number){
    for(let i=start;i<=end;i++){
      const token=words[i];
      if(i===end||token.value===','){
        if(start<i)add(value(start),'constant',start,i-1,signature(words,start,i));
        start=i+1;
      }else if(token.close>i&&token.close<end)i=token.close;
    }
  }
  // Look only at the declarator level. Parenthesised parameters, attributes,
  // array bounds and initializer calls must not become function definitions.
  function declaration(start: number,end: number,owner?: string){
    let record:RecordKind|undefined,tag:string|undefined,fn:string|undefined,alias:string|undefined;
    let constant=false,typedef=false,init=end,namespace=false;
    for(let i=start;i<end;i++){
      const token=words[i],s=token.value;
      if(s==='='||s===','){init=i;break}
      if(s==='namespace'||s==='extern'&&value(i+1)==='""')namespace=true;
      if(s==='typedef')typedef=true;
      if(s==='const'||s==='constexpr')constant=true;
      if(s==='struct'||s==='union'||s==='enum'||s==='class'){
        if(s==='class'&&record==='enum')continue;
        record=s==='class'?'struct':s;
        tag=undefined;
      }
      if(token.close>i&&token.close<end){
        if(s==='('&&value(i+1)==='*'&&nameOf(value(i+2)))alias=value(i+2);
        i=token.close;
        continue;
      }
      if(!nameOf(s))continue;
      if(record&&!tag)tag=s;
      alias=s;
      if(!fn&&value(i+1)==='('&&(i>start||owner===s)&&value(i+2)!=='*')fn=s;
    }
    return {record,tag,fn,alias,constant,typedef,init,namespace};
  }
  // SDK headers commonly give both a value and a pointer alias. A matching
  // tag and alias refer to one definition, so avoid duplicate lookup hits.
  function aliases(start: number,from: number,semi: number,tag?: string,prefix=''){
    const sig=prefix+signature(words,from,semi);
    for(let i=from;i<=semi;i++){
      if(i===semi||value(i)===','){
        const {alias}=declaration(from,i);
        if(alias!==tag)add(alias,'typedef',start,semi,sig);
        from=i+1;
      }else if(words[i].close>i&&words[i].close<semi)i=words[i].close;
    }
  }
  function scope(start: number,end: number,depth: number,owner?: string){
    if(depth>64)oversized();
    for(let i=start;i<end;i++){
      const {value:s,close}=words[i];
      if((s==='('||s==='[')&&close>i&&close<end){i=close;continue}
      if(s===':'&&i===start+1&&['private','protected','public'].includes(value(start))){
        start=i+1;continue;
      }
      if(s===';'){
        const d=declaration(start,i,owner);
        const sig=signature(words,start,d.init);
        if(d.typedef)aliases(start,start,i);
        else if(d.fn)add(d.fn,'prototype',start,i,sig);
        else if(d.constant&&(owner===undefined||d.init<i))add(d.alias,'constant',start,i,sig);
        start=i+1;
        continue;
      }
      if(s!=='{'||close<=i||close>=end)continue;
      const d=declaration(start,i,owner);
      const sig=signature(words,start,d.init);
      let last=close;
      if(d.fn){
        add(d.fn,'function',start,close,sig);
        calls(d.fn,i+1,close);
      }else if(d.init<i){
        if(d.constant)add(d.alias,'constant',start,close,sig);
      }else if(d.record){
        // A C typedef can name the record after its closing brace.
        let semi=close+1;
        while(semi<end&&semi-close<128&&value(semi)!==';'&&value(semi)!=='{')semi++;
        if(value(semi)===';'&&semi<end)last=semi;
        if(d.tag)add(d.tag,d.record,start,last,sig);
        if(d.record==='enum')enumerators(i+1,close);
        else scope(i+1,close,depth+1,d.tag??'');
        if(d.typedef&&last>close)aliases(start,close+1,last,d.tag,sig+' {…} ');
      }else if(d.namespace)scope(i+1,close,depth+1);
      i=last;start=last+1;
    }
  }
  scope(0,words.length,0);
  out.symbols.sort((a,b)=>a.line-b.line);
  return out;
}

// Keep exact offsets into the original UTF-16 string, even with CRLF, so
// callers can rewrite identifier tokens without touching literals or trivia.
function identifierTokens(source: string,onSyntax?:IdentifierVisitor): IdentifierToken[]{
  if(typeof source!=='string')throw new TypeError('Нужен исходный текст C/C++.');
  const result:IdentifierToken[]=[],normalized=source.replaceAll('\r\n','\n');
  let extra=0,next=source.indexOf('\r\n');
  function original(index:number){
    while(next!==-1&&next<index+extra){extra++;next=source.indexOf('\r\n',next+2)}
    return index+extra;
  }
  lex(normalized,emptyOutline(),(value,line,index)=>{
    const position=original(index);
    if(/[\p{ID_Continue}$]$/u.test(source.slice(Math.max(0,position-2),position))||
       /^[\p{ID_Continue}$]/u.test(source.slice(position+value.length,position+value.length+2)))return;
    result.push({value,line,position});
  },onSyntax?(value,line,index)=>onSyntax(value,line,original(index)):undefined);
  return result;
}

export {parseSource,identifierTokens};
