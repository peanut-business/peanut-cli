import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {ensureDir} from './state.js';
import {fail} from './wire.js';

const empty=()=>({scopes:[],candidates:[],counters:{},bindings:{},tasks:{}});
export function readL0(dir,identity){
  ensureDir(dir);
  const file=path.join(dir,'l0.json');
  if(!fs.existsSync(file))return {...empty(),runner_id:identity.runner_id,installation_epoch:identity.installation_epoch};
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.isSymbolicLink()||(st.mode&0o077)!==0||process.getuid&&st.uid!==process.getuid()||st.size>8*1024*1024)fail('STATE_FILE_UNSAFE');
  const v=JSON.parse(fs.readFileSync(file,'utf8'));
  if(v.runner_id!==identity.runner_id||v.installation_epoch!==identity.installation_epoch)fail('L0_INSTALLATION_CHANGED');
  if(!Array.isArray(v.scopes)||!Array.isArray(v.candidates)||!v.counters||!v.tasks||!v.bindings)fail('STATE_INVALID');
  return v;
}
export function writeL0(dir,v){
  ensureDir(dir);const p=path.join(dir,'l0.json'),tmp=path.join(dir,'.l0-'+randomBytes(12).toString('hex'));
  if(fs.existsSync(p)){const st=fs.lstatSync(p);if(!st.isFile()||st.isSymbolicLink()||(st.mode&0o077)!==0)fail('STATE_FILE_UNSAFE');}
  let fd;try{fd=fs.openSync(tmp,'wx',0o600);fs.writeFileSync(fd,JSON.stringify(v)+'\n');fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(tmp,p);const d=fs.openSync(dir,'r');try{fs.fsyncSync(d);}finally{fs.closeSync(d);}}
  finally{if(fd!==undefined)fs.closeSync(fd);if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
}
// Optional local notification for the existing runtime collector. Its stable
// inode avoids losing WatchPaths events on atomic l0.json replacement.
// It is only a wake-up hint: the collector must still verify durable ACKs.
export function notifyRuntimeCheck(dir,observationId){
  if(!/^obs_[a-f0-9]{32}$/.test(observationId??''))return;
  const file=path.join(dir,'runtime-refresh.signal');
  let fd;
  try{
    ensureDir(dir);
    fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.nlink!==1||(st.mode&0o077)!==0||process.getuid&&st.uid!==process.getuid())return;
    fs.ftruncateSync(fd,0);fs.writeFileSync(fd,observationId+'\n');fs.fsyncSync(fd);
  }catch{/* Optional locally registered collector; ACK remains authoritative. */}
  finally{if(fd!==undefined)fs.closeSync(fd);}
}
const counterKey=(id,revision)=>id+'@'+revision;
export function allocated(v,id,revision){const n=v.counters[counterKey(id,revision)]??0;if(!Number.isSafeInteger(n)||n<0)fail('STATE_INVALID');return n;}
export function allocate(dir,v,id,revision){
  const n=allocated(v,id,revision)+1;if(!Number.isSafeInteger(n))fail('CAPTURE_SEQUENCE_EXHAUSTED');
  v.counters[counterKey(id,revision)]=n;writeL0(dir,v);return n;
}
export function proof(v,c){return {challenge_id:c.challenge_id,binding_id:c.binding_id,binding_revision:c.binding_revision,allocated_highwater:allocated(v,c.binding_id,c.binding_revision)};}
// Discovery rows outlive a removed scope only while an existing binding still needs them.
export function pruneDetachedCandidates(v){
  const scopes=new Set(v.scopes.map(s=>s.scope_id));
  const bound=new Set(Object.values(v.bindings).map(b=>b.root_id));
  v.candidates=v.candidates.filter(r=>scopes.has(r.scope_id)||bound.has(r.candidate.root_id));
}
export function compact(v,now){
  // Keep bounded task retry evidence for the accepted replay horizon. Counters and
  // candidate bindings are never aged out/reset within the active installation.
  let changed=false;
  for(const [id,t] of Object.entries(v.tasks))if(t.expires_at<now-600&&(!t.mutation||t.done)){delete v.tasks[id];changed=true;}
  return changed;
}
