'use strict';
// Test fixture only. Clipboard I/O is redirected to an isolated temporary file
// (host) and JSON lines (guest), never the system clipboard or a real profile.
const fs=require('node:fs');
const {join}=require('node:path');
const {createInterface}=require('node:readline');
const load=name=>require(join(process.env.CLIP512_TEST_ASAR||join(__dirname,'..'),'dist',name));
const {makeBoard}=load('desktop/clipboard.cjs');
const {serveHost}=load('desktop/host.cjs');
const {createGuestApp}=load('desktop/guest.cjs');
const {makeNativeClipboard}=load('transport/native.cjs');
const {makeStore}=load('transport/profile.cjs');
const {folderStore}=load('desktop/folder.cjs');
const platform=process.argv[2];
const home=process.cwd();
const version=fs.readFileSync(join(__dirname,'../VERSION'),'utf8').trim();
const store=makeStore(platform,home);
async function run(){
  if(platform==='darwin'){
    const path=process.env.BOARD;
    const board=makeBoard({
      readText:()=>fs.readFileSync(path,'utf8'),
      writeText:text=>{
        fs.writeFileSync(path+'.mac',text);
        fs.appendFileSync(path+'.sent',text+'\n');
        fs.renameSync(path+'.mac',path);
      }
    },platform);
    return serveHost({board,store,version,platform,services:{},flags:[]});
  }
  const reply=msg=>process.stdout.write(JSON.stringify(msg)+'\n');
  const board=makeNativeClipboard(reply,'linux');
  const guest=createGuestApp(board,{store,version,folders:folderStore(home)});
  await guest.handle({action:'mcpChooseFolder',chosen:join(home,'project')});
  const input=createInterface({input:process.stdin});
  input.on('line',line=>{
    const msg=JSON.parse(line);
    if(msg.clipboard==='reply')board.respond(msg);
    else guest.handle(msg).then(reply);
  });
  input.on('close',()=>guest.close());
}
run().catch(error=>{console.error(error);process.exitCode=1});
