const assert = require('node:assert/strict');
const fs = require('node:fs');
const {join} = require('node:path');
const os = require('node:os');
const child = require('node:child_process');
const root = fs.mkdtempSync(join(__dirname,'linux-test-'));
process.env.HOME=join(root,'Код 512 $');
assert.equal(os.homedir(), process.env.HOME);
let launchOK = true, exitByPipe = false, requests = 0;
const originalSpawn=child.spawn;
const fake = String.raw`
import queue,sys,json,types
from unittest.mock import MagicMock
gi = sys.modules['gi'] = types.ModuleType('gi')
gi.require_version = lambda *a: None
repo = sys.modules['gi.repository'] = types.ModuleType('gi.repository')
repo.Gtk, repo.Gdk, repo.WebKit2, repo.GLib = [MagicMock() for i in range(4)]
g, w, gl = repo.Gtk, repo.WebKit2, repo.GLib
v = w.WebView.new_with_context.return_value
m = v.get_user_content_manager.return_value
queue1 = queue.Queue()
gl.idle_add.side_effect = lambda f,*a: queue1.put((f,a))
events,callbacks = {},{}
v.connect.side_effect = events.__setitem__
m.connect.side_effect = callbacks.__setitem__
text = '🟢' * 786432 + '\n\r\n"\'\\\u2028\u2029);danger(); //'
def consume(script,*args):
 assert script.startswith('window.clipReply(JSON.parse(')
 assert script.endswith('))')
 obj=json.loads(json.loads(script[len('window.clipReply(JSON.parse('):-2]))
 if obj['seq']==1: assert obj['text']==text
 if obj['seq']==2: assert obj['error']=='ошибка'
v.run_javascript.side_effect = consume
def main():
 assert v.load_html.call_args.args == ('<html>\nПроверка</html>',None)
 m.register_script_message_handler.assert_called_once_with('clip')
 events['load-changed'](v,w.LoadEvent.FINISHED)
 if not exiting:
  for i in [1,2]:
   r=MagicMock()
   r.get_js_value.return_value.to_string.return_value=json.dumps({'seq':i,'action':'test','text':text if i==1 else ''},ensure_ascii=False)
   callbacks['script-message-received::clip'](m,r)
 for i in range(1 if exiting else 2):
  f,a=queue1.get(timeout=5)
  f(*a)
 if exiting: g.main_quit.assert_called_once()
 else: assert v.run_javascript.call_count==2
g.main.side_effect=main
`;
child.spawn=(cmd,args,opts)=>{
  assert.equal(cmd,'/usr/bin/python3');
  assert.equal(args[0],'-I');
  assert(!args[2].includes('load_uri('));
  const childProc = originalSpawn(cmd,['-I','-c',launchOK ? 'exiting='+(exitByPipe?'True':'False')+'\n'+fake+'\n'+args[2] : 'import sys; sys.exit(1)'],{stdio:['pipe','pipe','inherit']});
  if (exitByPipe) childProc.stdout.once('data',()=>childProc.stdin.end());
  return childProc;
};
const linux = require('./linux.cjs');
async function run(){
  const desktop = linux.installDesktop(__filename);
  const local = join(process.env.HOME, '.local/share');
  assert.equal(desktop,join(local,'applications/clip512.desktop'));
  const entry = fs.readFileSync(desktop,'utf8');
  assert.ok(entry.includes('Name=Буфер 512'));
  assert.ok(entry.includes('Exec="'+process.execPath+'" "'));
  assert.ok(entry.includes('\\\\$'));
  const app = join(local,'clip512/clip512.cjs');
  assert.equal(fs.readFileSync(app,'utf8'),fs.readFileSync(__filename,'utf8'));
  assert.ok(fs.readFileSync(join(local,'clip512/clip512.svg'),'utf8').startsWith('<svg'));
  assert.equal(linux.installDesktop(app), desktop);
  const html='<html>\nПроверка</html>';
  const handler=async obj => {
    requests++;
    if (obj.seq===2) throw Error('ошибка');
    assert(Buffer.byteLength(obj.text)>3*1024*1024);
    await new Promise(resolve=>setTimeout(resolve,30));
    return obj;
  };
  assert.equal(await linux.launch(html,handler),true);
  assert.equal(requests,2);
  exitByPipe=true;
  assert.equal(await linux.launch(html,handler),true);
  launchOK=false;
  assert.equal(await linux.launch(html,handler),false);
  console.log('Mock HOME install, GTK bridge >3MiB roundtrip, handler errors, startup failure and pipe EOF passed');
}
run().finally(()=>fs.rmSync(root,{recursive:true,force:true}));
