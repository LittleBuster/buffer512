const fs=require('node:fs'),path=require('node:path'),{spawn,execFileSync}=require('node:child_process'),assert=require('node:assert/strict');
const {setTimeout: wait}=require('node:timers/promises');
const work=__dirname;
const arch=process.env.MAC_ARCH||execFileSync('uname',['-m'],{encoding:'utf8'}).trim();
assert.ok(['arm64','x86_64'].includes(arch),'MAC_ARCH must be arm64 or x86_64');
const temp=fs.mkdtempSync(path.join(work,'mock-board-'));
process.on('exit',()=>fs.rmSync(temp,{force:true,recursive:true}));
// Test the exact artifact downloaded by users, including executable bits and signature.
const bundle=path.join(temp,'Буфер 512.app'),root=path.join(bundle,'Contents');
execFileSync('ditto',['-x','-k',path.join(work,'../outputs/Clip512-macOS-'+arch+'.zip'),temp]);
execFileSync('codesign',['--verify','--strict','--deep',bundle]);
for(const name of ['Clip512','node']){
  const file=path.join(root,'MacOS',name);
  const slices=execFileSync('lipo',['-archs',file],{encoding:'utf8'}).trim().split(/\s+/);
  assert.deepEqual(slices,[arch],name+' architecture must match the release ZIP');
}
// Rosetta can make a mixed bundle appear to work. Verify the actual runtime too.
const runtime=execFileSync(path.join(root,'MacOS','node'),
  ['-p','process.platform+":"+process.arch+":"+process.versions.node.split(".")[0]'],
  {encoding:'utf8',env:{HOME:temp,PATH:temp}}).trim();
assert.equal(runtime,'darwin:'+(arch==='x86_64'?'x64':'arm64')+':24');
console.log('Packaged launcher and runtime OK',arch,runtime);
const version=fs.readFileSync(path.join(work,'../VERSION'),'utf8').trim();
const init={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'packaging',version:'1'}}};
const input=[init,{jsonrpc:'2.0',method:'notifications/initialized'},{jsonrpc:'2.0',id:2,method:'tools/list'}].map(m=>JSON.stringify(m)+'\n').join('');
const rpc=execFileSync(path.join(root,'MacOS','Clip512'),['--mcp'],{input,encoding:'utf8',timeout:12000});
const [handshake,discovery]=rpc.trim().split('\n').map(s=>JSON.parse(s));
assert.equal(handshake.result.serverInfo.version,version);
assert.deepEqual(discovery.result.tools.map(t=>t.name),['list_files','read_file','grep','find_symbol',
  'start_edit_session','end_edit_session','project_status','check_connection','open_project','close_project',
  'create_file','edit_file','rename_file','delete_file','create_directory','remove_directory',
  'project_summary','project_tree','file_outline','get_function','get_struct','get_callers','get_callees',
  'get_dependencies','get_references','get_changes','read_source','file_info','search_code','find_definition',
  'copy_file','append_file','edit_lines',...require('./git-tools.cjs').gitTools.map(t=>t.name),
  ...require('./dev-tools.cjs').extraTools.map(t=>t.name)]);
assert.equal(new Set(discovery.result.tools.map(t=>t.name)).size,84);
const localRpc=execFileSync(path.join(root,'MacOS','Clip512'),['--mcp','--snapshot-only'],{input,encoding:'utf8',timeout:12000});
assert.equal(localRpc,rpc);
const editsRpc=execFileSync(path.join(root,'MacOS','Clip512'),['--mcp','--snapshot-only','--session-edits'],{input,encoding:'utf8',timeout:12000});
assert.equal(editsRpc,rpc);
const viewer=JSON.parse(execFileSync(path.join(root,'MacOS','Clip512'),['--viewer-status'],{encoding:'utf8',timeout:10000}));
assert.ok(['detected','not_seen','unknown'].includes(viewer.viewer));
execFileSync(process.execPath,[path.join(work,'../scripts/test-mcp-stdio.cjs'),
  path.join(root,'MacOS','node'),path.join(root,'Resources','clip512.cjs')],{stdio:'inherit',timeout:115000});
