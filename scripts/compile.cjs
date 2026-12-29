'use strict';
const {execFileSync}=require('node:child_process');
const {copyFileSync,rmSync}=require('node:fs');
const {join,resolve}=require('node:path');

function compile(){
  const root=resolve(__dirname,'..');
  const output=join(root,'dist');
  // Drop deleted modules so they cannot end up in the next app.asar.
  rmSync(output,{recursive:true,force:true});
  for(const config of ['tsconfig.json','src/renderer/tsconfig.json']){
    execFileSync(process.execPath,[require.resolve('typescript/bin/tsc'),'-p',config],
      {cwd:root,stdio:'inherit'});
  }
  for(const file of ['ui.html','ui.css','error-log.css']){
    copyFileSync(join(root,'src','renderer',file),join(output,'renderer',file));
  }
}

if(require.main===module)compile();
module.exports={compile};
