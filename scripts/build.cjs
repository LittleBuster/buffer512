'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {build,Platform,Arch}=require('electron-builder');
const {extractFile,listPackage}=require('@electron/asar');
const root=path.resolve(__dirname,'..');
const output=path.join(root,'outputs');
const {productName}=require('../package.json');
const nsis='1.2.1';
const icon='assets/desktop.png';
const renderer=['ui.html','ui.css','ui.js','error-log.css','error-help.js','error-log.js'].map(file=>'dist/renderer/'+file);
const modules=['dist/**/*.cjs',...renderer,'assets/clip512.png'];
const linuxAssets=['clangd','clang-format','llvm-licenses','SHA256SUMS'];

// A developer may already have the official runtime in npm Electron's cache.
// Check it against the pinned npm package, including architecture and OS.
async function localRuntime(target,arch){
  if(!process.env.CLIP512_ELECTRON_CACHE)return {};
  const platform={mac:'darwin',linux:'linux',win:'win32'}[target];
  const version=require('electron/package.json').version;
  const file='electron-v'+version+'-'+platform+'-'+(target==='mac'?arch:'x64')+'.zip';
  const zip=path.resolve(process.env.CLIP512_ELECTRON_CACHE,file);
  const hash=require('node:crypto').createHash('sha256');
  for await(const data of require('node:fs').createReadStream(zip))hash.update(data);
  assert.equal(hash.digest('hex'),require('electron/checksums.json')[file],'Unexpected Electron archive');
  return {electronDist:zip};
}

// Use the native compiler on Windows to keep paths with spaces and non-ASCII
// characters out of the NSIS toolset's intermediate cmd.exe command line.
async function windowsCompiler(){
  if(process.platform!=='win32'||process.env.ELECTRON_BUILDER_NSIS_DIR)return;
  const {getMakeNsisPath}=require('app-builder-lib/out/toolsets/windows');
  const compiler=(await getMakeNsisPath(nsis)).path;
  if(!compiler.endsWith('.cmd'))return;
  const source=path.dirname(compiler);
  const tmp=await fs.mkdtemp(path.join(output,'nsis-'));
  try{
    await fs.cp(path.join(source,'windows'),tmp,{recursive:true});
    await fs.copyFile(path.join(source,'elevate.exe'),path.join(tmp,'elevate.exe'));
    await fs.access(path.join(tmp,'Bin','makensis.exe'));
    process.env.ELECTRON_BUILDER_NSIS_DIR=tmp;
    return tmp;
  }catch(e){await fs.rm(tmp,{recursive:true,force:true});throw e}
}

async function main(target,flag,...other){
  process.chdir(root);
  const arch=flag?flag.replace(/^--/,''):process.arch;
  if(other.length||flag&&target!=='mac'||!['mac','linux','win'].includes(target)||
     target==='mac'&&!['x64','arm64'].includes(arch))throw Error('Use mac [--arm64|--x64], linux or win');
  const version=(await fs.readFile('VERSION','utf8')).trim();
  assert.match(version,/^\d+\.\d+\.\d+$/);
  require('./compile.cjs').compile();
  await fs.mkdir(output,{recursive:true});
  if(target==='linux')execFileSync('python3',['scripts/prepare-llvm.py','outputs/llvm'],{stdio:'inherit'});
  const targets={
    mac:Platform.MAC.createTarget('dir',Arch[arch]),
    win:Platform.WINDOWS.createTarget('nsis',Arch.x64),
    linux:Platform.LINUX.createTarget('AppImage',Arch.x64)
  };
  let bundle;
  const compiler=target==='win'?await windowsCompiler():null;
  try{
    await build({projectDir:root,targets:targets[target],publish:'never',config:{
      ...await localRuntime(target,arch),
      appId:'local.clip512.desktop',productName,extraMetadata:{version},
      directories:{output},toolsets:{appimage:'1.0.3',nsis},asar:true,npmRebuild:false,files:modules,
      async afterPack({appOutDir,packager}){
        const resources=packager.getResourcesDir(appOutDir);
        await fs.rm(path.join(resources,'default_app.asar'),{force:true});
        const asar=path.join(resources,'app.asar');
        const files=listPackage(asar).map(file=>file.replaceAll('\\','/').replace(/^\//,''));
        const manifest=JSON.parse(extractFile(asar,'package.json'));
        assert.equal(manifest.version,version);
        assert.equal(manifest.productName,'Buffer512');
        for(const entry of [manifest.main,'dist/desktop/preload.cjs','dist/desktop/services.cjs','dist/desktop/worker.cjs',
            ...renderer,'dist/shared/read-exchange-log.cjs',
            'dist/mcp/mcp-session.cjs','dist/project/project-index.cjs','assets/clip512.png'])
          assert.ok(files.includes(entry),'Missing packaged file '+entry);
        assert.ok(!files.some(file=>file.startsWith('src/')||file.startsWith('tests/')));
        if(target==='linux')for(const file of linuxAssets)await fs.access(path.join(resources,'llvm',file));
        if(target==='mac')bundle=path.resolve(resources,'../..');
      },
      mac:{icon,executableName:productName,identity:'-',hardenedRuntime:false,notarize:false,
        category:'public.app-category.developer-tools',
        extendInfo:{NSPasteboardUsageDescription:'Для передачи кода приложение читает и записывает части текста через буфер обмена.'}},
      win:{icon,executableName:productName,signExecutable:false,artifactName:'Buffer512-Windows-x86_64.exe'},
      nsis:{oneClick:true,perMachine:false,allowElevation:false,runAfterFinish:false,createDesktopShortcut:false,
        createStartMenuShortcut:true,shortcutName:productName,deleteAppDataOnUninstall:false},
      linux:{icon,executableName:'buffer512',syncDesktopName:true,category:'Development',artifactName:'Buffer512-linux-x86_64.AppImage',
        extraResources:[{from:'outputs/llvm',to:'llvm',filter:linuxAssets}]}
    }});
    if(target==='mac'){
      const binary=path.join(bundle,'Contents/MacOS/Buffer512');
      const cpu=arch==='x64'?'x86_64':arch;
      assert.equal(execFileSync('lipo',['-archs',binary],{encoding:'utf8'}).trim(),cpu);
      execFileSync('bash',['scripts/dmg.sh',bundle,cpu],{stdio:'inherit'});
    }
  }finally{
    if(compiler)await fs.rm(compiler,{recursive:true,force:true,maxRetries:3});
  }
}
main(...process.argv.slice(2)).catch(error=>{console.error(error);process.exitCode=1});
