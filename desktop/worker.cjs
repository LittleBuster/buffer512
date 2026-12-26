'use strict';
const {parentPort,workerData}=require('node:worker_threads');
const {makeNativeClipboard}=require('../work/native.cjs');
const {makeStore}=require('../work/profile.cjs');
const {createGuestApp}=require('./guest.cjs');
const {folderStore}=require('./folder.cjs');

// Keep indexing, SQLite and Git off the window's event loop. Clipboard
// replies must continue to flow even while cancellation is being awaited.
const {home,config,version}=workerData;
const board=makeNativeClipboard(request=>parentPort.postMessage(request),'linux');
const guest=createGuestApp(board,{store:makeStore('linux',home),folders:folderStore(home,config),version});
let pending=Promise.resolve();
parentPort.on('message',message=>{
  if(message.clipboard==='reply')return board.respond(message);
  const {id,request,shutdown}=message;
  pending=pending.then(async()=>{
    const result=shutdown?await guest.close():await guest.handle(request);
    parentPort.postMessage({id,result});
  }).catch(()=>parentPort.postMessage({id,failed:true}));
});