assert.equal(execFileSync('plutil',['-extract','CFBundleShortVersionString','raw','-o','-',path.join(root,'Info.plist')],{encoding:'utf8'}).trim(),version);
assert.ok(fs.statSync(path.join(root,'Resources','Licenses','Node.js.txt')).size>1000);
const board=path.join(temp,'board');
fs.writeFileSync(board,'empty');
const platformShim=path.join(temp,'simulate-linux.cjs');
fs.writeFileSync(platformShim,"Object.defineProperty(process,'platform',{value:'linux'});");
const generated=path.join(work,'../outputs/clip512.cjs');
assert.ok(fs.readFileSync(generated).equals(fs.readFileSync(path.join(root,'Resources','clip512.cjs'))));
// Exercise the real packaged Node, helper selection, scoped mode and persistent
// activity path without touching the actual user's Keychain or clipboard.
async function checkScopedServer(){
 const contents=path.join(temp,'isolated'),bin=path.join(contents,'MacOS');
 const support=path.join(temp,'Library','Application Support');
 const dir=path.join(contents,'Resources');
 fs.mkdirSync(support,{recursive:true});
 fs.mkdirSync(bin,{recursive:true});
 fs.mkdirSync(dir);
 fs.copyFileSync(path.join(root,'MacOS','node'),path.join(bin,'node'));
 fs.copyFileSync(generated,path.join(dir,'clip512.cjs'));
 fs.writeFileSync(path.join(bin,'Clip512'),[
   '#!/bin/sh','test "$1" = --project-vault && test "$2" = load || exit 1',
   'if [ -f "$HOME/saved" ]; then /bin/cat "$HOME/saved"; else echo null; fi',''
 ].join('\n'),{mode:0o700});
 const child=spawn(path.join(bin,'node'),[path.join(dir,'clip512.cjs'),'--mcp','--snapshot-only'],{
   env:{HOME:temp,PATH:temp,BUFFER512_BUNDLE:'1'},stdio:['pipe','pipe','inherit']});
 const lines=require('node:readline').createInterface({input:child.stdout})[Symbol.asyncIterator]();
 const reply=async()=>JSON.parse((await lines.next()).value);
 const read=async id=>{
   child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',
     params:{name:'read_file',arguments:{path:'demo.c'}}})+'\n');
   return (await reply()).result;
 };
 try{
   child.stdin.write(input);
   await reply();await reply();
   assert.match((await read(3)).content[0].text,/Только снимок/);
   fs.writeFileSync(path.join(temp,'saved'),JSON.stringify({v:1,created:Date.now(),files:[['demo.c','int demo_value;']]}));
   assert.match((await read(4)).content[0].text,/demo_value/);
   fs.unlinkSync(path.join(temp,'saved'));
   assert.match((await read(5)).content[0].text,/Только снимок/);
   const log=fs.readFileSync(path.join(support,'Clip512','Session','activity.json'),'utf8');
   assert.deepEqual(JSON.parse(log).map(e=>e.status),['error','done','error']);
   assert.ok(log.includes('demo.c')&&!log.includes('demo_value'));
   console.log('Scoped MCP, native helper bridge and activity file OK');
 }finally{child.stdin.end()}
}
// Record frames at write time. Sampling the clipboard between two state
// requests can see the previous raw copy or miss a short-lived frame.
const sizes=board+'.sizes';
const writeBoard=`/bin/cat > "$BOARD.tmp.$$" || exit 1
if [ -f "$BOARD.sizes" ]; then
  /usr/bin/wc -c < "$BOARD.tmp.$$" >> "$BOARD.sizes" || exit 1
fi
/bin/mv "$BOARD.tmp.$$" "$BOARD"`;
for(const [cmd,prog] of Object.entries({pbpaste:'/usr/bin/head -c 500 "$BOARD"',pbcopy:writeBoard,
  xclip:'case "$*" in *-o) /bin/cat "$BOARD";; *) '+writeBoard+';; esac'})){
 fs.writeFileSync(path.join(temp,cmd),'#!/bin/sh\n'+prog+'\n',{mode:0o700});
}
function start(node, file, backend){
 const role=backend==='xclip'?['--require',platformShim]:[];
 const c=spawn(node,[...role,file,'--embedded'],{env:{HOME:temp,PATH:temp,BOARD:board,CLIP512_BACKEND:backend},stdio:['pipe','pipe','inherit']});
 let seq=0,buf='';
 let load;const ready=new Promise(r=>load=r);
 const pending=new Map();
 c.stdout.setEncoding('utf8').on('data',chunk=>{
  const parts=(buf+chunk).split('\n');buf=parts.pop();
  for(const piece of parts){
   const msg=JSON.parse(piece);
   if(msg.html){assert.ok(msg.html.includes('window.clipReply')&&msg.html.includes('Тест буфера'));load();continue}
   pending.get(msg.seq)(msg);pending.delete(msg.seq);
  }
 });
 async function run(action,text){
   await ready;
   return new Promise(resolve=>{
    pending.set(++seq,resolve);
    c.stdin.write(JSON.stringify({seq,action,text})+'\n');
   });
 }
 return {run,finish:()=>c.stdin.end()};
}
(async()=>{
 await checkScopedServer();
 const a=start(path.join(root,'MacOS','node'),path.join(root,'Resources','clip512.cjs'),'pbcopy');
 const b=start(process.execPath,path.join(work,'../outputs/clip512.cjs'),'xclip');
 const timeout=setTimeout(()=>{console.error('timeout');process.exit(1)},90000);
 try {
   for(const peer of [a,b])assert.equal((await peer.run('test')).phase,'testing');
   for(let i=0;i<600;i++){
    await wait(60);
    const states=await Promise.all([a.run('state'),b.run('state')]);
    for(const s of states)assert.notEqual(s.phase,'error',s.message);
    if(states.every(s=>s.phase==='done'))break;
   }
   const ma=await a.run('state'),ub=await b.run('state');
   for(const s of [ma,ub]){
    assert.equal(s.phase,'done',s.message);assert.ok(s.persisted);
    assert.equal(s.profile.up.bytes,500);assert.equal(s.profile.down.bytes,65536);
   }
   assert.deepEqual(ma.profile,ub.profile);
   console.log('Packaged calibration using two independent processes',ma.profile);
   const sample=fs.readFileSync(path.join(work,'protocol.cjs'),'utf8')+'\u2028\u2029\r\n"Привет! 👋🏻"\t🌏\n</script>\n';
   for(const [sender,receiver,text] of [[b,a,sample],[a,b,'Принято!\n'+sample.slice(0,2000)]]){
    fs.writeFileSync(sizes,'');
    assert.equal((await receiver.run('receive')).phase,'receiving');
    assert.equal((await sender.run('send',text)).phase,'sending');
    for(let i=0;i<200;i++){
     await wait(60);
     const result=await receiver.run('state');
     if(result.phase==='error')throw Error(result.message);
     if(result.phase==='done')break;
    }
    const result=await receiver.run('result');
    assert.equal(result.phase,'done');
    assert.equal(result.text,text);
    assert.equal((await sender.run('state')).phase,'done');
    const written=fs.readFileSync(sizes,'utf8').trim().split(/\s+/).map(Number);
    fs.unlinkSync(sizes);
    const limit=sender===a?4096:500;
    assert.ok(written.length>=2*result.total+3,'missing data, acknowledgements or handshake');
    for(const bytes of written)assert.ok(bytes>0&&bytes<=limit,`frame of ${bytes} bytes exceeds ${limit}`);
    await receiver.run('copy',result.text);
    assert.equal(fs.readFileSync(board,'utf8'),text);
    console.log('Checked',Buffer.byteLength(text),'bytes in',result.total,'frames via mock board and two real Node processes');
   }
 }finally{clearTimeout(timeout);a.finish();b.finish()}
})().catch(err=>{console.error(err);process.exitCode=1});
