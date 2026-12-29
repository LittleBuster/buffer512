'use strict';
// Bounded preprocessor model for queries on the guest. Deliberately avoids
// eval(), a shell and compiler invocations. Unknown branch results stay null.
const ident=/^[A-Za-z_$][\w$]*$/;
const tokenize=text=>text.match(/\s+|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[A-Za-z_$][\w$]*|\d[\w.]*|##|&&|\|\||==|!=|>=|<=|<<|>>|\.\.\.|./g)||[];
const limit=()=>{throw Error('Слишком сложная подстановка макроса.')};
const skip=(tokens,i)=>{while(i<tokens.length&&/^\s/.test(tokens[i]))i++;return i};
function directives(text){
  // Replace comments with whitespace while retaining physical line numbers.
  const source=text.replace(/"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?|\/\*[\s\S]*?(?:\*\/|$)|\/\/(?:\\\n|[^\n])*/g,
    value=>value.startsWith('/')?' '+value.replace(/[^\n]/g,''):value);
  const lines=source.split('\n'),out=[];
  for(let i=0;i<lines.length;i++){
    const line=i+1;
    let raw=lines[i];
    while(raw.endsWith('\\')&&i+1<lines.length)raw=raw.slice(0,-1)+lines[++i];
    const m=/^\s*#\s*(\w+)(.*)$/.exec(raw);
    if(!m)continue;
    const op=m[1],arg=m[2].trim();
    if(op==='define'){
      const d=/^([A-Za-z_$][\w$]*)(?:\(([^)]*)\))?(.*)$/.exec(arg);
      if(!d)continue;
      const params=d[2]===undefined?null:d[2].trim()?d[2].split(',').map(p=>p.trim()):[];
      out.push({op,line,end:i+1,name:d[1],params,body:d[3].trim()});
    }else if(['include','if','ifdef','ifndef','elif','else','endif','undef','pragma'].includes(op))
      out.push({op,line,arg});
  }
  return out;
}

function readArgs(tokens,open){
  let depth=0,from=open+1;
  const args=[];
  for(let i=from;i<tokens.length;i++){
    const token=tokens[i];
    if(token==='(')depth++;
    if(token===')'||token===','&&!depth){
      if(depth){depth--;continue}
      const part=tokens.slice(from,i).join('').trim();
      if(part||args.length||token===',')args.push(part);
      if(token===')')return {args,end:i};
      from=i+1;
    }
  }
  throw Error('Незавершённый вызов макроса.');
}
function expand(text,macros){
  let steps=0,budget=128*1024;
  function replace(text,blocked){
    if(blocked.size>32||++steps>1024||(budget-=text.length)<0)limit();
    const tokens=tokenize(text);
    let result='';
    for(let i=0;i<tokens.length;i++){
      const name=tokens[i],macro=macros.get(name);
      if(!macro||blocked.has(name)){result+=name;continue}
      let body=macro.body;
      if(body.length>16384)limit();
      if(macro.params){
        const open=skip(tokens,i+1);
        if(tokens[open]!=='('){result+=name;continue}
        const {args,end}=readArgs(tokens,open);i=end;
        const params=macro.params,rest=params.at(-1)?.endsWith('...');
        const count=params.length-(rest?1:0);
        if(args.length<count||!rest&&args.length!==count)throw Error('Проверь число параметров макроса.');
        const actual=new Map(params.slice(0,count).map((p,j)=>[p,args[j]]));
        if(rest)actual.set(params.at(-1).slice(0,-3)||'__VA_ARGS__',args.slice(count).join(', '));
        const values=tokenize(body);
        body='';
        let paste=false;
        for(let j=0;j<values.length;j++){
          const word=values[j];
          if(word==='##'){
            body=body.trimEnd();j=skip(values,j+1)-1;paste=true;continue;
          }
          if(word==='#'){
            const next=skip(values,j+1);
            if(actual.has(values[next])){
              body+=JSON.stringify(actual.get(values[next]));j=next;continue;
            }
          }
          if(actual.has(word)){
            const arg=actual.get(word);
            body+=paste||values[skip(values,j+1)]==='##'?arg:replace(arg,blocked);
          }else body+=word;
          if(body.length>16384)limit();
          paste=false;
        }
      }
      result+=replace(body,new Set([...blocked,name]));
      if(result.length>16384)limit();
    }
    return result;
  }
  return replace(text,new Set());
}

