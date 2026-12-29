import type {GuestConfig,GuestMessage,WorkerMessage} from './worker-client.cjs';
import {parentPort,workerData} from 'node:worker_threads';
import {makeNativeClipboard} from '../transport/native.cjs';
import {makeStore} from '../transport/profile.cjs';
import {createGuestApp} from './guest.cjs';
import {folderStore} from './folder.cjs';
import {createExchangeLog} from '../shared/exchange-log.cjs';

// Keep indexing, SQLite and Git off the window's event loop. Clipboard
// replies must continue to flow even while cancellation is being awaited.
if(!parentPort)throw Error('Missing project worker port');
const port=parentPort;
const {home,config,version,logRoot}:GuestConfig=workerData;
const post=(message:GuestMessage)=>port.postMessage(message);
const board=makeNativeClipboard(post,'linux');
const guest=createGuestApp(board,{store:makeStore('linux',home),folders:folderStore(home,config),version,
  onError:logRoot?createExchangeLog(logRoot,'linux',version):undefined});
let pending=Promise.resolve();
port.on('message',(message:WorkerMessage)=>{
  if(message.clipboard==='reply')return board.respond(message);
  const {id,request,shutdown}=message;
  pending=pending.then(async()=>{
    if(shutdown){
      await guest.close();
      post({id,result:null});
    }else post({id,result:await guest.handle(request)});
  }).catch(()=>post({id,failed:true}));
});
