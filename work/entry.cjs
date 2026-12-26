const reply=obj=>process.stdout.write(JSON.stringify(obj)+'\n');
const native=process.platform==='linux' && process.argv.includes('--gtk-native');
const board=native?nativeIO.makeNativeClipboard(reply,process.argv.includes('--wayland')?'wayland':'gtk'):clip;
const store=preferences.makeStore();
const transfer = proto.createApp(board,{store});
const guest=native && mcpSession.createSessionGuest(board,{store,query:project.queryProject,
  prepareChange:projectChange.prepareChange,projectIdentity:projectChange.projectIdentity,
  createIndex:projectIndex.createIndex,runGit:gitProject.runGit,runEdit:advancedEdits.runEdit,
  runMemory:projectMemory.runMemory,version:appVersion});
const updates=updater.createUpdates(appVersion);
const monitor=process.platform==='darwin'&&process.argv.includes('--embedded')&&indexMonitor.createIndexMonitor();
async function api(msg){
  if(msg?.action==='indexWatch')return {seq:msg.seq,indexStatus:monitor?monitor.watch(msg.watch===true):null};
  if(['updates','updateLogin','updateState','updateLogout'].includes(msg?.action))return updates(msg);
  if(guest && typeof msg?.action==='string' && msg.action.startsWith('mcp')){
    if(['mcpListen','mcpListenChange','mcpStartEdits','mcpPrepare','mcpPrepareSaved','mcpProbe'].includes(msg.action)){
      const current=await transfer({action:'state'});
      if(['sending','receiving','testing'].includes(current.phase))
        return {seq:msg.seq,mcp:{phase:'error',message:'Сначала заверши передачу в редакторе.'}};
    }
    return guest.handle(msg);
  }
  if(guest && guest.busy() && !['state','result'].includes(msg?.action))
    return {...await transfer({action:'state',seq:msg.seq}),error:'Заверши запрос MCP.'};
  return transfer(msg);
}
async function start(){
  const args=process.argv.slice(2);
  if(args[0]==='--mcp'&&args.slice(1).every(flag=>['--snapshot-only','--session-edits'].includes(flag))){
    if(process.platform!=='darwin')throw Error('Запусти MCP-сервер на Mac.');
    return mcpServer.serveMcp({version:appVersion,tools:devTools.allTools,
      call:mcpSession.createSessionClient(board,{store,snapshotOnly:args.includes('--snapshot-only'),
        sessionEditsOnly:args.includes('--session-edits'),...mcpMac.macServices()})});
  }
  if (args.includes('--self-test')) {
    const test='// Пример обмена\nconst test = "Привет! 🍏";\n'.repeat(250);
    const packet=proto.encode(test);
    const f=packet.start.split(' ');
    if(proto.decode(packet.chunks,+f[4],f[5])!==test)throw Error('Ошибка самопроверки.');
    if(bundledLLVM.packaged)await llvmSmoke.verify();
    console.log('Буфер 512 '+appVersion+' · Node.js '+process.version+' · '+process.arch+' · '+board.backend+' · тест сжатия и SHA-256 пройден.');
    return;
  }
  if (native || args.includes('--embedded')) {
    let tail='';
    async function consume(line){
      let msg;
      try{msg=JSON.parse(line)}catch{return}
      if(native && msg?.clipboard==='reply'){board.respond(msg);return;}
      if(!Number.isSafeInteger(msg?.seq))return;
      reply(await api(msg));
    }
    process.stdin.setEncoding('utf8').on('data',chunk=>{
      const lines=(tail+chunk).split('\n');
      tail=lines.pop();
      lines.forEach(consume);
    });
    if(native)process.once('SIGTERM',()=>process.exit(0));
    process.stdin.on('end',()=>process.exit(0));
    if(!native) reply({html});
    return;
  }
  if(process.platform!=='linux') throw Error('На Mac открой приложение «Буфер 512».');
  if(args.includes('--install')){
    console.log('Ярлык приложения создан. '+linux.installDesktop(__filename));
  }
  if (clip.backend==='missing') console.error('Нет утилиты для буфера обмена. Пакеты Ubuntu: xclip (X11) или wl-clipboard (Wayland).');
  if(!await linux.launch(html,api))throw Error('Не удалось запустить окно. В графическом сеансе Ubuntu проверь пакеты python3-gi, gir1.2-gtk-3.0 и gir1.2-webkit2-4.1.');
  await api({action:'cancel'});
}
start().catch(e=>{console.error(e.message);process.exitCode=1});
