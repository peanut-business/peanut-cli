import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

// Optional macOS native provider. No daemon, remote command, or second service registry.
const executable='/Applications/Peanut Service Manager.app/Contents/MacOS/peanut-service-manager';
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(x);
const fail=code=>{throw Error(code);};
const limit=16*1024*1024;
const inactive=s=>['exited','stopped','untracked','idle','notStarted','not_started'].includes(s);

export async function withPsm(operation){
  if(process.platform!=='darwin')fail('PSM_UNAVAILABLE');
  try{
    const st=fs.lstatSync(executable);
    if(!st.isFile()||st.isSymbolicLink()||fs.realpathSync(executable)!==executable||
      (st.mode&0o022)!==0||![0,process.getuid()].includes(st.uid))fail('PSM_UNAVAILABLE');
    fs.accessSync(executable,fs.constants.X_OK);
  }catch{fail('PSM_UNAVAILABLE');}
  const child=spawn(executable,['--mcp-server'],{stdio:['pipe','pipe','ignore'],
    env:{HOME:os.homedir(),PATH:'/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR:os.tmpdir(),LANG:'C'}});
  let id=0,buffer='',pending=null,dead=false;
  function abort(){
    dead=true;if(pending){const p=pending;pending=null;clearTimeout(p.timer);p.reject(Error('PSM_RPC_UNVERIFIED'));}
  }
  child.on('error',abort);child.on('exit',abort);child.stdin.on('error',abort);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',chunk=>{
    buffer+=chunk;
    if(Buffer.byteLength(buffer)>limit){abort();child.kill();return;}
    let at;
    while((at=buffer.indexOf('\n'))>=0){
      const line=buffer.slice(0,at);buffer=buffer.slice(at+1);
      let v;try{v=JSON.parse(line);}catch{abort();return;}
      if(v.jsonrpc!=='2.0'){abort();return;}
      if(v.id===undefined)continue;
      if(!pending||v.id!==pending.id){abort();return;}
      const p=pending;pending=null;clearTimeout(p.timer);
      if(v.error||!v.result)p.reject(Error('PSM_RPC_UNVERIFIED'));else p.resolve(v.result);
    }
  });
  function rpc(method,params){
    if(dead||pending)fail('PSM_RPC_UNVERIFIED');
    return new Promise((resolve,reject)=>{
      const request=++id;
      const timer=setTimeout(abort,12000);
      pending={id:request,resolve,reject,timer};
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:request,method,params})+'\n');
    });
  }
  try{
    const init=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'peanut-runner',version:'1'}});
    if(init.serverInfo?.name!=='peanut-service-manager'||init.protocolVersion!=='2025-11-25')fail('PSM_PROTOCOL_UNSUPPORTED');
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
    const call=async(name,args={})=>{
      if(!['workspace_list','service_status','service_stop','service_start'].includes(name))fail('PSM_ACTION_DENIED');
      const r=await rpc('tools/call',{name,arguments:args});
      if(r.isError)fail('PSM_ACTION_UNVERIFIED');
      if(r.structuredContent&&typeof r.structuredContent==='object')return r.structuredContent;
      try{return JSON.parse(r.content.find(c=>c.type==='text').text);}catch{fail('PSM_RPC_UNVERIFIED');}
    };
    return await operation(call);
  }finally{
    child.stdin.end();
    // Close only the transient MCP client, never the shared supervisor or APP processes.
    if(child.exitCode===null)await Promise.race([new Promise(resolve=>child.once('exit',resolve)),delay(1500)]);
    if(child.exitCode===null)child.kill();
  }
}

const within=(root,p)=>p===root||p.startsWith(root+path.sep);
function realDirectory(p){
  try{return typeof p==='string'&&path.isAbsolute(p)&&fs.realpathSync(p)===p&&fs.statSync(p).isDirectory();}catch{return false;}
}
// A Compose-backed development APP still uses PSM for Vite and its SSH
// forward. Keep the forward available for backup and never operate on a DB.
export function developmentCompose(registry) {
  const deployments = registry.resources?.containers?.filter(row =>
    row.environment === 'development' && row.service_type === 'docker-compose' &&
    row.compose_file === 'server/docker/compose.yaml') ?? [];
  if (deployments.length > 1) fail('PSM_TARGET_AMBIGUOUS');
  return deployments[0];
}

