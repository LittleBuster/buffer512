'use strict';
// GTK owns the system clipboard. Reads occur only during explicit operations.
function makeNativeClipboard(emit,backend,timeout=3000) {
  let index=0;
  const requests=new Map();
  function operation(clipboard, options){
    return new Promise((resolve,reject)=>{
      const id=++index;
      const timer=setTimeout(()=>{
        requests.delete(id);
        reject(new Error('Буфер обмена не ответил. Вернись в окно и повтори.'));
      },timeout);
      requests.set(id,msg=>{
        clearTimeout(timer);
        if(!msg.ok)return reject(new Error('Нет доступа к буферу обмена.'));
        resolve(clipboard==='read'&&typeof msg.text==='string'&&Buffer.byteLength(msg.text)<=options.limit?msg.text:'');
      });
      emit({id,clipboard,...options});
    });
  }
  return {backend,read:limit=>operation('read',{limit}),write:text=>operation('write',{text}),
    respond(msg){
      const callback=requests.get(msg.id);
      if(callback){requests.delete(msg.id); callback(msg);}
    }};
}
module.exports={makeNativeClipboard};
