'use strict';
const {contextBridge,ipcRenderer}=require('electron');
// Expose one local, validated request channel, no Node or raw IPC in the page.
contextBridge.exposeInMainWorld('clip512',{request:msg=>ipcRenderer.invoke('clip512:request',msg)});
