#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {Writable} from 'node:stream';
import {send,fail} from '../lib/runner/wire.js';
import {pairingInput} from '../lib/runner/pairing-input.js';
import {profileDir,ensureDir,load,save,pending,publicState} from '../lib/runner/state.js';
import {localScope,developmentWorkspace} from '../lib/runner/l0.js';
import {nativeGitReview,nativeGitDiff} from '../lib/runner/l0-git.js';
import {pruneDetachedCandidates,readL0,writeL0} from '../lib/runner/l0-state.js';
import {cycle,heartbeatPayload} from '../lib/runner/l0-loop.js';
import {r4Command,r5LocalReadiness,reconcileUnstarted,reconcileGitDelivery,reconcilePreparedAdoption,psmLocalServices} from '../lib/runner/r4.js';

const args=process.argv.slice(2),command=args.shift()??'help',opts={};
for(let i=0;i<args.length;i++){const flag=args[i];if(!['--ca-cert','--profile','--origin','--tenant','--grant','--name','--foreground','--dev-local','--dev-local-write','--dev-local-write-binding','--instances-stdin','--release-maintenance','--root','--label','--scope-id','--binding','--archive-sha256','--metadata-sha256','--php','--ref','--confirm-plan-sha256','--preserve-paths','--replace-paths','--task','--execution-id','--check','--path','--review-sha256','--git-delivery','--git-origin','--confirm-head','--restart','--backup-dir','--database-resource'].includes(flag)||Object.hasOwn(opts,flag))fail('ARGUMENT_INVALID');opts[flag]=['--foreground','--dev-local','--dev-local-write','--release-maintenance','--instances-stdin','--check','--git-delivery','--restart'].includes(flag)?true:args[++i];if(opts[flag]===undefined)fail('ARGUMENT_INVALID');}
const profile=opts['--profile']??'default',dir=profileDir(profile),socket=path.join(dir,'runner.sock');
const pkg=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'));
const version=pkg.version;
const out=v=>process.stdout.write(JSON.stringify(v)+'\n');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function control(action){
  return new Promise(resolve=>{
    const c=net.createConnection(socket);let buffer='',done=false;
    const end=v=>{if(done)return;done=true;c.destroy();resolve(v);};
    c.setTimeout(1200);c.on('connect',()=>c.end(action+'\n'));c.on('data',b=>{buffer+=b;if(buffer.length>4096)end(null);});
    c.on('end',()=>{try{end(JSON.parse(buffer));}catch{end(null);}});c.on('timeout',()=>end(null));c.on('error',()=>end(null));
  });
}
async function stopRunner(){
  const result=await control('stop');
  if(!result){
    if(fs.existsSync(socket))fail('RUNNER_STOP_UNVERIFIED');
    return {stopped:true,already_stopped:true};
  }
  // An acknowledgement is not an exited process: wait for its owned socket
  // to close, including any heartbeat already in progress.
  for(let i=0;i<76;i++){
    if(!fs.existsSync(socket))return {stopped:true,already_stopped:false};
    await sleep(250);
  }
  fail('RUNNER_STOP_UNVERIFIED');
}
async function hiddenCode(prompt){
  if(!process.stdin.isTTY){
    // Bounded stdin supports locally orchestrated enrollment without argv or logs.
    let b='';for await(const chunk of process.stdin){b+=chunk;if(b.length>256)fail('PAIRING_INPUT_INVALID');}return b.trim();
  }
  process.stderr.write(prompt);
  const silent=new Writable({write(_c,_e,cb){cb();}});
  const rl=createInterface({input:process.stdin,output:silent,terminal:true});
  try{return await new Promise((resolve,reject)=>{rl.once('SIGINT',()=>reject(new Error('CANCELLED')));rl.question('',resolve);});}
  finally{rl.close();process.stderr.write('\n');}
}
async function heartbeat(v){
  const running=await control('status');
  return send(v,'heartbeat',heartbeatPayload(readL0(dir,v),version,[],running?.dev_local===true,running?.dev_local_write===true,running?.write_binding));
}
async function main(){
  if(command==='help'||command==='--help'){console.log('peanut-runner login --origin HTTPS_ORIGIN --tenant ID --name NAME [--grant ID] [--profile NAME]\\npeanut-runner doctor [--ca-cert LOCAL_ROOT_PEM] [--profile NAME]\\npeanut-runner status|start|stop|revoke [--profile NAME]\\npeanut-runner scope-add --root PATH --label LABEL [--dev-local [--git-delivery [--git-origin OWNER/REPO]] [--backup-dir PATH --database-resource ID]] | scope-list | scope-remove --scope-id ID [--profile NAME]\\nWithout --grant, paste GRANT_ID:PAIRING_CODE at the single hidden input. R4: analyze [--instances-stdin]|preflight|preflight-check|refresh-preflight --binding ID; trust-preflight requires --php ABSOLUTE_PHP and either exact official --ref vVERSION or local --archive-sha256 SHA --metadata-sha256 SHA; untrust-preflight --binding ID. resolve-preflight --binding ID --confirm-plan-sha256 SHA --preserve-paths LIST --replace-paths LIST resolves only, no apply. Git: git-review --binding ID (local-only reviewed file metadata and snapshot digest). Local PSM: psm-services --binding ID [--restart | --backup-dir PATH --database-resource ID]. R5: write-readiness --binding ID. No apply command.');return;}
  if(!['login','status','start','stop','doctor','revoke','scope-add','scope-list','scope-remove','analyze','trust-preflight','untrust-preflight','preflight','preflight-check','resolve-preflight','refresh-preflight','write-readiness','reconcile-unstarted','git-review','git-reconcile','adoption-reconcile','psm-services'].includes(command))fail('COMMAND_UNSUPPORTED');
  if(process.platform!=='win32'&&Buffer.byteLength(socket)>103)fail('RUNNER_SOCKET_PATH_TOO_LONG');
  const accepted={'refresh-preflight':['--profile','--binding'],'resolve-preflight':['--profile','--binding','--confirm-plan-sha256','--preserve-paths','--replace-paths'],'write-readiness':['--profile','--binding'],analyze:['--profile','--binding','--instances-stdin'],'trust-preflight':['--profile','--binding','--archive-sha256','--metadata-sha256','--php','--ref'],'untrust-preflight':['--profile','--binding'],preflight:['--profile','--binding'],'preflight-check':['--profile','--binding'],login:['--profile','--origin','--tenant','--grant','--name'],start:['--profile','--foreground','--dev-local','--dev-local-write','--dev-local-write-binding'],'scope-add':['--profile','--root','--label','--dev-local','--git-delivery','--git-origin','--backup-dir','--database-resource','--release-maintenance'],'scope-remove':['--profile','--scope-id']};
  accepted['reconcile-unstarted']=['--profile','--binding','--task','--execution-id','--confirm-plan-sha256','--check'];
  accepted['git-review']=['--profile','--binding','--path','--review-sha256'];
  accepted['git-reconcile']=['--profile','--binding','--task','--check','--confirm-head'];
  accepted['adoption-reconcile']=['--profile','--binding','--task','--check','--confirm-plan-sha256'];
  accepted['psm-services']=['--profile','--binding','--restart','--backup-dir','--database-resource'];
  accepted.doctor = ['--profile','--ca-cert'];
  if(Object.keys(opts).some(k=>!(accepted[command]??['--profile']).includes(k)))fail('ARGUMENT_INVALID');
  if(command==='psm-services'){
    const state=load(dir);if(state?.state!=='active')fail('DEVICE_NOT_PAIRED');
    if((opts['--restart']===true||opts['--backup-dir']!==undefined)&&fs.existsSync(socket)){
      const current=await control('status');
      if(!current||current.dev_local_write===true||current.write_binding)fail('RUNNER_ALREADY_RUNNING');
    }
    const result=await psmLocalServices(opts,dir,state);out(result);
    if(!['observed','restarted','backup_verified'].includes(result.status))process.exitCode=1;
    return;
  }
  if(command==='git-review'){
    // Local terminal only, not a remote task or automatic report. The
    // existing explicit development scope and binding are mandatory.
    const state=load(dir);if(state?.state!=='active')fail('DEVICE_NOT_PAIRED');
    const local=readL0(dir,state),binding=local.bindings[opts['--binding']];
    const record=local.candidates.find(x=>x.candidate.root_id===binding?.root_id);
    if(!binding||!record)fail('DEV_LOCAL_BINDING_MISMATCH');
    const {root}=developmentWorkspace(record,local.scopes);
    if(opts['--path']!==undefined||opts['--review-sha256']!==undefined){
      if(!opts['--path']||!opts['--review-sha256'])fail('ARGUMENT_INVALID');
      out({scope:'local-review-only',binding_id:opts['--binding'],binding_revision:binding.revision,...nativeGitDiff(root,{path:opts['--path'],review_sha256:opts['--review-sha256']})});return;
    }
    out({scope:'local-review-only',binding_id:opts['--binding'],binding_revision:binding.revision,...nativeGitReview(root)});return;
  }
  if(command==='adoption-reconcile'){
    if(fs.existsSync(socket))fail('RUNNER_ALREADY_RUNNING');
    if((opts['--check']===true)===Boolean(opts['--confirm-plan-sha256']))fail('ARGUMENT_INVALID');
    const v=load(dir);if(v?.state!=='active')fail('DEVICE_NOT_PAIRED');
    out(await reconcilePreparedAdoption(opts,dir,v));return;
  }
  if(command==='git-reconcile'){
    if(fs.existsSync(socket))fail('RUNNER_ALREADY_RUNNING');
    if((opts['--check']===true)===Boolean(opts['--confirm-head']))fail('ARGUMENT_INVALID');
    const v=load(dir);if(v?.state!=='active')fail('DEVICE_NOT_PAIRED');
    out(await reconcileGitDelivery(opts,dir,v));return;
  }
  if(command==='reconcile-unstarted'){
    if(fs.existsSync(socket))fail('RUNNER_ALREADY_RUNNING');
    const v=load(dir);if(v?.state!=='active')fail('DEVICE_NOT_PAIRED');
    out(await reconcileUnstarted(opts,dir,v));return;
  }
  if(opts['--dev-local-write']===true&&opts['--dev-local']!==true)fail('ARGUMENT_INVALID');
  const writeBinding=opts['--dev-local-write-binding'];
  const bindingIds = writeBinding?.split(',');
  if (bindingIds && (bindingIds.length > 32 || new Set(bindingIds).size !== bindingIds.length ||
    bindingIds.some(id => !/^binding_[a-f0-9]{32}$/.test(id)) ||
    opts['--dev-local']!==true||opts['--dev-local-write']===true))fail('ARGUMENT_INVALID');

  if(['analyze','trust-preflight','untrust-preflight','preflight','preflight-check','resolve-preflight','refresh-preflight'].includes(command)){
    const v=load(dir);if(v?.state!=='active')fail('DEVICE_NOT_PAIRED');
    if(!['analyze','preflight-check'].includes(command)&&fs.existsSync(socket)){
      const current=await control('status');
      if(!current||current.dev_local===true)fail('RUNNER_ALREADY_RUNNING');
    }
    out(await r4Command(command,opts,dir,v));return;
  }
  if(command==='write-readiness'){const v=load(dir);if(v?.state!=='active')fail('DEVICE_NOT_PAIRED');out(await r5LocalReadiness(opts,dir,v));return;}
  if(command.startsWith('scope-')){
    const v=load(dir);if(v?.state!=='active')fail('DEVICE_NOT_PAIRED');
    if(command!=='scope-list'&&fs.existsSync(socket))fail('RUNNER_ALREADY_RUNNING');
    const l0=readL0(dir,v);
    if(command==='scope-add'){
      if(!opts['--root']||!opts['--label'])fail('ARGUMENT_INVALID');
      const scope=localScope(opts['--root'],opts['--label']);
      if(opts['--dev-local']===true)scope.dev_local=true;
      if(opts['--git-delivery']===true){
        if(scope.dev_local!==true||opts['--git-origin']!==undefined&&!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(opts['--git-origin']))fail('ARGUMENT_INVALID');
        scope.git_delivery=true;if(opts['--git-origin'])scope.git_origin=opts['--git-origin'];
      }else if(opts['--git-origin']!==undefined)fail('ARGUMENT_INVALID');
      if(opts['--backup-dir']!==undefined||opts['--database-resource']!==undefined||opts['--release-maintenance']){
        const backup=opts['--backup-dir'],resource=opts['--database-resource'];
        if(scope.dev_local!==true||!backup||!path.isAbsolute(backup)||fs.realpathSync(backup)!==backup||
          !/^[-a-zA-Z0-9_.]{1,128}$/.test(resource??'')||backup===scope.root||backup.startsWith(scope.root+path.sep))fail('ARGUMENT_INVALID');
        const st=fs.lstatSync(backup);
        if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700)fail('ARGUMENT_INVALID');
        scope.prepared_adoption={backup_dir:backup,database_resource:resource};
        if (opts['--release-maintenance']) scope.prepared_adoption.release_maintenance=true;
      }
      const existing=l0.scopes.findIndex(x=>x.scope_id===scope.scope_id);
      if(existing<0){if(l0.scopes.length>=32)fail('SCOPE_LIMIT');l0.scopes.push(scope);}else l0.scopes[existing]=scope;
      writeL0(dir,l0);
    }else if(command==='scope-remove'){
      if(!opts['--scope-id'])fail('ARGUMENT_INVALID');
      l0.scopes=l0.scopes.filter(x=>x.scope_id!==opts['--scope-id']);
      pruneDetachedCandidates(l0);
      writeL0(dir,l0);
    }
    out({scopes:l0.scopes.map(({scope_id,label,dev_local,git_delivery,prepared_adoption})=>({scope_id,label,dev_local:dev_local===true,git_delivery:git_delivery===true,prepared_adoption:!!prepared_adoption}))});return;
  }
  if(command==='login'){
    if(opts['--foreground'])fail('ARGUMENT_INVALID');
    if(await control('status'))fail('RUNNER_ALREADY_RUNNING');
    const old=load(dir);
    if(old?.state==='active')fail('ALREADY_PAIRED');
    let input=await hiddenCode(opts['--grant']===undefined?'Paste complete pairing ticket (Grant ID:Pairing code, input hidden): ':'Pairing code (input hidden): ');
    const ticket=pairingInput(input,opts['--grant']);input='';
    const v=pending(old,opts['--origin'],opts['--tenant'],ticket.grant_id,opts['--name']);
    save(dir,v);let result;
    try{result=await send(v,'enroll',{grant_id:v.grant_id,pairing_code:ticket.pairing_code,public_key:v.public_key,device_name:v.device_name},v.request_id);}
    finally{ticket.pairing_code='';}
    const {grant_id,request_id,...rest}=v;
    const active={...rest,state:'active',runner_id:result.runner_id,installation_epoch:result.installation_epoch,center_public_key:result.center_public_key};
    save(dir,active);out(publicState(active));return;
  }
  if(command==='status'){const current=await control('status');out({...publicState(load(dir)),running:!!current,heartbeat:current?.heartbeat,dev_local:current?.dev_local===true,dev_local_write:current?.dev_local_write===true,write_binding:current?.write_binding});return;}
  if(command==='stop'){out(await stopRunner());return;}
  if(command==='revoke'){
    await stopRunner();const v=load(dir);
    if(v){const {private_key,grant_id,request_id,...publicOnly}=v;save(dir,{...publicOnly,state:'revoked'});}
    out({local_revoked:true,center_revocation_required:!!v?.runner_id});return;
  }
  const v=load(dir);if(v?.state!=='active')fail('DEVICE_NOT_PAIRED');
  if(command==='doctor'){
    const ca = opts['--ca-cert'];
    if (ca !== undefined) {
      if (fs.existsSync(socket)) fail('RUNNER_ALREADY_RUNNING');
      const stat = fs.lstatSync(ca);
      if (!stat.isFile() || stat.size > 8192 || (stat.mode & 0o022)) fail('CENTER_CA_INVALID');
      v.center_ca = {origin:v.origin, pem:fs.readFileSync(ca,'utf8')};
    }
    const result=await heartbeat(v);
    if (ca !== undefined && result.state === 'active') {
      const current = load(dir);
      if (fs.existsSync(socket) || current?.state !== 'active' ||
          current.public_key !== v.public_key || current.origin !== v.origin ||
          current.installation_epoch !== v.installation_epoch || current.runner_id !== v.runner_id) {
        fail('RUNNER_RESTART_REQUIRED');
      }
      save(dir, {...current, center_ca:v.center_ca});
    }
    out({state:result.state,server_time:result.server_time,protocol:'peanut-development/runner/v1',node:process.version});return;}
  if(process.platform==='win32')fail('R1_OS_UNSUPPORTED');
  if(!opts['--foreground']){
    const current=await control('status');
    if(current){if((opts['--dev-local']===true)!==(current.dev_local===true)||(opts['--dev-local-write']===true)!==(current.dev_local_write===true)||writeBinding!==current.write_binding)fail('RUNNER_RESTART_REQUIRED');out({running:true,already_running:true,dev_local:current.dev_local===true,dev_local_write:current.dev_local_write===true,write_binding:current.write_binding});return;}
    const child=spawn(process.execPath,[...process.execArgv.filter(flag=>flag==='--use-system-ca'),fileURLToPath(import.meta.url),'start','--profile',profile,'--foreground',...(opts['--dev-local']===true?['--dev-local']:[]),...(opts['--dev-local-write']===true?['--dev-local-write']:[]),...(writeBinding?['--dev-local-write-binding',writeBinding]:[])],{detached:true,stdio:'ignore'});child.unref();
    for(let i=0;i<20;i++){await sleep(150);const started=await control('status');if(started){out({running:true,dev_local:started.dev_local===true,dev_local_write:started.dev_local_write===true,write_binding:started.write_binding});return;}}
    fail('RUNNER_START_UNVERIFIED');
  }
  const bindings = bindingIds && readL0(dir,v).bindings;
  const grant = bindingIds?.map(id => {
    const binding = bindings[id];
    if (!binding) fail('R4_BINDING_UNKNOWN');
    return {id, root_id:binding.root_id, revision:binding.revision};
  });
  ensureDir(dir);
  // Refuse stale endpoints: do not unlink arbitrary socket paths or kill a PID.
  // A clean shutdown unlinks its own Unix socket. A crash requires explicit local cleanup.
  if(fs.existsSync(socket))fail('RUNNER_SOCKET_EXISTS');
  let stopping=false, last='connecting';
  const server=net.createServer({allowHalfOpen:true},c=>{
    let input='';c.setTimeout(1500);
    c.on('data',b=>{input+=b;if(input.length>32)c.destroy();});
    c.on('end',()=>{if(input==='status\n'||input==='stop\n'){if(input==='stop\n')stopping=true;c.end(JSON.stringify({running:!stopping,heartbeat:last,dev_local:opts['--dev-local']===true,dev_local_write:opts['--dev-local-write']===true,write_binding:writeBinding}));}else c.destroy();});
    c.on('timeout',()=>c.destroy());c.on('error',()=>{});
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve);});
  fs.chmodSync(socket,0o600);
  const stop=()=>{stopping=true;};process.once('SIGTERM',stop);process.once('SIGINT',stop);
  let delay=1000,lastHeartbeat=0;
  try{
    while(!stopping){
      try{const current=load(dir);if(current?.state!=='active'||current.runner_id!==v.runner_id)break;
        const heartbeatDue=Date.now()-lastHeartbeat>=30000;
        await cycle(current,dir,version,{heartbeatDue,devLocal:opts['--dev-local']===true,devLocalWrite:opts['--dev-local-write']===true,grant});if(heartbeatDue)lastHeartbeat=Date.now();last='active';delay=9000+Math.floor(Math.random()*2001);
      }catch(e){if(e.message==='DEVICE_AUTH_DENIED'||e.message==='DEVICE_REVOKED'){last='denied';break;}lastHeartbeat=0;last='offline';delay=Math.min(300000,Math.max(1000,delay*2));}
      for(let i=0;i<delay&&!stopping;i+=250)await sleep(Math.min(250,delay-i));
    }
  }finally{await new Promise(resolve=>server.close(resolve));}
}
try{await main();}catch(e){const code=/^[A-Z][A-Z0-9_]{2,80}$/.test(e.message)?e.message:'RUNNER_OPERATION_FAILED';process.stderr.write(code+'\n');process.exitCode=1;}
