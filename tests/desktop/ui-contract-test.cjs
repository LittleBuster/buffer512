'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const {isUiRequest}=require('../../dist/desktop/ui-request.cjs');

test('Each UI command accepts only its own fields, including explicit false choices',()=>{
  const folderId='665e3c15-d593-49f9-8a15-93b0a093d46e';
  for(const payload of [
    {action:'mcpState'},{action:'send',text:'abc'},{action:'copy',text:'тест'},
    {action:'mcpEnableIndex',remember:false},{action:'mcpEnableBothGit',remember:true},
    {action:'mcpAddFolder',git:false},{action:'mcpAutoOn',git:true},
    {action:'authorize',text:'',remember:false},{action:'indexWatch',watch:false},
    {action:'mcpRemoveFolder',folderId},{action:'readErrorLog'},{action:'openErrorLog'}
  ])assert.ok(isUiRequest({seq:1,...payload}),payload.action);
  for(const payload of [
    {action:'mcpState',seq:0},{action:'send'},{action:'copy',text:4},
    {action:'mcpEnableIndex'},{action:'mcpEnableBothGit',remember:1},
    {action:'mcpAddFolder'},{action:'mcpAutoOn',git:'true'},{action:'mcpState',text:'unused'},
    {action:'authorize',text:''},{action:'indexWatch'},{action:'mcpRemoveFolder'},
    {action:'mcpRemoveFolder',folderId:'short'},{action:'mcpChooseFolder',chosen:'/tmp'},
    {action:'mcpState',shutdown:true},{action:'undefinedAction'},
    {action:'readErrorLog',path:'/tmp'},{action:'readErrorLog',text:'override'},{action:'readErrorLog',limit:5000}
  ])assert.equal(isUiRequest({seq:1,...payload}),false,payload.action);
});

function preload(respond){
  let bridge;
  const failures=[];
  const electron={
    contextBridge:{exposeInMainWorld(key,value){assert.equal(key,'clip512');bridge=value}},
    ipcRenderer:{send(...args){failures.push(args)},async invoke(channel){assert.equal(channel,'clip512:request');return respond()}}
  };
  runInNewContext(fs.readFileSync(join(__dirname,'../../dist/desktop/preload.cjs'),'utf8'),{
    exports:{},process:{argv:[],platform:'linux'},require(name){assert.equal(name,'electron');return electron}
  });
  return {bridge,failures};
}

test('Preload rejects out-of-order and mismatched replies and preserves application errors',async()=>{
  let reply;
  const {bridge,failures}=preload(()=>reply);
  const request=()=>bridge.request({seq:42,action:'mcpLog'});
  reply={seq:41,entries:[]};
  await assert.rejects(request(),/Неверный ответ/);
  reply={seq:42,indexStatus:null};
  await assert.rejects(request(),/Неверный ответ/);
  assert.deepEqual(failures,[['clip512:bridge-error','mcpLog']]);
  reply={seq:42,error:'Ошибка приложения'};
  assert.equal(await request(),reply);
  reply={seq:42,entries:[]};
  assert.equal(await request(),reply);
  assert.equal(failures.length,1);
  reply={seq:42,opened:true};
  assert.equal(await bridge.request({seq:42,action:'openErrorLog'}),reply);
  await assert.rejects(request(),/Неверный ответ/);
  assert.equal(failures.length,2);
});

test('Error journal replies are distinct from MCP activity and never report a read failure to the same journal',async()=>{
  let reply;
  const {bridge,failures}=preload(()=>reply);
  const read=()=>bridge.request({seq:2,action:'readErrorLog'});
  reply={seq:2,entries:[]};
  await assert.rejects(read(),/Неверный ответ/);
  const view={...reply,folder:'/app/Logs',truncated:false,skipped:0};
  reply={...view,skipped:-1};
  await assert.rejects(read(),/Неверный ответ/);
  reply={...view,entries:[{action:'read_file',start:0,status:'done'}]};
  await assert.rejects(read(),/Неверный ответ/);
  reply={seq:2,error:'Не удалось прочитать журнал ошибок.'};
  assert.equal(await read(),reply);
  reply={...view,entries:[{time:new Date().toISOString(),platform:'linux',action:'send',source:'transfer',reason:'Нет ответа'}]};
  assert.equal(await read(),reply);
  assert.deepEqual(failures,[]);
  await assert.rejects(bridge.request({seq:2,action:'mcpLog'}),/Неверный ответ/);
});