function docker(args) {
  const home = os.homedir();
  const socket = path.join(home,'.docker/run/docker.sock');
  const result = spawnSync('/Applications/Docker.app/Contents/Resources/bin/docker',
    ['--host','unix://'+socket,...args], {encoding:'utf8',timeout:45000,maxBuffer:1024*1024,
      env:{HOME:home,PATH:'/usr/bin:/bin'}});
  if (result.status !== 0 || result.error) fail('PSM_STATUS_UNVERIFIED');
  return result.stdout.trim();
}

function composeTargets(root,registry,services,deployment) {
  const project = deployment.compose_project;
  const listeners = registry.resources.local_listeners.filter(row=>row.environment==='development');
  const http = listeners.filter(row=>row.stable_resource_id===deployment.http_resource_id);
  const databases = registry.resources.databases.filter(row=>row.stable_resource_id===deployment.database_resource_id);
  if (!/^[a-z0-9][a-z0-9_-]+$/.test(project) || http.length!==1 || http[0].host!=='127.0.0.1' ||
      databases.length!==1 || databases[0].application_runtime!==true) fail('PSM_TARGET_UNVERIFIED');
  const transport = databases[0].transport;
  const tunnel = services.filter(s=>s.serviceID===transport?.psm_service_id && s.port===transport.final_port);
  if (tunnel.length!==1 || services.some(s=>s.projectID!==transport.psm_project_id ||
      s.environmentID!==transport.psm_environment_id)) fail('PSM_TARGET_AMBIGUOUS');
  const vite = listeners.filter(row=>row.service_type==='Vite').map(row=>{
    const matches = services.filter(s=>s.port===row.port && s!==tunnel[0] && row.lifecycle?.includes(s.serviceID));
    if (matches.length!==1) fail('PSM_TARGET_UNVERIFIED');
    const platform = Boolean(row.access_urls?.platform);
    if (platform === Boolean(row.access_urls?.tenant_admin)) fail('PSM_TARGET_AMBIGUOUS');
    const cwd = path.join(root,platform?'platform':'web');
    if (!realDirectory(cwd) || ![root,cwd].includes(matches[0].cwd)) fail('PSM_TARGET_UNVERIFIED');
    return {...matches[0],cwd,role:platform?'platform':'admin'};
  });
  if (!vite.length || vite.length+1!==services.length || new Set(vite.map(s=>s.serviceID)).size!==vite.length)
    fail('PSM_TARGET_AMBIGUOUS');
  const cwd = path.join(root,'server/docker');
  const ids = docker(['ps','-aq','--no-trunc','--filter','label=com.docker.compose.project='+project]).split('\n');
  if (ids.length!==2 || ids.some(id=>!/^[a-f0-9]{64}$/.test(id))) fail('PSM_TARGET_AMBIGUOUS');
  const format = '[{{json .Id}},{{json .Config.Labels}},{{json .Image}},{{json .HostConfig.PortBindings}},{{json .Mounts}},{{json .HostConfig.Privileged}}]';
  const rows = docker(['inspect','--type','container','--format',format,...ids]).split('\n').map(line=>JSON.parse(line));
  const containers = ['php','nginx'].map(service=>{
    const matches = rows.filter(([,labels])=>labels['com.docker.compose.service']===service);
    if (matches.length!==1) fail('PSM_TARGET_UNVERIFIED');
    const [id,labels,image,ports,mounts,privileged] = matches[0];
    const php = service==='php';
    const expected = php ? {} : {'80/tcp':[{HostIp:'127.0.0.1',HostPort:String(http[0].port)}]};
    if (!ids.includes(id) || privileged || labels['com.docker.compose.project.working_dir']!==cwd ||
        labels['com.docker.compose.project.config_files'].split(',')[0]!==path.join(root,deployment.compose_file) ||
        (php && image!==deployment.php_image) || JSON.stringify(ports)!==JSON.stringify(expected) ||
        !mounts.some(m=>m.Type==='bind' && m.Source===path.join(root,php?'server':'server/public')) ||
        mounts.some(m=>m.Type!=='tmpfs' && (m.Type!=='bind' || !within(root,m.Source)))) fail('PSM_TARGET_UNVERIFIED');
    return {container:true,projectID:project,environmentID:'development',serviceID:id,cwd,
      port:php?0:http[0].port,role:php?'backend':'admin',definition:id};
  });
  return [...containers,...vite];
}

