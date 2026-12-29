import * as fs from 'node:fs';
import {join,basename} from 'node:path';
import {homedir} from 'node:os';
import {createDecipheriv} from 'node:crypto';
import {execFile} from 'node:child_process';

// Only the previous application's own, fixed Keychain records are eligible.
// Never pass a password or a project key as an argument or through a shell.
const domain='local.clip512.desktop';
const login=[ '-a','LittleBuster/buffer512','-s',domain+'.github' ];
const project=[ '-a','project.b512','-s',domain+'.project-vault' ];
const preference=[domain,'rememberReleaseLogin'];
const header=Buffer.from('B512P1');
const viewers=new Set(['remote viewer','remote-viewer','remoteviewer','virt viewer','virt-viewer',
  'virtviewer','macos spice client','viewer512']);

export interface MacOptions {
  home?:string;
  runMac?:(file:string,args:string[])=>Promise<Buffer|null>;
}

function command(file:string,args:string[]):Promise<Buffer|null> {
  return new Promise((resolve,reject)=>{
    const child=execFile(file,args,{encoding:'buffer',timeout:45000,
      maxBuffer:file==='/bin/ps'?1024*1024:4096},(error,output)=>{
      if(!error)return resolve(output);
      // defaults(1) reports an absent preference as 1, security(1) reports
      // errSecItemNotFound as 44. Never surface helper output in an error.
      if((file==='/usr/bin/defaults'&&args[0]==='read'&&error.code===1)||
         (file==='/usr/bin/security'&&error.code===44))return resolve(null);
      reject(Error('Системное хранилище недоступно.'));
    });
    child.stdin?.end();
  });
}

function macServices({home=homedir(),runMac=command}:MacOptions={}) {
  const support=join(home,'Library','Application Support');
  // Keep the original MCP log, index lease and snapshot in their old location.
  const folder=join(support,'Clip512');
  function checkPath() {
    for(const dir of [home,join(home,'Library'),support]){
      const st=fs.lstatSync(dir,{throwIfNoEntry:false});
      if(!st)break;
      if(!st.isDirectory()||st.isSymbolicLink()||
         (process.getuid&&((st.mode&0o022)||st.uid!==process.getuid())))
        throw Error('Небезопасный каталог приложения.');
    }
  }
  const security=(op:'read'|'delete',record:string[])=>runMac('/usr/bin/security',op==='read'?
    ['find-generic-password',...record,'-w']:['delete-generic-password',...record]);
  async function remembered(){
    const value=await runMac('/usr/bin/defaults',['read',...preference]);
    return /^(1|true|yes)$/i.test(value?.toString().trim()||'');
  }
  async function loadLogin(){
    if(!await remembered())return null;
    const bytes=await security('read',login);
    if(!bytes)return null;
    try{return bytes.toString().replace(/\n$/,'')}
    finally{bytes.fill(0)}
  }
  async function forgetLogin(){
    if(!await remembered())return;
    // Disable automatic sign-in even if the user declines a Keychain prompt.
    await runMac('/usr/bin/defaults',['delete',...preference]);
    await security('delete',login);
  }
  function legacy(bytes:Buffer){return bytes.subarray(0,header.length).equals(header)}
  async function openProject(bytes:Buffer):Promise<unknown>{
    // CryptoKit's combined box is a 12-byte nonce, ciphertext and 16-byte tag.
    if(bytes.length<=header.length+28||bytes.length>header.length+28+200000)throw Error();
    const output=await security('read',project);
    if(!output)throw Error();
    let key:Buffer|undefined;
    try{
      // security(1) can print binary values either raw or in hexadecimal.
      const data=output.length!==32&&output.at(-1)===10?output.subarray(0,-1):output;
      if(data.length===32)key=data;
      else if(data.length===64&&/^[\da-f]+$/i.test(data.toString('latin1')))
        key=Buffer.from(data.toString('ascii'),'hex');
      else throw Error();
      const start=header.length+12;
      const decipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(header.length,start));
      decipher.setAAD(header);
      decipher.setAuthTag(bytes.subarray(-16));
      const plain=Buffer.concat([decipher.update(bytes.subarray(start,-16)),decipher.final()]);
      return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(plain));
    }finally{
      key?.fill(0);
      output.fill(0);
    }
  }
  async function viewer():Promise<'detected'|'not_seen'|'unknown'>{
    try{
      // The command column is the executable path only, never process arguments.
      const list=await runMac('/bin/ps',['-x','-o','comm=']);
      if(!list)return 'unknown';
      const names=list.toString().split('\n').map(s=>basename(s.trim()).toLowerCase()).filter(Boolean);
      return names.some(s=>viewers.has(s))?'detected':names.length?'not_seen':'unknown';
    }catch{return 'unknown'}
  }
  return {folder,checkPath,loadLogin,forgetLogin,legacy,openProject,viewer,
    forgetProjectKey:()=>security('delete',project)};
}

export {macServices};
