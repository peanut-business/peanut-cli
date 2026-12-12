import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomBytes} from 'node:crypto';
import {fail,identity,origin} from './wire.js';
export function profileDir(profile='default'){
  if(!/^[a-zA-Z0-9_-]{1,40}$/.test(profile))fail('PROFILE_INVALID');
  // Fixed per-user location, never inside a project chosen by the server.
  return path.join(os.homedir(),'.peanut','runner',profile);
}
function owned(st,mode){return process.getuid&&st.uid!==process.getuid()||(st.mode&0o077)!==0||mode==='dir'&&!st.isDirectory()||mode==='file'&&!st.isFile();}
export function ensureDir(dir){
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  for(const p of [path.dirname(dir),dir]){const st=fs.lstatSync(p);if(st.isSymbolicLink()||owned(st,'dir'))fail('STATE_DIRECTORY_UNSAFE');}
  if(fs.realpathSync(dir)!==dir)fail('STATE_DIRECTORY_UNSAFE');
}
export function load(dir){
  const file=path.join(dir,'identity.json');if(!fs.existsSync(file))return null;
  ensureDir(dir);const st=fs.lstatSync(file);if(st.isSymbolicLink()||owned(st,'file')||st.size>32768)fail('STATE_FILE_UNSAFE');
  const v=JSON.parse(fs.readFileSync(file,'utf8'));
  if(!['pending','active','revoked'].includes(v.state)||typeof v.tenant_id!=='string'||origin(v.origin)!==v.origin)fail('STATE_INVALID');return v;
}
export function save(dir,v){
  ensureDir(dir);const file=path.join(dir,'identity.json');
  if(fs.existsSync(file)){const st=fs.lstatSync(file);if(st.isSymbolicLink()||owned(st,'file'))fail('STATE_FILE_UNSAFE');}
  const tmp=path.join(dir,'.state-'+randomBytes(12).toString('hex'));
  let fd;try{fd=fs.openSync(tmp,'wx',0o600);fs.writeFileSync(fd,JSON.stringify(v)+'\n');fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(tmp,file);}
  finally{if(fd!==undefined)fs.closeSync(fd);if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
}
export function publicState(v){return v?{state:v.state,origin:v.origin,tenant_id:v.tenant_id,runner_id:v.runner_id??null,installation_epoch:v.installation_epoch??0,device_name:v.device_name}:{state:'unpaired'};}
export function pending(old,originValue,tenant,grant,name){
  const center=origin(originValue);
  if(!/^[1-9][0-9]{0,18}$/.test(tenant)||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(grant)||!name||[...name].length>80)fail('PAIRING_INPUT_INVALID');
  if(old?.state==='active')fail('ALREADY_PAIRED');
  if(old?.state==='pending'){
    if(old.origin!==center||old.tenant_id!==tenant||old.grant_id!==grant||old.device_name!==name)fail('PENDING_ENROLLMENT_EXISTS');
    return old;
  }
  return {...identity(),state:'pending',origin:center,tenant_id:tenant,grant_id:grant,device_name:name,request_id:randomBytes(16).toString('hex'),runner_id:null,installation_epoch:0};
}