export function selectPsmServices(root,registry,workspace){
  if(!realDirectory(root)||!Array.isArray(workspace?.projects))fail('PSM_TARGET_UNVERIFIED');
  const rows=registry?.resources?.local_listeners;
  if(!Array.isArray(rows)||rows.length>64)fail('PSM_TARGET_UNVERIFIED');
  const declared=rows.filter(r=>r?.environment==='local-development');
  // Central web registrations pin each service by PSM UUID and port.
  for (const row of rows.filter(r=>r?.environment==='central-web-development')) {
    if (!uuid(row.service_manager_service_id)) fail('PSM_TARGET_UNVERIFIED');
    if (row.database && row.working_directory==='server') {
      declared.push({...row,role:'backend'});
    } else if (row.api && rows.some(api=>api.id===row.api && api.database && api.environment===row.environment)) {
      declared.push({...row,role:'admin',working_directory:row.working_directory ?? 'web'});
    } else fail('PSM_TARGET_UNVERIFIED');
  }
  const backend=declared.filter(r=>r.role==='backend');
  const deployment = developmentCompose(registry);
  if (!deployment && (backend.length!==1||backend[0].working_directory!=='server'))fail('PSM_TARGET_UNVERIFIED');
  const envSelector='--env-file='+path.join(root,'server/private/collaboration/service/runtime.env');
  const services=[];
  for(const p of workspace.projects)for(const e of p.environments??[])for(const s of e.services??[]){
    const cwd=s.workingDirectory;
    // Shared collaboration runtime is owned by the exact APP-specific env
    // selector in the already registered PSM definition, not the shared source.
    const linked=Array.isArray(s.arguments)&&s.arguments.includes(envSelector);
    const direct=typeof cwd==='string'&&path.isAbsolute(cwd)&&within(root,path.resolve(cwd));
    if(!direct&&!linked)continue;
    if(!realDirectory(cwd)||!uuid(p.id)||!uuid(e.id)||!uuid(s.id)||
      !Number.isInteger(s.port)||s.port<0||s.port>65535)fail('PSM_TARGET_UNVERIFIED');
    // Native PSM owns the definition. Pin it locally for the maintenance
    // window without exposing command/argument text or environment values.
    const definition=createHash('sha256').update(JSON.stringify([s.command,s.arguments,cwd,s.port])).digest('hex');
    services.push({projectID:p.id,environmentID:e.id,serviceID:s.id,cwd,port:s.port,linked,definition});
  }
  if(!services.length||services.length>32||new Set(services.map(x=>x.serviceID)).size!==services.length)fail('PSM_TARGET_UNVERIFIED');
  if (deployment) {
    if (declared.length) fail('PSM_TARGET_AMBIGUOUS');
    return composeTargets(root,registry,services,deployment);
  }
  const match=r=>{
    if(typeof r.working_directory!=='string'||path.isAbsolute(r.working_directory)||
      !within(root,path.resolve(root,r.working_directory))||!Number.isInteger(r.port)||r.port<1||r.port>65535)fail('PSM_TARGET_UNVERIFIED');
    const found=services.filter(s=>s.cwd===path.resolve(root,r.working_directory)&&s.port===r.port);
    if(found.length!==1 || (r.service_manager_service_id &&
       found[0].serviceID.toLowerCase()!==r.service_manager_service_id.toLowerCase()))fail('PSM_TARGET_UNVERIFIED');
    return found[0];
  };
  const owner=match(backend[0]);
  if(services.some(s=>s.projectID!==owner.projectID||s.environmentID!==owner.environmentID))fail('PSM_TARGET_AMBIGUOUS');
  const roles=new Map();
  for(const r of declared)roles.set(match(r).serviceID,r.role);
  if (declared.some(row=>row.environment==='central-web-development') &&
      services.some(service=>!roles.has(service.serviceID))) fail('PSM_TARGET_AMBIGUOUS');
  const ports=services.filter(s=>s.port>0).map(s=>s.port);
  if(new Set(ports).size!==ports.length)fail('PSM_TARGET_AMBIGUOUS');
  return services.map(s=>({...s,role:roles.get(s.serviceID)??(s.linked?'collaboration':'registered')}))
    .sort((a,b)=>Number(b.role==='backend')-Number(a.role==='backend')||a.serviceID.localeCompare(b.serviceID));
}
const args=s=>({projectID:s.projectID,environmentID:s.environmentID,serviceID:s.serviceID});
export async function psmStatus(call,s){
  if (s.container) return docker(['inspect','--type','container','--format','{{.State.Status}}',s.serviceID]);
  const r=await call('service_status',args(s)),v=r.status;
  if(v?.id!==s.serviceID||v.projectID!==s.projectID||v.environmentID!==s.environmentID||
    typeof v.state!=='string')fail('PSM_STATUS_UNVERIFIED');
  return v.state;
}
function portState(s){
  if(!s.port)return 'not_applicable';
  const r=spawnSync('/usr/sbin/lsof',['-nP','-iTCP:'+s.port,'-sTCP:LISTEN','-t'],{encoding:'utf8',timeout:3000,maxBuffer:65536});
  if(r.status===1&&!r.stdout.trim()&&!r.stderr.trim())return 'absent';
  if(r.status!==0||r.error||r.stderr.trim())return 'unknown';
  if (s.container) {
    const mapped = docker(['port',s.serviceID,'80/tcp']);
    return mapped==='127.0.0.1:'+s.port ? 'matched' : 'unknown';
  }
  const pids=[...new Set(r.stdout.trim().split(/\s+/))];
  if(!pids.length||pids.some(p=>!/^\d+$/.test(p)))return 'unknown';
  for(const pid of pids){
    const cwd=spawnSync('/usr/sbin/lsof',['-a','-p',pid,'-d','cwd','-Fn'],{encoding:'utf8',timeout:3000,maxBuffer:65536});
    if(cwd.status!==0||cwd.error||cwd.stderr.trim()||!cwd.stdout.split('\n').includes('n'+s.cwd))return 'unknown';
  }
  return 'matched';
}
export async function psmInventory(call,root,registry,probe=portState){
  const targets=selectPsmServices(root,registry,await call('workspace_list'));
  const rows=[];
  for(const s of targets)rows.push({...s,state:await psmStatus(call,s),listener:probe(s)});
  return rows;
}
export const publicPsmRows=rows=>rows.map(({role,port,state,listener})=>({role,port,state,listener}));
const sameTargets=(a,b)=>JSON.stringify(a.map(s=>[s.serviceID,s.projectID,s.environmentID,s.cwd,s.port,s.definition]))===
  JSON.stringify(b.map(s=>[s.serviceID,s.projectID,s.environmentID,s.cwd,s.port,s.definition]));
