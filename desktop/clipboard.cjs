'use strict';
// Electron owns the clipboard on every desktop. Never read more than the protocol
// expects or send the clipboard to a renderer, including for the Linux worker.
function makeBoard(clipboard,platform){
  return {
    backend:platform,
    async read(limit=4096,signal){
      signal?.throwIfAborted();
      const text=await clipboard.readText();
      signal?.throwIfAborted();
      return Buffer.byteLength(text)<=limit?text:'';
    },
    async write(text,signal){
      signal?.throwIfAborted();
      await clipboard.writeText(text);
    },
    // The worker may have waited in the IPC queue since checking the frame.
    async writeIfCurrent(expected,text,signal){
      if(await this.read(Buffer.byteLength(expected),signal)!==expected)return false;
      await this.write(text,signal);
      return true;
    }
  };
}
module.exports={makeBoard};
