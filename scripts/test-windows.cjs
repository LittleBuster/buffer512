'use strict';
// Run only on a fresh Windows CI machine. Never replace a developer's installation.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {execFileSync}=require('node:child_process');
const {extractFile}=require('@electron/asar');
const {setTimeout:wait}=require('node:timers/promises');
async function verify(){
  assert.equal(process.platform,'win32');
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  const app=join(process.env.LOCALAPPDATA,'Programs','buffer512');
  assert.ok(!fs.existsSync(app),'Existing Buffer512 installation');
  const installer=join(__dirname,'../outputs/Buffer512-Windows-x86_64.exe');
  const version=fs.readFileSync(join(__dirname,'../VERSION'),'utf8').trim();
  const temp=fs.mkdtempSync(join(tmpdir(),'clip512-'));
  const opts={cwd:temp,stdio:'inherit',timeout:120000,windowsHide:true};
  const exe=join(app,'Buffer512.exe');
  try{
    for(let i=0;i<2;i++){
      execFileSync(installer,['/S'],opts);
      const asar=join(app,'resources/app.asar');
      assert.equal(JSON.parse(extractFile(asar,'package.json')).version,version);
      const data=fs.readFileSync(exe);
      assert.equal(data.readUInt16LE(data.readUInt32LE(0x3c)+4),0x8664);
    }
    execFileSync(exe,['--self-test'],{...opts,env:{...process.env,CLIP512_TEST_TRACE:'1'}});
    assert.match(fs.readFileSync(join(temp,'smoke.log'),'utf8'),/^UI and MCP log OK$/m);
    execFileSync(join(app,'Uninstall Buffer512.exe'),['/S'],opts);
    for(let i=0;i<100&&fs.existsSync(exe);i++)await wait(250);
    assert.ok(!fs.existsSync(exe),'Uninstall left application files');
  }finally{fs.rmSync(temp,{recursive:true,force:true,maxRetries:4})}
}
verify().catch(e=>{console.error(e);process.exitCode=1});
