const fs=require('node:fs'),path=require('node:path');
process.chdir(__dirname);
const src=name=>fs.readFileSync(name,'utf8');
const parts=['#!/usr/bin/env node',"'use strict';","// Буфер 512. Отправка и приём фрагментов исходного кода."];
for(const [variable,file] of [['clip','clip.cjs'],['preferences','profile.cjs'],['diagnostics','calibrate.cjs'],['proto','protocol.cjs'],['linux','linux.cjs'],['updater','updates.cjs'],['nativeIO','native.cjs']]) {
  parts.push('const '+variable+'=(()=>{const module={exports:{}};\n'+src(file).replaceAll("require('./profile.cjs')","preferences").replaceAll("require('./calibrate.cjs')","diagnostics")+'\nreturn module.exports;})();');
}
const page=src('ui.html');
new Function(page.split('<script>')[1].split('</script>')[0]);
parts.push('const appVersion='+JSON.stringify(src('../VERSION').trim())+';', 'const html='+JSON.stringify(page)+';',src('entry.cjs'));
const dest=path.resolve('../outputs/clip512.cjs');
fs.mkdirSync(path.dirname(dest),{recursive:true});
fs.writeFileSync(dest,parts.join('\n')+'\n',{mode:0o755});
fs.chmodSync(dest,0o755);
console.log(dest,fs.statSync(dest).size);
