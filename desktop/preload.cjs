'use strict';
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('clip512',{
  platform:process.argv.includes('--clip512-self-test-guest')?'linux':process.platform,
  request:message=>ipcRenderer.invoke('clip512:request',message)
});
