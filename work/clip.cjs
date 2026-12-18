'use strict';
const { spawn } = require('node:child_process');
const { accessSync, constants } = require('node:fs');
const { delimiter, join } = require('node:path');
const env = process.env;
const commands = {
  pbcopy: [['pbpaste'], ['pbcopy']],
  wayland: [['wl-paste', '-n', '--type', 'text'], ['wl-copy', '--type', 'text/plain;charset=utf-8']],
  xclip: [['xclip', '-selection', 'clipboard', '-o'], ['xclip', '-selection', 'clipboard', '-i']]
};
function present([name]) {
  return (env.PATH || '').split(delimiter).some(dir => {
    if (!dir) return false;
    try { accessSync(join(dir, name), constants.X_OK); return true; }
    catch { return false; }
  });
}
const options = env.CLIP512_BACKEND ? [env.CLIP512_BACKEND] :
  process.platform === 'darwin' ? ['pbcopy'] :
  [env.WAYLAND_DISPLAY && 'wayland', env.DISPLAY && 'xclip'];
const backend = options.find(id => Object.hasOwn(commands, id) && commands[id].every(present)) || 'missing';

function transfer(text,maxBytes=4096) {
  return new Promise((resolve, reject) => {
    if (backend === 'missing') return reject(new Error('Нет доступа к системному буферу обмена'));
    const reading = text === undefined;
    const [cmd, ...args] = commands[backend][reading ? 0 : 1];
    // Linux writers fork a selection owner. It must not inherit pipes back to Node.
    const child = spawn(cmd, args, {
      stdio: reading ? ['ignore','pipe','ignore'] : ['pipe','ignore','ignore'],
      env: backend === 'pbcopy' ? {...env, LC_ALL: 'en_US.UTF-8'} : env
    });
    let bytes = 0, ended = false;
    const chunks = [];
    function finish(code) {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      if (code !== 0) {
        child.stdout?.destroy();
        child.stdin?.destroy();
        if (child.exitCode === null && child.pid) child.kill('SIGKILL');
        if (reading) resolve('');
        else reject(new Error('Не удалось записать текст в буфер через ' + cmd));
      } else resolve(reading ? Buffer.concat(chunks).toString('utf8') : undefined);
    }
    const timer = setTimeout(() => finish(-1), 2500);
    child.once('error', finish);
    child.once('close', finish);
    if (reading) {
      child.stdout.on('error', finish);
      child.stdout.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) finish(-1);
        else chunks.push(chunk);
      });
    } else {
      child.stdin.on('error', finish);
      child.stdin.end(text, 'utf8');
    }
  });
}
module.exports = { backend, read: (max=4096) => transfer(undefined,Math.min(max,65536)), write: text => transfer(text) };
