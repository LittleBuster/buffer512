const fs=require('node:fs'),path=require('node:path');
process.chdir(__dirname);
const src=name=>fs.readFileSync(name,'utf8');
const parts=['#!/usr/bin/env node',"'use strict';","// Буфер 512. Отправка и приём фрагментов исходного кода."];
const modules={clip:'clip',preferences:'profile',diagnostics:'calibrate',proto:'protocol',
  linux:'linux',updater:'updates',nativeIO:'native',project:'project',
  mcpTools:'mcp-tools',indexTools:'index-tools',gitTools:'git-tools',analysisTools:'analysis-tools',
  editTools:'edit-tools',memoryTools:'memory-tools',devTools:'dev-tools',
  mcpActivity:'mcp-activity',indexMonitor:'index-monitor',mcpLink:'mcp-link',projectChange:'project-change',outline:'c-outline',
  bundledLLVM:'bundled-llvm',analysisClangd:'analysis-clangd',analysisPP:'analysis-pp',analysis:'analysis',
  projectIndex:'project-index',gitProject:'git-project',projectMemory:'project-memory',advancedEdits:'advanced-edits',
  llvmSmoke:'llvm-smoke',sessionTransfer:'session-transfer',sessionOperations:'session-operations',
  mcpChange:'mcp-change',mcpEdits:'mcp-edits',
  mcpSession:'mcp-session',mcpMac:'mcp-mac',mcpServer:'mcp-server'};
const bundled=new Map();
// Keep imports out of the module's lexical scope. Destructuring an export
// with the same name as its module must not read its own uninitialized binding.
parts.push('const __b512Modules=Object.create(null);');
for(const [variable,name] of Object.entries(modules)) {
  const body=src(name+'.cjs').replace(/require\(['"](\.\/[-a-z]+\.cjs)['"]\)/g,(_,id)=>{
    if(!bundled.has(id))throw Error('Missing module '+id+' before '+name);
    return bundled.get(id);
  });
  const ref='__b512Modules.'+variable;
  parts.push('const '+variable+'='+ref+'=(()=>{const module={exports:{}};\n'+body+'\nreturn module.exports;})();');
  bundled.set('./'+name+'.cjs',ref);
}
const page=src('ui.html');
new Function(page.split('<script>')[1].split('</script>')[0]);
parts.push('const appVersion='+JSON.stringify(src('../VERSION').trim())+';', 'const html='+JSON.stringify(page)+';',src('entry.cjs'));
const dest=path.resolve('../outputs/clip512.cjs');
fs.mkdirSync(path.dirname(dest),{recursive:true});
fs.writeFileSync(dest,parts.join('\n')+'\n',{mode:0o755});
fs.chmodSync(dest,0o755);
console.log(dest,fs.statSync(dest).size);
