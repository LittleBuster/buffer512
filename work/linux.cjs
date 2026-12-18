'use strict';
const fs = require('node:fs');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const gtk = `
import gi,sys,json,threading
gi.require_version('Gtk','3.0')
try: gi.require_version('WebKit2','4.1')
except ValueError: gi.require_version('WebKit2','4.0')
from gi.repository import Gtk,Gdk,WebKit2 as W,GLib
pipe=open(0,'rb',closefd=False)
html=json.loads(pipe.readline())
GLib.set_prgname('clip512')
Gtk.Settings.get_default().set_property('gtk-application-prefer-dark-theme',True)
win=Gtk.Window(title='Буфер 512')
win.set_default_size(940,720)
win.set_size_request(680,520)
view=W.WebView.new_with_context(W.WebContext.new_ephemeral())
bg=Gdk.RGBA()
bg.parse('#101317')
view.set_background_color(bg)
def policy(v,d,k):
 if k==W.PolicyDecisionType.RESPONSE: return False
 if k==W.PolicyDecisionType.NAVIGATION_ACTION and d.get_navigation_action().get_request().get_uri()=='about:blank': return False
 d.ignore()
 return True
def failed(*args):
 Gtk.main_quit()
 return True
def loaded(v,event):
 if event==W.LoadEvent.FINISHED: print('ready',flush=True)
def post(manager,result):
 s=result.get_js_value().to_string()
 if chr(10) not in s and chr(13) not in s:
  sys.stdout.buffer.write(s.encode()+b'\\n')
  sys.stdout.buffer.flush()
def reply(quoted):
 view.run_javascript('window.clipReply(JSON.parse('+quoted+'))',None,None,None)
def listen():
 try:
  for line in pipe: GLib.idle_add(reply,json.dumps(line.decode()))
 finally: GLib.idle_add(Gtk.main_quit)
manager=view.get_user_content_manager()
manager.connect('script-message-received::clip',post)
if not manager.register_script_message_handler('clip'): sys.exit(1)
view.connect('decide-policy',policy)
view.connect('load-failed',failed)
view.connect('load-changed',loaded)
view.connect('web-process-terminated',failed)
win.connect('destroy',failed)
win.add(view)
win.show_all()
view.load_html(html,None)
threading.Thread(target=listen,daemon=True).start()
Gtk.main()
`;

function launch(html, handler) {
  return new Promise(resolve => {
    let child, ready = false;
    try {
      child = spawn('/usr/bin/python3', ['-I', '-c', gtk], {stdio:['pipe','pipe','ignore']});
    } catch { return resolve(false); }
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.stdin.on('error', () => child.kill());
    const send = obj => {
      if (child.stdin.writable) child.stdin.write(JSON.stringify(obj) + '\n');
    };
    async function dispatch(line) {
      if (line === 'ready') { ready = true; clearTimeout(timer); return; }
      let req;
      try { req = JSON.parse(line); } catch { return; }
      if (!req || typeof req !== 'object') return;
      try { send(await handler(req)); }
      catch (err) { send({seq:req.seq, error:String(err?.message || err)}); }
    }
    // JSON may contain literal U+2028 or U+2029. Only LF separates messages.
    let tail = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      const parts = chunk.split('\n');
      if (parts.length === 1) { tail += chunk; return; }
      parts[0] = tail + parts[0];
      tail = parts.pop();
      parts.forEach(dispatch);
    });
    const finish = code => { clearTimeout(timer); resolve(ready && code === 0); };
    child.on('error', finish);
    child.on('exit', finish);
    send(html);
  });
}

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="128" height="128"><rect x="4" y="4" width="56" height="56" rx="13" fill="#192b34"/><g stroke-width="4.3" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M17 23H47L40 16M47 23L40 30" stroke="#87f0c4"/><path d="M47 41H17L24 48M17 41L24 34" stroke="#73c7eb"/></g></svg>';
function installDesktop(sourcePath) {
  const root = join(require('node:os').homedir(), '.local/share');
  const dir = join(root, 'clip512'), apps = join(root, 'applications');
  const app = join(dir, 'clip512.cjs'), icon = join(dir, 'clip512.svg');
  const desktop = join(apps, 'clip512.desktop');
  if (/[\r\n]/.test(root + process.execPath)) throw Error('Некорректный путь установки');
  const escape = s => s.replaceAll('\\', '\\\\');
  const quote = s => '"' + escape(s.replace(/["\x60$\\]/g, '\\$&').replaceAll('%', '%%')) + '"';
  const entry = [
    '[Desktop Entry]', 'Type=Application', 'Name=Буфер 512', 'Terminal=false',
    'Categories=Development;Utility;', 'Icon=' + escape(icon),
    'Exec=' + quote(process.execPath) + ' ' + quote(app), ''
  ].join('\n');
  for (const path of [dir, apps]) fs.mkdirSync(path, {recursive:true});
  for (const [file, data] of [[app, fs.readFileSync(sourcePath)], [icon, svg], [desktop, entry]]) {
    const tmp = file + '.' + process.pid;
    fs.writeFileSync(tmp, data, {flag:'wx', mode:0o644});
    fs.renameSync(tmp, file);
  }
  return desktop;
}
module.exports = { launch, installDesktop };
