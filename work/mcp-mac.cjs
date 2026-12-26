'use strict';
const {dirname,join}=require('node:path');
const {execFile}=require('node:child_process');
const {homedir}=require('node:os');
const {createIndexMonitor}=require('./index-monitor.cjs');
const {createActivity}=require('./mcp-activity.cjs');

// The app launcher supplies a minimal, known environment. A standalone JS
// invocation (including the protocol tests) never starts a native helper.
function macServices(){
  const bin=dirname(process.execPath);
  if(process.platform!=='darwin'||process.env.BUFFER512_BUNDLE!=='1'||
     bin!==join(dirname(__dirname),'MacOS')||process.execPath!==join(bin,'node'))return {};
  const helper=join(bin,'Clip512');
  function run(args,input,signal){
    return new Promise((resolve,reject)=>{
      const child=execFile(helper,args,{encoding:'utf8',timeout:45000,maxBuffer:210000,signal},
        (err,output)=>{
          if(err)reject(Error('Не удалось открыть хранилище проекта. Проверь доступ к Связке ключей и папке приложения.'));
          else resolve(output);
        });
      child.stdin?.on('error',()=>{});
      child.stdin?.end(input);
    });
  }
  return {
    activity:createActivity(homedir()),indexMonitor:createIndexMonitor(),
    viewer:async()=>{
      try{return JSON.parse(await run(['--viewer-status'])).viewer}
      catch{return 'unknown'}
    },
    vault:{
      async load(){
        const data=await run(['--project-vault','load']);
        try{return JSON.parse(data)}catch{throw Error('Не удалось прочитать сохранённый снимок.')}
      },
      save:(data,signal)=>run(['--project-vault','save'],JSON.stringify(data),signal),
      forget:()=>run(['--project-vault','forget'])
    }
  };
}
module.exports={macServices};
