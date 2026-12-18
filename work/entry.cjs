const reply=obj=>process.stdout.write(JSON.stringify(obj)+'\n');
const native=process.platform==='linux' && process.argv.includes('--gtk-native');
const board=native?nativeIO.makeNativeClipboard(reply,process.argv.includes('--wayland')?'wayland':'gtk'):clip;
const transfer = proto.createApp(board,{store:preferences.makeStore()});
const updates=updater.createUpdates(appVersion);
function api(msg){
  return ['updates','updateLogin','updateState','updateLogout'].includes(msg?.action) ? updates(msg) : transfer(msg);
}
async function start(){
  const args=process.argv.slice(2);
  if (args.includes('--self-test')) {
    const test='// Пример обмена\nconst test = "Привет! 🍏";\n'.repeat(250);
    const packet=proto.encode(test);
    const f=packet.start.split(' ');
    if(proto.decode(packet.chunks,+f[4],f[5])!==test)throw Error('Ошибка самопроверки.');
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
