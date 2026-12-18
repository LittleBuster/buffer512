'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const dir = fs.mkdtempSync(path.join(__dirname, 'clip-test-'));
process.env.PATH = dir;
process.env.FAKE_CLIP = path.join(dir,'text');
process.env.WAYLAND_DISPLAY = 'wayland-0';
process.env.DISPLAY = ':0';
for (const name of ['xclip', 'pbcopy', 'pbpaste', 'wl-paste', 'wl-copy']) {
  fs.writeFileSync(path.join(dir,name), `#!/bin/sh
case "$MODE" in
error) exit 1;;
slow) exec /bin/sleep 8;;
esac
case "$0 $*" in
*pbpaste*|*wl-paste*|*"xclip -selection clipboard -o"*) /bin/cat "$FAKE_CLIP";;
*) /bin/cat > "$FAKE_CLIP"; /bin/sleep 0.4 & ;;
esac
`, {mode:0o700});
}
function get(id) {
  process.env.CLIP512_BACKEND = id;
  delete require.cache[require.resolve('./clip.cjs')];
  return require('./clip.cjs');
}
(async () => {
  for (const id of ['pbcopy', 'xclip', 'wayland']) {
    const c = get(id);
    assert.equal(c.backend,id);
    for(const text of ['Привет 🌎\n\t"\0\n', '', 'A'.repeat(4096), 'Я'.repeat(2049), 'r'.repeat(1e6)]) {
      await c.write(text);
      assert.equal(await c.read(),Buffer.byteLength(text) <= 4096 ? text : '');
    }
    const max='q'.repeat(65536);
    await c.write(max);
    assert.equal(await c.read(65536),max);
    await c.write(max+'x');
    assert.equal(await c.read(65536),'');
    process.env.MODE = 'error';
    assert.equal(await c.read(),'');
    await assert.rejects(c.write('abc'));
    delete process.env.MODE;
    console.log(id+' mock OK');
  }
  const c = get('xclip');
  process.env.MODE = 'slow';
  const start = Date.now();
  await Promise.all([assert.rejects(c.write('hi')), c.read().then(r=>assert.equal(r,''))]);
  assert.ok(Date.now()-start < 5000);
  assert.equal(get('unknown').backend,'missing');
  assert.equal(await get('xclip').read instanceof Function,true);
  console.log('Timeout and missing commands OK');
})().finally(()=>fs.rmSync(dir,{recursive:true,force:true}));