const precedence=new Map([
  ['||',1],['&&',2],['|',3],['^',4],['&',5],['==',6],['!=',6],['<',7],['>',7],['<=',7],['>=',7],
  ['<<',8],['>>',8],['+',9],['-',9],['*',10],['/',10],['%',10]
]);
function binary(op,a,b){
  switch(op){
  case '||':return +(!!a||!!b);
  case '&&':return +(!!a&&!!b);
  case '==':return +(a===b);
  case '!=':return +(a!==b);
  case '<':return +(a<b);
  case '<=':return +(a<=b);
  case '>':return +(a>b);
  case '>=':return +(a>=b);
  case '+':return a+b;
  case '-':return a-b;
  case '*':return a*b;
  case '/':return Math.trunc(a/b);
  case '%':return a%b;
  }
  if(Math.abs(a)>2147483647||Math.abs(b)>2147483647)limit();
  switch(op){
  case '&':return a&b;
  case '|':return a|b;
  case '^':return a^b;
  case '<<':if(b>30||b<0)limit();return a*(2**b);
  case '>>':if(b>30||b<0)limit();return a>>b;
  }
  limit();
}
function condition(arg,macros){
  try{
    const defined=arg.replace(/\bdefined\s*(?:\(\s*([A-Za-z_$][\w$]*)\s*\)|([A-Za-z_$][\w$]*))/g,
      (_,a,b)=>macros.has(a||b)?'1':'0');
    const words=tokenize(expand(defined,macros)).filter(w=>w.trim());
    let pos=0;
    function parse(min,depth){
      if(depth>64)limit();
      const s=words[pos++];
      let x;
      if(s==='('){x=parse(1,depth+1);if(words[pos++]!==')')limit()}
      else if(s==='!')x=+!parse(11,depth+1);
      else if(s==='~')x=~parse(11,depth+1);
      else if(s==='-')x=-parse(11,depth+1);
      else if(s==='+')x=parse(11,depth+1);
      else if(s&&ident.test(s))x=0;
      else if(s&&/^(?:0[xX][\da-fA-F]+|0[bB][01]+|\d+)[ULul]*$/.test(s)){
        const n=s.replace(/[uUlL]+$/,'');
        x=/^0[0-7]+$/.test(n)?Number.parseInt(n,8):Number(n);
      }else limit();
      if(!Number.isSafeInteger(x))limit();
      while(precedence.get(words[pos])>=min){
        const op=words[pos++];
        x=binary(op,x,parse(precedence.get(op)+1,depth+1));
        if(!Number.isSafeInteger(x))limit();
      }
      return x;
    }
    const value=parse(1,0);
    return pos===words.length?!!value:null;
  }catch{return null}
}
const not=x=>x==null?null:!x;
const and=(a,b)=>a===false||b===false?false:a==null||b==null?null:true;
function preprocess(files,main,config){
  const macros=new Map([...config].map(([key,body])=>[key,{body,params:null}]));
  const stack=new Set(),once=new Set(),items=[];
  // Budget repeated expansion of the same header independently of the size
  // of the translation unit. Each source can be read once without penalty.
  const seen=new Set();
  let unresolved=0,visits=0,remaining=Math.floor(require('node:v8').getHeapStatistics().total_available_size/16);
  function visit(path){
    if(once.has(path))return;
    if(!files.has(path)||stack.has(path)||++visits>256){unresolved++;return}
    const current=files.get(path);
    if(seen.has(path)&&(remaining-=current.text.length)<0){unresolved++;return}
    seen.add(path);
    stack.add(path);
    const includes=new Map(current.includes.map(d=>[d.line,d.resolved]));
    const nesting=[];
    let active=true;
    for(const d of directives(current.text)){
      const {op,arg,line}=d;
      if(op==='define'||op==='undef'||op==='include'||op==='pragma'){
        if(active===true){
          if(op==='define')macros.set(d.name,d);
          if(op==='undef')macros.delete(arg);
          if(op==='include')visit(includes.get(line));
          if(op==='pragma'&&arg==='once')once.add(path);
        }
        continue;
      }
      if(op==='endif'){
        const previous=nesting.pop();
        if(!previous)continue;
        if(previous.item)previous.item.end=line-1;
        active=previous.parent;
        continue;
      }
      if(op==='else'||op==='elif'){
        if(!nesting.length)continue;
        if(nesting.at(-1).item)nesting.at(-1).item.end=line-1;
      }else nesting.push({parent:active,remaining:active});
      const frame=nesting.at(-1);
      const test=op==='else'?true:op==='ifdef'?macros.has(arg):op==='ifndef'?!macros.has(arg):condition(arg,macros);
      active=and(frame.remaining,test);
      frame.remaining=and(frame.remaining,not(test));
      if(path===main){
        frame.item={line,directive:'#'+op,expression:arg.slice(0,512),depth:nesting.length,active};
        items.push(frame.item);
      }
    }
    stack.delete(path);
  }
  visit(main);
  return {macros,items,unresolved};
}
module.exports={directives,expand,preprocess};