/** Existing native lifecycle consumer. Work may only run after the whole
 * selected service set has stopped. On an uncertain mutation, keep it stopped
 * for native recovery; do not expose possibly mixed runtime state. */
export async function psmMaintenance(call,root,registry,work,{probe=portState,wait=delay,onStage=()=>{}}={}){
  const before=await psmInventory(call,root,registry,probe);
  if(before.some(s=>s.state==='running'? !['matched','not_applicable'].includes(s.listener):
    !inactive(s.state)||!['absent','not_applicable'].includes(s.listener)))fail('PSM_STATUS_UNVERIFIED');
  const running=before.filter(s=>s.state==='running');
  const targetCheck=async()=>{
    if(!sameTargets(before,selectPsmServices(root,registry,await call('workspace_list'))))fail('PSM_TARGET_CHANGED');
  };
  async function transition(s,start){
    await targetCheck();
    const old=await psmStatus(call,s);
    if(start?old==='running':inactive(old))return;
    if(start?!inactive(old):old!=='running')fail('PSM_STATUS_UNVERIFIED');
    if (s.container) docker([start?'start':'stop',s.serviceID]);
    else await call(start?'service_start':'service_stop',args(s));
    for(let i=0;i<60;i++){
      const state=await psmStatus(call,s),listener=probe(s);
      if(start?state==='running'&&['matched','not_applicable'].includes(listener):inactive(state)&&['absent','not_applicable'].includes(listener))return;
      await wait(250);
    }
    fail('PSM_TRANSITION_UNVERIFIED');
  }
  // Stop dependants first, then PHP; start PHP first. Preserve initially stopped services.
  // A failed restart tries to restore only the originally running set, never
  // starts an unrelated service, and never reports success for an uncertain result.
  await onStage('prepared',publicPsmRows(before),before);
  const assertStopped=async()=>{
    const stopped=await psmInventory(call,root,registry,probe);
    if(!sameTargets(before,stopped)||stopped.some(s=>!inactive(s.state)||!['absent','not_applicable'].includes(s.listener)))fail('PSM_TRANSITION_UNVERIFIED');
    return stopped;
  };
  let failed=false;
  try{
    for(const s of [...running].reverse())await transition(s,false);
    const stopped=await assertStopped();
    await onStage('stopped',publicPsmRows(stopped),stopped);
  }catch{failed=true;}
  let value;
  if(!failed){
    try{value=await work(assertStopped);}catch{
      let rows=[];
      try{rows=publicPsmRows(await psmInventory(call,root,registry,probe));}catch{}
      return {status:'maintenance_required',services:rows};
    }
  }
  for(const s of running){try{await transition(s,true);}catch{failed=true;}}
  let after;
  try{after=await psmInventory(call,root,registry,probe);}catch{return {status:'outcome_unknown',services:[]};}
  const restored=sameTargets(before,after)&&after.every((s,i)=>before[i].state==='running'?
    s.state==='running'&&['matched','not_applicable'].includes(s.listener):
    inactive(s.state)&&['absent','not_applicable'].includes(s.listener));
  return {status:restored?(failed?'restored_after_failure':'restarted'):'outcome_unknown',services:publicPsmRows(after),...(value===undefined?{}:{value})};
}
// Recover only the original service set after the caller proves that the
// native application operation never began or completed verification.
export async function psmRestoreOriginal(call,root,registry,before,{probe=portState,wait=delay,checkOnly=false}={}){
  if(!Array.isArray(before)||!before.length||before.some(s=>s.state==='running'?
    !['matched','not_applicable'].includes(s.listener):!inactive(s.state)||!['absent','not_applicable'].includes(s.listener)))fail('PSM_STATUS_UNVERIFIED');
  const inspect=async()=>{
    const rows=await psmInventory(call,root,registry,probe);
    if(!sameTargets(before,rows)||rows.some((s,i)=>s.state==='running'?
      before[i].state!=='running'||!['matched','not_applicable'].includes(s.listener):
      !inactive(s.state)||!['absent','not_applicable'].includes(s.listener)))fail('PSM_TARGET_CHANGED');
    return rows;
  };
  let rows=await inspect();
  if(checkOnly)return {status:'restore_ready',services:publicPsmRows(rows)};
  for(let i=0;i<before.length;i++){
    rows=await inspect();
    const s=rows[i];
    if(before[i].state!=='running'||s.state==='running')continue;
    if (s.container) docker(['start',s.serviceID]);
    else await call('service_start',args(s));
    let verified=false;
    for(let j=0;j<60;j++){
      const state=await psmStatus(call,s),listener=probe(s);
      if(state==='running'&&['matched','not_applicable'].includes(listener)){verified=true;break;}
      await wait(250);
    }
    if(!verified)fail('PSM_TRANSITION_UNVERIFIED');
  }
  rows=await inspect();
  if(rows.some((s,i)=>before[i].state==='running'&&s.state!=='running'))fail('PSM_TRANSITION_UNVERIFIED');
  return {status:'restored',services:publicPsmRows(rows)};
}
export async function psmRestart(call,root,registry,options={}){
  return psmMaintenance(call,root,registry,async()=>{},options);
}
