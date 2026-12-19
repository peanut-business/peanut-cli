import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {ensureDir} from './state.js';
import {fail} from './wire.js';

const empty=()=>({scopes:[]});
export function readL0(dir,identity){
  ensureDir(dir);
  const file=path.join(dir,'l0.json');
  if(!fs.existsSync(file))return {...empty(),runner_id:identity.runner_id};
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.isSymbolicLink()||(st.mode&0o077)!==0||process.getuid&&st.uid!==process.getuid()||st.size>8*1024*1024)fail('STATE_FILE_UNSAFE');
  const v=JSON.parse(fs.readFileSync(file,'utf8'));
  if(v.runner_id!==identity.runner_id)fail('L0_INSTALLATION_CHANGED');
  if(!Array.isArray(v.scopes))fail('STATE_INVALID');
  return {runner_id:v.runner_id, scopes:v.scopes.map(({scope_id,root,label}) => ({scope_id,root,label}))};
}
export function writeL0(dir,v){
  ensureDir(dir);const p=path.join(dir,'l0.json'),tmp=path.join(dir,'.l0-'+randomBytes(12).toString('hex'));
  if(fs.existsSync(p)){const st=fs.lstatSync(p);if(!st.isFile()||st.isSymbolicLink()||(st.mode&0o077)!==0)fail('STATE_FILE_UNSAFE');}
  let fd;try{fd=fs.openSync(tmp,'wx',0o600);fs.writeFileSync(fd,JSON.stringify(v)+'\n');fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(tmp,p);const d=fs.openSync(dir,'r');try{fs.fsyncSync(d);}finally{fs.closeSync(d);}}
  finally{if(fd!==undefined)fs.closeSync(fd);if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
}
