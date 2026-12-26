'use strict';
// Run on Windows x64 after npm ci --prefix windows. No bundler or installer.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {join, dirname, resolve} = require('node:path');
const {tmpdir} = require('node:os');
const {createRequire} = require('node:module');
const {spawnSync} = require('node:child_process');

const root = resolve(__dirname, '..');
const win = join(root, 'windows');
const dep = createRequire(join(win, 'package.json'));
const output = join(root, 'outputs');
const stage = join(output, 'windows');
const folder = join(stage, 'Clip512');
const archive = join(output, 'Clip512-Windows-x86_64.zip');
const icon = join(root, 'assets', 'clip512.png');
const version = fs.readFileSync(join(root, 'VERSION'), 'utf8').trim();
const productName = 'Буфер 512';

function run(file, args, options) {
  // A GUI executable can return immediately from a PowerShell command line.
  // Wait on the actual process and fail on timeout, signal or nonzero exit.
  const child = spawnSync(file, args, {stdio:'inherit', windowsHide:true, timeout:180000, ...options});
  if (child.error) throw child.error;
  assert.equal(child.status, 0, file+' failed ('+(child.signal || child.status)+')');
}

function checkArchitecture(bytes) {
  assert.equal(bytes.readUInt16LE(0), 0x5a4d, 'Not a Windows executable');
  const pe = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.readUInt32LE(pe), 0x4550, 'Invalid PE signature');
  assert.equal(bytes.readUInt16LE(pe+4), 0x8664, 'Expected x86-64');
  assert.equal(bytes.readUInt16LE(pe+24), 0x20b, 'Expected PE32+');
  return pe;
}

function executable(bytes) {
  const pe = checkArchitecture(bytes);
  // Keep the upstream signature intact if the runtime ships signed.
  if (bytes.readUInt32LE(pe+24+112+4*8+4)) {
    console.warn('Signed runtime: keeping the original EXE resources and using the app window icon.');
    return bytes;
  }
  const {NtExecutable, NtExecutableResource, Resource, Data} = dep('resedit');
  const exe = NtExecutable.from(bytes);
  const resources = NtExecutableResource.from(exe);
  const png = fs.readFileSync(icon);
  assert.equal(png.readUInt32BE(16), 256);
  assert.equal(png.readUInt32BE(20), 256);
  const group = Resource.IconGroupEntry.fromEntries(resources.entries)[0];
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group?.id ?? 1, group?.lang ?? 1033,
    [Data.RawIconItem.from(png, 256, 256, 32)]);
  for (const info of Resource.VersionInfo.fromEntries(resources.entries)) {
    info.setFileVersion(version);
    info.setProductVersion(version);
    for (const lang of info.getAllLanguagesForStringValues()) {
      info.setStringValues(lang, {ProductName:productName, FileDescription:productName,
        CompanyName:'LittleBuster', InternalName:'Clip512', OriginalFilename:'Clip512.exe'});
    }
    info.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(exe);
  const result = Buffer.from(exe.generate());
  checkArchitecture(result);
  assert.ok(result.includes(png), 'Missing executable icon');
  return result;
}

function packageApp(dist) {
  for (const file of ['LICENSE','LICENSES.chromium.html','locales/ru.pak','resources.pak','icudtl.dat']) {
    assert.ok(fs.statSync(join(dist,file)).size > 0, 'Missing Electron file: '+file);
  }
  assert.equal(fs.readFileSync(join(dist,'version'),'utf8').trim().replace(/^v/,''), dep('./package.json').devDependencies.electron);
  fs.rmSync(folder,{recursive:true,force:true});
  fs.mkdirSync(stage,{recursive:true});
  fs.cpSync(dist,folder,{recursive:true,filter:file=>
    file!==join(dist,'electron.exe') && file!==join(dist,'resources','default_app.asar')});
  fs.writeFileSync(join(folder,'Clip512.exe'), executable(fs.readFileSync(join(dist,'electron.exe'))));
  const app = join(folder,'resources','app');
  assert.ok(!fs.existsSync(app+'.asar') && !fs.existsSync(join(folder,'resources','default_app.asar')));
  fs.mkdirSync(app);
  const manifest = {name:'clip512',productName,version,private:true,main:'main.cjs'};
  fs.writeFileSync(join(app,'package.json'), JSON.stringify(manifest,null,2)+'\n');
  fs.copyFileSync(icon,join(app,'icon.png'));
  // Explicit allowlist: don't ship test code, build dependencies or GTK/Swift helpers.
  for (const file of ['main.cjs','preload.cjs','services.cjs']) fs.copyFileSync(join(win,file),join(app,file));
  for (const file of ['ui.html','protocol.cjs','profile.cjs','calibrate.cjs','updates.cjs','project.cjs',
    'mcp-activity.cjs','index-monitor.cjs','mcp-link.cjs','mcp-session.cjs','mcp-server.cjs','mcp-tools.cjs','index-tools.cjs','git-tools.cjs',
    'dev-tools.cjs','analysis-tools.cjs','edit-tools.cjs','memory-tools.cjs','session-operations.cjs','session-transfer.cjs',
    'mcp-change.cjs','mcp-edits.cjs']) {
    fs.copyFileSync(join(root,'work',file),join(app,file));
  }
}

function build() {
  assert.equal(process.platform,'win32','Use a Windows runner');
  assert.equal(process.arch,'x64','Use x64 Node.js');
  assert.match(version,/^\d+\.\d+\.\d+$/);
  // Electron 45 fetches its checksummed runtime on first require.
  const runtime = dep('electron');
  assert.equal(runtime,join(win,'node_modules','electron','dist','electron.exe'));
  packageApp(dirname(runtime));

  const installed = join(process.env.ProgramFiles || 'C:\\Program Files','7-Zip','7z.exe');
  const zip = fs.existsSync(installed) ? installed : '7z.exe';
  const scratch = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),'Clip512-test-')));
  try {
    const candidate = join(stage,'Clip512-Windows-x86_64.zip');
    fs.rmSync(candidate,{force:true});
    run(zip,['a','-tzip','-mx=6',candidate,'Clip512'],{cwd:stage});
    run(zip,['x','-y',candidate,'-o'+scratch],{cwd:scratch});
    const env = {...process.env};
    for (const key of ['NODE_OPTIONS','NODE_PATH','ELECTRON_RUN_AS_NODE']) delete env[key];
    for (const key of ['APPDATA','LOCALAPPDATA','USERPROFILE','TEMP','TMP']) {
      env[key]=join(scratch,key);
      fs.mkdirSync(env[key]);
    }
    env.CLIP512_TEST_TRACE='1';
    const log=join(scratch,'smoke.log');
    try {
      run(join(scratch,'Clip512','Clip512.exe'),['--self-test','--user-data-dir='+join(scratch,'profile')],
        {cwd:scratch,env,timeout:60000});
      assert.match(fs.readFileSync(log,'utf8'),/^UI and MCP log OK$/m);
    } finally {
      console.log(fs.existsSync(log)?fs.readFileSync(log,'utf8'):'Windows test did not reach main.cjs');
    }
    fs.renameSync(candidate,archive);
    console.log('Verified Clip512 '+version+' Windows x86-64 ZIP: '+archive);
  } finally {
    fs.rmSync(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:300});
  }
}

if (require.main === module) build();
