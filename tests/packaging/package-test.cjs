const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process'),assert=require('node:assert/strict');
const work=path.resolve(__dirname,'..');
const arch=process.env.MAC_ARCH||execFileSync('uname',['-m'],{encoding:'utf8'}).trim();
assert.ok(['arm64','x86_64'].includes(arch),'MAC_ARCH must be arm64 or x86_64');
const temp=fs.mkdtempSync(path.join(work,'mock-board-'));
process.on('exit',()=>fs.rmSync(temp,{force:true,recursive:true}));
// Test the exact artifact downloaded by users, including executable bits and signature.
const app='Buffer512.app',bundle=path.join(temp,app),root=path.join(bundle,'Contents');
const image=path.join(work,'../outputs/Buffer512-macOS-'+arch+'.dmg');
execFileSync('hdiutil',['verify','-quiet',image]);
function verifySignature(target){
  execFileSync('codesign',['--verify','--strict','--deep','--verbose=1',target],{stdio:'inherit'});
}
function copyApp(volume){
  for(const name of ['.DS_Store','.background.tiff']){
    assert.ok(fs.statSync(path.join(volume,name)).size>0,name+' missing from DMG');
  }
  execFileSync('ditto',[path.join(volume,app),bundle]);
}
if(process.env.DMG_7ZZ&&!process.env.CI){
  // 7-Zip can discard FinderInfo. Only a native mount tests DMG metadata.
  console.warn('Extraction smoke test only: the signature on the mounted DMG is unverified.');
  const extract=(...args)=>execFileSync(process.env.DMG_7ZZ,args,{encoding:'utf8'});
  const entries=extract('l','-slt',image).split(/\r?\n\r?\n/);
  assert.ok(entries.some(item=>item.includes('Path = Buffer512/Applications\n')&&item.includes('Mode = l')));
  assert.equal(extract('x','-so',image,'*/Applications'),'/Applications');
  extract('x','-y','-o'+temp,image,'-x!*/Applications');
  copyApp(path.join(temp,'Buffer512'));
}else{
  const mount=path.join(temp,'volume');
  fs.mkdirSync(mount);
  execFileSync('hdiutil',['attach','-nobrowse','-readonly','-mountpoint',mount,image]);
  try{
    assert.equal(fs.readlinkSync(path.join(mount,'Applications')),'/Applications');
    verifySignature(path.join(mount,app));
    copyApp(mount);
  }finally{
    execFileSync('hdiutil',['detach',mount]);
  }
}
verifySignature(bundle);
const binary=path.join(root,'MacOS','Buffer512');
const framework=path.join(root,'Frameworks','Electron Framework.framework','Electron Framework');
for(const file of [binary,framework]){
  const cpu=execFileSync('lipo',['-archs',file],{encoding:'utf8'}).trim();
  assert.equal(cpu,arch,'Wrong Electron architecture');
}
const version=fs.readFileSync(path.join(work,'../VERSION'),'utf8').trim();
const info=key=>execFileSync('plutil',['-extract',key,'raw','-o','-',path.join(root,'Info.plist')],{encoding:'utf8'}).trim();
assert.equal(info('CFBundleExecutable'),'Buffer512');
assert.equal(info('CFBundleDisplayName'),'Buffer512');
assert.equal(info('CFBundleName'),'Buffer512');
const helpers=fs.readdirSync(path.join(root,'Frameworks')).filter(name=>name.endsWith('.app'));
assert.ok(helpers.includes('Buffer512 Helper.app')&&helpers.every(name=>name.startsWith('Buffer512 Helper')));
assert.equal(info('CFBundleShortVersionString'),version);
assert.equal(info('CFBundleIdentifier'),'local.clip512.desktop');
const env={HOME:temp,PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'};
const options={env,encoding:'utf8',timeout:85000,cwd:temp};
const runtime=execFileSync(binary,['-e',`
  const {join}=require('node:path');
  const app=join(process.resourcesPath,'app.asar');
  const {createWorker}=require(join(app,'dist/desktop/worker-client.cjs'));
  const worker=createWorker({}, {home:process.env.HOME,config:process.env.HOME,version:require(join(app,'package.json')).version},
    error=>{throw error});
  (async()=>{
    try{
      require('node:assert/strict').equal((await worker.handle({seq:1,action:'mcpState'})).mcp.phase,'idle');
      console.log([process.versions.electron,process.arch,require(join(app,'dist/mcp/dev-tools.cjs')).allTools.length].join(':'));
    }finally{await worker.close()}
  })().catch(e=>{console.error(e);process.exitCode=1});
`],{...options,env:{...env,ELECTRON_RUN_AS_NODE:'1'}}).trim();
assert.equal(runtime,[require('../../package.json').devDependencies.electron,arch==='arm64'?'arm64':'x64',110].join(':'));
console.log('Verified signed Electron bundle, worker and 110 MCP tools:',runtime);
execFileSync(process.execPath,[path.join(work,'../scripts/test-mcp-stdio.cjs'),binary],
  {stdio:'inherit',timeout:115000});
if(!process.env.DMG_7ZZ||process.env.CI){
  assert.match(execFileSync(binary,['--self-test'],options),/UI and MCP log OK/);
  const init={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'packaging',version:'1'}}};
  const input=[init,{jsonrpc:'2.0',method:'notifications/initialized'},{jsonrpc:'2.0',id:2,method:'tools/list'}].map(m=>JSON.stringify(m)+'\n').join('');
  for(const flags of [[],['--snapshot-only'],['--snapshot-only','--session-edits']]){
    const rpc=execFileSync(binary,['--mcp',...flags],{...options,input});
    const [handshake,discovery]=rpc.trim().split('\n').map(s=>JSON.parse(s));
    assert.equal(handshake.result.serverInfo.version,version);
    assert.deepEqual(discovery.result.tools.map(t=>t.name),require('../../dist/mcp/dev-tools.cjs').allTools.map(t=>t.name));
  }
  console.log('Packaged Electron GUI and stdio server OK');
}
