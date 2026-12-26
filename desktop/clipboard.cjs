'use strict';
// Electron owns the clipboard on every desktop. Never read more than the protocol
// expects or send the clipboard to a renderer, including for the Linux worker.
function makeBoard(clipboard,platform){
  return {
    backend:platform,
    async read(limit=4096,signal){
      signal?.throwIfAborted();
      const text=clipboard.readText();
      return Buffer.byteLength(text)<=limit?text:'';
    },
    async write(text,signal){
      signal?.throwIfAborted();
      clipboard.writeText(text);
    }
  };
}
module.exports={makeBoard};
