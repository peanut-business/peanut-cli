import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {valid,fail} from './wire.js';
import {nativeGitFacts} from './l0-git.js';

const MAX=8*1024*1024, MAX_DIRS=1000, MAX_DEPTH=5;
const skipped=new Set(['node_modules','vendor','dist','build','cache','caches','backup','backups','archive','archives','storage','runtime','logs','log','tmp','temp','secrets','credentials','private']);
const hex=b=>createHash('sha256').update(b).digest('hex');
const id=(prefix,value)=>prefix+hex(value).slice(0,48);
const unknown=(reason='UNVERIFIED')=>({state:'unknown',reason});
const na=()=>({state:'not_applicable',reason:'UNSUPPORTED'});
const safeVer=v=>typeof v==='string'&&/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,95}$/.test(v)?v:null;
const safeDigest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)?v:null;
const beneath=(root,p)=>p===root||p.startsWith(root+path.sep);
function isDirectory(p){try{const x=fs.lstatSync(p);return x.isDirectory()&&!x.isSymbolicLink();}catch{return false;}}
function identityOf(dir){const stat=fs.lstatSync(dir);if(!stat.isDirectory()||stat.isSymbolicLink()||fs.realpathSync(dir)!==dir)fail('ROOT_IDENTITY_CHANGED');return {dev:String(stat.dev),ino:String(stat.ino)};}
function same(a,b){return a.dev===b.dev&&a.ino===b.ino;}
function check(root,p){
  if(!beneath(root,p))fail('SCOPE_DENIED');
  const rel=path.relative(root,p);let here=root;
  identityOf(root);
  for(const part of rel.split(path.sep).filter(Boolean)){
    if(part==='..')fail('SCOPE_DENIED');
    here=path.join(here,part);
    const st=fs.lstatSync(here);if(st.isSymbolicLink())fail('SCOPE_DENIED');
  }
  if(fs.realpathSync(p)!==p)fail('SCOPE_DENIED');
}
function read(root,relative){
  // Only callers with fixed filenames reach this function. No remote filesystem paths.
  const p=path.join(root,relative);check(root,p);
  const fd=fs.openSync(p,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0));
  try{
    const before=fs.fstatSync(fd);
    if(!before.isFile()||before.size>MAX)fail('UNREADABLE');
    const bytes=Buffer.alloc(before.size);let offset=0;
    while(offset<bytes.length){const n=fs.readSync(fd,bytes,offset,bytes.length-offset,offset);if(!n)break;offset+=n;}
    const after=fs.fstatSync(fd),actual=fs.lstatSync(p);
    if(offset!==bytes.length||after.size!==before.size||after.mtimeMs!==before.mtimeMs||!same({dev:String(after.dev),ino:String(after.ino)},{dev:String(actual.dev),ino:String(actual.ino)})||fs.realpathSync(p)!==p)fail('UNREADABLE');
    return bytes;
  }finally{fs.closeSync(fd);}
}
function jread(root,rel){const bytes=read(root,rel);return {data:JSON.parse(bytes.toString('utf8')),sha256:hex(bytes)};}
function maybe(root,rel){try{return jread(root,rel);}catch{return null;}}
function statusReason(e){return e?.code==='ENOENT'?'MISSING':e?.message==='SCOPE_DENIED'?'UNAUTHORIZED':'UNREADABLE';}
export function localScope(root,label){
  const resolved=fs.realpathSync(path.resolve(root));
  if(resolved===path.parse(resolved).root||!isDirectory(resolved)||!label||[...label].length>80||/[\x00-\x1f\x7f]/.test(label))fail('SCOPE_INVALID');
  const identity=identityOf(resolved);
  return {scope_id:id('scope_',resolved+'\0'+identity.dev+'\0'+identity.ino),label,root:resolved,...identity};
}
function assertScope(scope){if(!same(identityOf(scope.root),scope))fail('ROOT_IDENTITY_CHANGED');}
function identify(root){
  const m=maybe(root,'.peanut/application-manifest.json');
  if(m){
    const a=m.data.application,e=m.data.edition,t=m.data.template;
    if(!a||!e||!t||!/^([a-z0-9][a-z0-9_.-]{0,95})$/.test(a.slug??'')||!['standalone','multi-tenant'].includes(e.name))fail('MANIFEST_INVALID');
    return {kind:'application',slug:a.slug,edition:e.name,version:safeVer(a.version),scaffold_version:safeVer(t.version),sha256:m.sha256};
  }
  // Recognize package declarations, not directory names.
  const p=maybe(root,'package.json'),c=maybe(root,'composer.json'),r=maybe(root,'RELEASE_METADATA.json');
  const known={'@peanut-admin/web-workspace':'peanut-core-web','@peanut-admin/cli':'peanut-cli','peanut-hocuspocus':'peanut-hocuspocus'};
  if(p&&Object.hasOwn(known,p.data.name))return {kind:'component',slug:known[p.data.name],edition:null,version:safeVer(p.data.version),scaffold_version:null,sha256:p.sha256};
  if(c?.data?.name==='peanut-admin/core')return {kind:'component',slug:'peanut-core-php',edition:null,version:safeVer(c.data.version),scaffold_version:null,sha256:c.sha256};
  if(r&&isDirectory(path.join(root,'server'))&&isDirectory(path.join(root,'web'))&&safeVer(r.data.source_product_version)&&!fs.existsSync(path.join(root,'.peanut/application-manifest.json')))return {kind:'component',slug:'peanut-scaffold',edition:null,version:r.data.source_product_version,scaffold_version:null,sha256:r.sha256};
  return null;
}
export function discover(scopes,scopeIds){
  const rows=[],roots=new Set(),deadline=Date.now()+15000;let visited=0;
  if(new Set(scopeIds).size!==scopeIds.length)fail('SCOPE_DENIED');
  for(const scopeId of scopeIds){
    const scope=scopes.find(x=>x.scope_id===scopeId);if(!scope)fail('SCOPE_DENIED');assertScope(scope);
    const queue=[[scope.root,0]];
    while(queue.length){
      const [dir,depth]=queue.shift();if(++visited>MAX_DIRS||Date.now()>deadline)fail('DISCOVERY_LIMIT');
      check(scope.root,dir);const identity=identityOf(dir),m=identify(dir);
      if(m){
        if(!roots.has(dir)){
          roots.add(dir);
          const root_id=id('root_',scope.scope_id+'\0'+dir+'\0'+identity.dev+'\0'+identity.ino+'\0'+m.kind+'\0'+m.slug+'\0'+m.edition);
          const candidate={candidate_id:id('candidate_',root_id),root_id,kind:m.kind,slug:m.slug,edition:m.edition,version:m.version,label:m.slug};
          if(!valid('candidate',candidate))fail('SCHEMA_INVALID');
          rows.push({candidate,root:dir,scope_id:scope.scope_id,...identity});
          if(rows.length>128)fail('DISCOVERY_LIMIT');
        }
        continue;
      }
      if(depth>=MAX_DEPTH)continue;
      const dirs=fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isDirectory()&&!e.isSymbolicLink()&&!e.name.startsWith('.')&&!skipped.has(e.name.toLowerCase())).sort((a,b)=>a.name.localeCompare(b.name));
      for(const e of dirs)queue.push([path.join(dir,e.name),depth+1]);
    }
  }
  return rows;
}
function lockFact(root){
  try{const {data,sha256}=jread(root,'modules.lock');if(!Array.isArray(data.modules)||data.modules.length>512)fail('INVALID');
    const keys=new Set(),entries=data.modules.map(e=>{
      if(typeof e.key!=='string'||keys.has(e.key)||!safeVer(e.version))fail('INVALID');keys.add(e.key);
      const type=e.source?.type,source_type=type==='canonical-contents'?'canonical-contents':type==='archive'?'archive':type?'other':null;
      return {key:e.key,version:e.version,source_type,manifest_sha256:safeDigest(e.manifest_sha256),payload_sha256:source_type==='canonical-contents'?safeDigest(e.source?.sha256):null};
    });
    return {state:'observed',sha256,entries};
  }catch(e){return unknown(statusReason(e));}
}
function composerFact(root){
  const decl=maybe(root,'server/composer.json'),lock=maybe(root,'server/composer.lock');
  if(!decl&&!lock)return unknown('MISSING');
  const item=(d)=>Array.isArray(d?.packages)?d.packages.find(x=>x.name==='peanut-admin/core'):undefined;
  const installed=maybe(root,'server/vendor/composer/installed.json'),pkg=item(installed?.data);
  let origin='unknown',resolved=null;
  const pkgRoot=path.join(root,'server/vendor/peanut-admin/core');
  if(!fs.existsSync(pkgRoot))origin='missing';
  else if(pkg){
    try{check(root,pkgRoot);origin=pkg.dist?.type==='path'?'local_copy':'installed_package';resolved=safeVer(pkg.version);}catch{origin='unknown';}
  }
  const declared=decl?.data?.require?.['peanut-admin/core'];
  return {state:'observed',lock_sha256:lock?.sha256??null,core_declared:typeof declared==='string'&&declared.length<=96&&!/[\x00-\x1f\x7f]/.test(declared)?declared:null,core_locked:safeVer(item(lock?.data)?.version),core_resolved:resolved,origin};
}
function frontendFacts(root){
  const entries=[];
  for(const client of ['platform','web','pc','uniapp']){
    if(!isDirectory(path.join(root,client))){entries.push({client,state:'not_applicable',kind:null,sha256:null});continue;}
    let found=null;
    for(const [file,kind] of [['pnpm-lock.yaml','pnpm'],['package-lock.json','npm'],['yarn.lock','yarn']]){
      try{found={client,state:'observed',kind,sha256:hex(read(root,client+'/'+file))};break;}catch(e){if(e.code!=='ENOENT')break;}
    }
    entries.push(found??{client,state:'unknown',kind:null,sha256:null});
  }
  return {state:'observed',entries};
}
function gitFact(root,scope){
  // HEAD/ref reads stay within the scope; native dirty/upstream checks require
  // the conservative read-only Git admission gate.
  try{
    let repo=root;
    while(beneath(scope.root,repo)){
      if(fs.existsSync(path.join(repo,'.git')))break;
      if(repo===scope.root)return unknown('MISSING');
      repo=path.dirname(repo);
    }
    check(scope.root,repo);
    if(!isDirectory(path.join(repo,'.git')))return unknown('UNVERIFIED'); // worktree .git pointer not followed
    const head=read(repo,'.git/HEAD').toString('utf8').trim();
    let branch=null,commit=head;
    if(head.startsWith('ref: refs/heads/')){
      branch=head.slice('ref: refs/heads/'.length);
      if(!/^[A-Za-z0-9._/-]{1,160}$/.test(branch)||branch.split('/').some(x=>!x||x==='.'||x==='..'))return unknown('INVALID');
      try{commit=read(repo,'.git/refs/heads/'+branch).toString('utf8').trim();}
      catch(e){
        if(e.code!=='ENOENT')throw e;
        const refs=read(repo,'.git/packed-refs').toString('utf8').split('\n');commit=refs.find(x=>x.endsWith(' refs/heads/'+branch))?.split(' ')[0]??'';
      }
    }
    if(!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))return unknown('UNVERIFIED');
    // Keep the frozen observation wire shape until both sides adopt the
    // optional count. The native probe already provides the local count.
    const {dirty,ahead,behind,upstream_checked_at}=nativeGitFacts(repo,root);
    return {state:'observed',head:commit,branch,dirty,ahead,behind,upstream_checked_at,repository_state:repo===root?'independent':'shared_parent'};
  }catch(e){return unknown(statusReason(e));}
}
const roles=new Set(['backend','platform','admin','pc','h5','collab','worker']);
function native(exe,args){
  if(!fs.existsSync(exe))return null;
  const r=spawnSync(exe,args,{encoding:'utf8',timeout:1800,maxBuffer:32768,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C',LC_ALL:'C'}});
  return r.error?null:{status:r.status,out:r.stdout??'',err:r.stderr??''};
}
// A PHP worker pool may share one listening socket. Require a cwd for
// every observed PID, and never report one worker as the sole owner.
function listenerDirectories(lsof,pids){
  const cwd=native(lsof,['-a','-p',pids.join(','),'-d','cwd','-Fn']);
  if(cwd?.status!==0||cwd.err.trim())return null;
  const dirs=new Map();
  for(const [,pid,dir] of cwd.out.matchAll(/^p(\d+)\nfcwd\nn(\/[^\n]*)$/gm)){
    if(dirs.has(pid))return null;
    dirs.set(pid,dir);
  }
  return dirs.size===pids.length&&pids.every(pid=>dirs.has(pid))?[...dirs.values()]:null;
}
// Docker Desktop owns the listening PID. Match the registered Compose
// ingress and PHP service instead of attributing the VM's cwd to the app.
function composeBackend(root,row,registry,fact){
  if(row.host!=='127.0.0.1'||row.role!=='backend'||fact.listener_state!=='listening')return;
  const links=registry.filter(c=>c?.service_type==='docker-compose'&&c.http_resource_id===row.id);
  if(links.length!==1)return;
  const c=links[0],project=c.compose_project;
  if(/^(retired|stopped-after)/i.test(c.status??'')||/acceptance|recovery-test|documentation-preview/i.test(c.environment??'')||c.compose_file!=='server/docker/compose.yaml'||typeof project!=='string'||!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(project))return;
  const file=path.join(root,c.compose_file);
  try{check(root,file);}catch{return;}
  const docker=['/usr/local/bin/docker','/opt/homebrew/bin/docker','/usr/bin/docker'].find(x=>fs.existsSync(x));
  if(!docker||!fs.existsSync('/var/run/docker.sock'))return;
  const host=['--host','unix:///var/run/docker.sock'];
  const labels=['project','project.working_dir','project.config_files','service'].map(k=>'{{json (index .Config.Labels "com.docker.compose.'+k+'")}}');
  const fmt=['{{json .Id}}','{{json .State.Running}}',...labels,'{{json .NetworkSettings.Ports}}','{{range $k,$v := .NetworkSettings.Networks}}{{json $v.NetworkID}} {{end}}','{{range .Mounts}}{{if eq .Type "bind"}}{{json .Source}} {{json .Destination}} {{.RW}} {{end}}{{end}}'].join('\t');
  const r=native(docker,[...host,'inspect','--type','container','--format',fmt,project+'-nginx-1',project+'-php-1']);
  if(r?.status!==0||r.err.trim())return;
  const lines=r.out.replace(/\n$/,'').split('\n');
  if(lines.length!==2)return;
  function service(line,role){
    const fields=line.split('\t');
    if(fields.length!==9)return;
    const [id,running,owner,dir,files,name,ports]=fields.slice(0,7).map(x=>JSON.parse(x));
    if(!running||!/^[a-f0-9]{64}$/.test(id)||owner!==project||dir!==path.dirname(file)||files.split(',')[0]!==file||name!==role)return;
    const networks=fields[7].trim().split(/ +/).map(x=>JSON.parse(x));
    const mounted=(src,dest)=>(' '+fields[8]+' ').includes(' '+JSON.stringify(path.join(root,src))+' '+JSON.stringify(dest)+' false ');
    return {id,ports,networks,mounted};
  }
  const nginx=service(lines[0],'nginx'),php=service(lines[1],'php');
  if(!nginx||!php||!nginx.networks.some(id=>id&&php.networks.includes(id)))return;
  if(!nginx.ports['80/tcp']?.some(b=>b.HostIp===row.host&&b.HostPort===String(row.port)))return;
  const app='/var/www/peanut-http/';
  if(!nginx.mounted('server/public','/var/www/peanut-admin/server/public')||
     !['server','modules.lock','.peanut/application-manifest.json'].every(rel=>php.mounted(rel,app+rel)))return;
  // Single-file bind mounts may still refer to an old inode after an upgrade.
  // Stream only the two fixed metadata files, never execute inside a container.
  const options={timeout:1800,maxBuffer:MAX+65536,env:{PATH:'/usr/bin:/bin',LANG:'C'}};
  function mountedDigest(rel){
    const cp=spawnSync(docker,[...host,'cp',php.id+':'+app+rel,'-'],options);
    if(cp.status!==0||cp.stderr.length)return null;
    const tar=spawnSync('/usr/bin/tar',['-xOf','-',path.basename(rel)],{...options,input:cp.stdout});
    return tar.status===0&&!tar.stderr.length&&tar.stdout.length>0&&tar.stdout.length<=MAX?hex(tar.stdout):null;
  }
  fact.container_id=php.id;fact.pid=null;fact.identity_state='matched';
  fact.runtime_manifest_sha256=mountedDigest('.peanut/application-manifest.json');
  fact.runtime_lock_sha256=mountedDigest('modules.lock');
}
function serviceFacts(root){
  // Only structured, explicitly registered local endpoints. Never read a process
  // environment, command line or arbitrary container config. Empty registration
  // is unknown, not proof that services are absent.
  const registry=maybe(root,'resources/project-resources.json')?.data?.resources;
  if(!registry||Array.isArray(registry))return unknown('UNVERIFIED');
  const listeners=registry.local_listeners??[],containerRows=registry.containers??[];
  if(!Array.isArray(listeners)||!Array.isArray(containerRows)||listeners.length+containerRows.length>64)return unknown('UNVERIFIED');
  // Native registries use three historical ID spellings and descriptive
  // service_type fields. Project them without reading credentials or PSM.
  const normalize=(row,isContainer)=>{
    if(!row||typeof row!=='object')return null;
    const id=row.id??row.resource_id??row.stable_resource_id;
    const env=String(row.environment??'').toLowerCase(),status=String(row.status??'').toLowerCase(),type=String(row.service_type??'').toLowerCase();
    if(status==='retired'||status.startsWith('stopped-after')||/acceptance|recovery-test|documentation-preview/.test(env)||/ssh local forward|mysql|redis/.test(type))return null;
    let role=row.role;
    if(!roles.has(role)){
      if(typeof id!=='string')return null;
      const key=id.toLowerCase();
      if(/(?:[-.]h5)(?:[-.]|$)/.test(key)||type.includes('uniapp h5'))role='h5';
      else if(/(?:[-.]pc)(?:[-.]|$)/.test(key)||type.includes('nuxt'))role='pc';
      else if(/(?:[-.]platform)(?:[-.]|$)/.test(key))role='platform';
      else if(/(?:[-.]web|[-.]admin)(?:[-.]|$)/.test(key)||type.includes('vite frontend'))role='admin';
      else if(/(?:[-.]api|[-.]php|[-.]http)(?:[-.]|$)/.test(key)||type.includes('thinkphp')||type==='http'||type==='docker-compose')role='backend';
      else return null;
    }
    if(isContainer&&typeof row.container_name!=='string')return null;
    const port=row.port??row.fixed_port;
    if(!isContainer&&(!Number.isInteger(port)||port<1||port>65535))return null;
    return {id,role,port,host:row.host,working_directory:row.working_directory,container_name:row.container_name,container_id:row.container_id};
  };
  const declared=listeners.map(row=>normalize(row,false)).filter(Boolean),containers=containerRows.map(row=>normalize(row,true)).filter(Boolean);
  if(declared.length+containers.length===0)return unknown('UNVERIFIED');
  const entries=[],ids=new Set(),deadline=Date.now()+8000;
  const lsof=['/usr/sbin/lsof','/usr/bin/lsof'].find(x=>fs.existsSync(x));
  function base(row){
    if(!row||typeof row.id!=='string'||!roles.has(row.role)||ids.has(row.id))throw Error('INVALID');
    ids.add(row.id);
    return {endpoint_id:row.id,role:row.role,port:Number.isInteger(row.port)&&row.port>0&&row.port<65536?row.port:null,listener_state:'unknown',identity_state:'unknown',pid:null,container_id:null,runtime_manifest_sha256:null,runtime_lock_sha256:null,runtime_installation_state:'unverified'};
  }
  try{
    for(const row of declared){
      const fact=base(row);
      if(Date.now()>deadline){entries.push(fact);continue;}
      if(lsof&&fact.port!==null){
        const r=native(lsof,['-nP','-iTCP:'+fact.port,'-sTCP:LISTEN','-t']);
        if(r?.status===1&&!r.out.trim()&&!r.err.trim())fact.listener_state='not_listening';
        if(r?.status===0){
          const pids=[...new Set(r.out.trim().split(/\s+/).filter(x=>/^\d+$/.test(x)))];
          if(pids.length){fact.listener_state='listening';
            if(pids.length===1)fact.pid=Number(pids[0]);
            if(!r.err.trim()&&typeof row.working_directory==='string'){
              const actual=listenerDirectories(lsof,pids);
              if(actual){
                const expected=path.resolve(root,row.working_directory);
                // The port probe covers every local interface. Different directories
                // may belong to unrelated listeners on distinct addresses.
                try{
                  check(root,expected);
                  if(new Set(actual).size===1)fact.identity_state=actual[0]===expected?'matched':'mismatch';
                }catch{}
                if(fact.identity_state==='matched'){
                  // The directory itself is still only disk evidence, not loaded state.
                  const appRoot=path.basename(expected)==='server'?path.dirname(expected):expected;
                  if(beneath(root,appRoot)){
                    fact.runtime_manifest_sha256=maybe(appRoot,'.peanut/application-manifest.json')?.sha256??null;
                    fact.runtime_lock_sha256=maybe(appRoot,'modules.lock')?.sha256??null;
                  }
                }
              }
            }
          }
        }
      }
      if(!row.working_directory&&Date.now()<deadline){
        try{composeBackend(root,row,containerRows,fact);}catch{fact.identity_state='unknown';}
      }
      entries.push(fact);
    }
    for(const row of containers){
      const fact=base(row);
      if(Date.now()>deadline){entries.push(fact);continue;}
      // Exact local Docker socket only. Do not use the user's remote context.
      const docker=['/usr/local/bin/docker','/opt/homebrew/bin/docker','/usr/bin/docker'].find(x=>fs.existsSync(x));
      if(docker&&fs.existsSync('/var/run/docker.sock')&&typeof row.container_name==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(row.container_name)){
        const r=native(docker,['--host','unix:///var/run/docker.sock','inspect','--type','container','--format','{{.Id}} {{.State.Running}}',row.container_name]);
        const m=r?.status===0?r.out.trim().match(/^([a-f0-9]{64}) (true|false)$/):null;
        if(m){fact.container_id=m[1];fact.identity_state=typeof row.container_id==='string'?(row.container_id===m[1]?'matched':'mismatch'):'unknown';}
      }
      entries.push(fact);
    }
    return {state:'observed',entries};
  }catch{return unknown('INVALID');}
}
export function admittedRoot(record,scopes){
  const scope=scopes.find(x=>x.scope_id===record.scope_id);if(!scope)fail('SCOPE_DENIED');assertScope(scope);check(scope.root,record.root);
  if(!same(identityOf(record.root),record))fail('ROOT_IDENTITY_CHANGED');
  const m=identify(record.root),c=record.candidate;
  if(!m||m.kind!==c.kind||m.slug!==c.slug||m.edition!==c.edition)fail('ROOT_IDENTITY_CHANGED');
  return {root:record.root,identity:m};
}
// Development resource admission is a local fact, not a server-supplied path
// or an inferred grant from a scope label. This helper performs no writes.
export function developmentWorkspace(record,scopes){
  const {root,identity}=admittedRoot(record,scopes);
  const scope=scopes.find(x=>x.scope_id===record.scope_id);
  if(identity.kind!=='application'||identity.slug==='peanut-application-delivery-center')fail('DEV_LOCAL_TARGET_DENIED');
  if(scope.root!==root||scope.dev_local!==true)fail('DEV_LOCAL_SCOPE_REQUIRED');
  const registry=jread(root,'resources/project-resources.json').data;
  const resources=registry?.resources;
  const allowed=new Set(['dev','development','local-development','central-web-development']);
  const kinds=['databases','local_listeners','containers','optional_services','external_services'];
  if(!resources||!kinds.every(k=>Array.isArray(resources[k])))fail('DEV_LOCAL_ENVIRONMENT_UNKNOWN');
  const runtime=kinds.flatMap(k=>resources[k]);
  if(!runtime.length||runtime.some(r=>!r||!allowed.has(r.environment)))fail('DEV_LOCAL_ENVIRONMENT_DENIED');
  return {root,identity};
}
export function collect(record,scopes){
  const {root,identity:m}=admittedRoot(record,scopes);const app=m.kind==='application',scope=scopes.find(x=>x.scope_id===record.scope_id);
  const groups={manifest:{state:'observed',kind:m.kind,version:m.version,edition:m.edition,scaffold_version:m.scaffold_version,sha256:m.sha256},module_lock:app?lockFact(root):na(),composer:app?composerFact(root):na(),frontend_locks:app?frontendFacts(root):na(),git:gitFact(root,scope),services:app?serviceFacts(root):na()};
  // A group that fails the frozen schema is unknown, not a fabricated empty observation.
  for(const [k,v] of Object.entries(groups))if(!valid(k,v))groups[k]=unknown('INVALID');
  return groups;
}
