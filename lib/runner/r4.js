import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash,randomBytes} from 'node:crypto';
import {admittedRoot,developmentWorkspace} from './l0.js';
import {readL0,writeL0} from './l0-state.js';
import {ensureDir} from './state.js';
import {canonical,fail,send as sendTaskAck} from './wire.js';
import {validR4,sendR4} from './r4-wire.js';
import {cachePublishedTemplateInput,inspectExecution,inspectSavedNativePlan,inspectSavedNativeJournal,inspectUnstartedExecution} from '../upgrade-project.js';
import {nativeGitFacts,nativeGitDelivery} from './l0-git.js';
import {qualifyDevLocal,assertDevApplyReceipt,executionId} from './dev-local-policy.js';
import {withPsm,psmInventory,psmMaintenance,psmRestoreOriginal,publicPsmRows,developmentCompose} from './psm.js';
import {checkBackupAccess,pairedDevelopmentBackup,verifyDevelopmentBackup} from './development-backup.js';

const digest=b=>createHash('sha256').update(b).digest('hex');
const isDigest=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const isKey=x=>typeof x==='string'&&/^[a-z][a-z0-9_.-]{0,95}$/.test(x);
const isVersion=x=>typeof x==='string'&&/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,95}$/.test(x);
const maxFile=8*1024*1024;
const now=()=>Math.floor(Date.now()/1000);
const sensitive=new Set(['private','credential','credentials','secret','secrets','storage','runtime','vendor','node_modules','.git','.local','.ssh','auth.json','.npmrc','.netrc','id_rsa','id_ed25519']);
export function safeRelative(rel){
  if(typeof rel!=='string'||rel.length>240||!/^[A-Za-z0-9_./@+ -]+$/.test(rel)||path.isAbsolute(rel))return false;
  if(/(?:^|\/)server\/config\/local(?:\/|$)/i.test(rel))return false;
  return rel.split('/').every(x=>['.env.example','.env.template','.env.sample'].includes(x)||
    (x&&x!=='.'&&x!=='..'&&!sensitive.has(x.toLowerCase())&&!/^(?:.*\.(?:key|pem|p12|pfx|kdbx)|\.env(?:\..*)?|(?:credentials?|secrets?|passwords?)(?:[._-].*)?)$/i.test(x)));
}
function checked(root,rel,allowState=false){
  if(!safeRelative(rel)&&!allowState)fail('R4_PATH_DENIED');
  if(typeof rel!=='string'||path.isAbsolute(rel)||rel.split('/').some(x=>!x||x==='.'||x==='..'))fail('R4_PATH_DENIED');
  let p=root;
  if(fs.realpathSync(root)!==root)fail('R4_PATH_DENIED');
  for(const c of rel.split('/')){
    p=path.join(p,c);const st=fs.lstatSync(p);
    if(st.isSymbolicLink())fail('R4_PATH_DENIED');
  }
  if(fs.realpathSync(p)!==p)fail('R4_PATH_DENIED');
  return p;
}
function bytes(root,rel,{max=maxFile,allowState=false}={}){
  const p=checked(root,rel,allowState),fd=fs.openSync(p,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0));
  try{
    const a=fs.fstatSync(fd);
    if(!a.isFile()||a.nlink!==1||a.size>max)fail('R4_FILE_UNREADABLE');
    const b=fs.readFileSync(fd),z=fs.fstatSync(fd),live=fs.lstatSync(p);
    if(b.length!==a.size||a.size!==z.size||a.mtimeMs!==z.mtimeMs||a.ino!==live.ino||a.dev!==live.dev||fs.realpathSync(p)!==p)fail('R4_INPUT_CHANGED');
    return {sha:digest(b),bytes:b,mode:a.mode&0o777};
  }finally{fs.closeSync(fd);}
}
function readJson(root,rel,opts){const f=bytes(root,rel,opts);return {...f,value:JSON.parse(f.bytes.toString('utf8'))};}
function fileState(root,rel){
  try{const f=bytes(root,rel);return {state:'present',sha:f.sha,mode:f.mode};}
  catch(e){return {state:e.code==='ENOENT'?'missing':'unknown',sha:null,mode:null};}
}
// Only compare these public template sources locally. Never expand the
// outbound path policy or the paths accepted by conflict resolution.
const localAuditSources=new Set([
  'pc/pages/policy/[type].vue',
  'platform/src/api/password-policy.ts','web/src/api/password-policy.ts',
  'platform/src/stubs/modules/peanut-ops/runtime/src/runtime.d.ts',
  'server/app/common/contract/storage/StorageCredentialResolver.php',
  'server/app/common/exception/storage/StorageProviderException.php',
  'server/app/common/infrastructure/runtime/FileCache.php',
  'server/app/common/infrastructure/runtime/OperationalLog.php',
  'server/app/common/value/runtime/RuntimeNamespace.php',
]);
export function auditRoot(root){
  const m=readJson(root,'.peanut/application-manifest.json'),l=readJson(root,'modules.lock');
  const version=m.value.template?.version,files=m.value.files;
  if(!isVersion(version)||!Array.isArray(files)||files.length>4096||!Array.isArray(l.value.modules)||l.value.modules.length>512)fail('R4_INVENTORY_INVALID');
  const host={inventory_total:files.length,app_owned:0,matched:0,modified:0,missing:0,unknown:0,rows:[],truncated:false,content_sha256:''};
  const content=[],counts=new Map(),classes=new Map(),deadline=Date.now()+30000;let budget=256*1024*1024;
  for(const f of files){
    if(!f||typeof f.path!=='string'||!['managed','generated-managed','app-owned'].includes(f.classification))fail('R4_INVENTORY_INVALID');
    counts.set(f.path,(counts.get(f.path)??0)+1);
    if(!classes.has(f.path))classes.set(f.path,new Set());
    classes.get(f.path).add(f.classification);
  }
  const duplicates=[...counts].filter(([,n])=>n>1);
  host.inventory_conflict_count=duplicates.length;
  host.inventory_conflicts=duplicates.filter(([p])=>safeRelative(p)&&!p.startsWith('.peanut/')).slice(0,128).map(([path,record_count])=>({path,record_count,classifications:[...classes.get(path)].sort()}));
  if(duplicates.length)host.truncated=true;
  for(const f of files){
    // Ambiguous ownership is itself an observed failure. Count all conflicting
    // inventory records as unknown, never choose one or hash that target.
    if(counts.get(f.path)>1){
      host.unknown++;content.push({path:f.path,classification:f.classification,state:'inventory_conflict'});continue;
    }
    const c=f.classification;
    if(c==='app-owned'){host.app_owned++;continue;}
    if(!['managed','generated-managed'].includes(c))fail('R4_INVENTORY_INVALID');
    const rel=f.path,allowed=safeRelative(rel)&&!rel.startsWith('.peanut/');
    let base=null,actual={state:'unknown',sha:null,mode:null},state='unknown';
    const localOnly=localAuditSources.has(rel);
    if((allowed||localOnly)&&budget>0&&Date.now()<deadline&&isDigest(f.baseline_sha256)&&f.baseline_path=== '.peanut/scaffold-baseline/'+version+'/files/'+rel){
      try{const b=bytes(root,f.baseline_path,{max:Math.min(budget,maxFile),allowState:localOnly});budget-=b.bytes.length;if(b.sha===f.baseline_sha256)base=b;}catch{}
      if(base){
        try{const a=bytes(root,rel,{max:Math.min(budget,maxFile),allowState:localOnly});budget-=a.bytes.length;actual={state:'present',sha:a.sha,mode:a.mode};}catch(e){actual={state:e.code==='ENOENT'?'missing':'unknown',sha:null,mode:null};}
        if(actual.state==='missing')state='missing';
        else if(actual.state==='present')state=actual.sha===base.sha&&actual.mode===(f.baseline_mode??base.mode)?'matched':'modified';
      }
    }
    host[state]++;
    content.push({path:rel,classification:c,baseline_sha256:base?.sha??null,baseline_mode:base?.mode??null,actual_sha256:actual.sha,actual_mode:actual.mode,state});
    if(state!=='matched'&&allowed){
      if(host.rows.length<256)host.rows.push({path:rel,classification:c,state,baseline_sha256:base?.sha??null,actual_sha256:actual.sha});
      else host.truncated=true;
    }else if(!allowed&&state!=='matched')host.truncated=true;
  }
  content.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  host.content_sha256=digest(canonical(content));
  const modules=[],keys=new Set();
  for(const e of l.value.modules){
    if(!isKey(e.key)||!isVersion(e.version)||keys.has(e.key))fail('R4_MODULE_LOCK_INVALID');keys.add(e.key);
    let dependency_state='unknown',dependencies=[];
    const row=e.trust?.compatibility?.modules?.find?.(x=>x.key===e.key&&x.version===e.version);
    if(Array.isArray(row?.dependencies)&&row.dependencies.length<=64&&row.dependencies.every(d=>isKey(d.module_key)&&typeof d.version==='string'&&/^[0-9A-Za-z .^~<>=|*,+_-]{1,120}$/.test(d.version))){
      dependency_state='observed';dependencies=row.dependencies.map(d=>({module_key:d.module_key,constraint:d.version}));
    }
    modules.push({key:e.key,version:e.version,dependency_state,dependencies});
  }
  return {manifest:m.value,manifest_sha256:m.sha,module_lock_sha256:l.sha,host,modules};
}
const coreWeb=['client','vue','ui-vue','nuxt','uniapp','testing'];
const versionOrNull=v=>isVersion(v)?v:null;
function fixedJson(root,rel){try{return readJson(root,rel,{allowState:true}).value;}catch{return null;}}
function declared(v){
  if(typeof v!=='string')return {declared_kind:'unknown',declared_constraint:null};
  if(/^(?:file:|link:|workspace:|path:)/i.test(v)||v.startsWith('.')||v.startsWith('/'))return {declared_kind:'local_reference',declared_constraint:null};
  return /^[0-9A-Za-z .^~<>=|*,+_-]{1,120}$/.test(v)?{declared_kind:'constraint',declared_constraint:v}:{declared_kind:'other',declared_constraint:null};
}
function packageLocation(root,rel,localRoots,subdir,kind){
  const p=path.join(root,rel);let real;
  try{
    // A broken link is not proof of a missing package.
    fs.lstatSync(p);real=fs.realpathSync(p);
    if(!fs.statSync(real).isDirectory())return {origin:'unknown'};
  }catch(e){
    if(e.code==='ENOENT'){
      try{if(!fs.lstatSync(p,{throwIfNoEntry:false}))return {origin:'missing'};}catch{}
    }
    return {origin:'unknown'};
  }
  for(const source of localRoots??[]){
    const expected=subdir?path.join(source,subdir):source;
    if(real===expected&&fs.realpathSync(source)===source)return {origin:'authorized_local_path',root:source,rel:subdir};
  }
  const relative=path.relative(root,real),parts=relative.split(path.sep);
  if(relative.startsWith('..')||path.isAbsolute(relative)||!parts.includes(kind)||parts.some(x=>['private','secrets','credentials','.local','.git','.ssh'].includes(x)))return {origin:'unknown'};
  return {origin:'installed_package',root,rel:relative};
}
// Read only the root importer emitted by pnpm 9. Do not guess from the
// package catalogue, declarations or installed node_modules.
function frontendLocks(root,client){
  const versions=new Map();
  let text;
  try{text=bytes(root,client+'/pnpm-lock.yaml').bytes.toString('utf8');}
  catch(e){
    if(e.code==='ENOENT'){
      const packages=fixedJson(root,client+'/package-lock.json')?.packages;
      for(const k of coreWeb){
        const name='@peanut-admin/'+k;
        versions.set(name,versionOrNull(packages?.['node_modules/'+name]?.version));
      }
    }
    return versions;
  }
  if(!/^lockfileVersion: ['"]9\.0['"]\r?$/m.test(text))return versions;
  let importers=false,rootImporter=false,deps=false,name=null;
  for(const line of text.split(/\r?\n/)){
    if(!line.trim()||line.trimStart().startsWith('#'))continue;
    if(!line.startsWith(' ')){importers=line==='importers:';rootImporter=deps=false;name=null;continue;}
    if(!importers)continue;
    if(/^  \S/.test(line)){rootImporter=line==='  .:';deps=false;name=null;continue;}
    if(!rootImporter)continue;
    if(/^    \S/.test(line)){deps=/^    (?:devDependencies|dependencies):$/.test(line);name=null;continue;}
    if(!deps)continue;
    if(/^      \S/.test(line)){
      name=/^      ['"](@peanut-admin\/[a-z-]+)['"]:$/.exec(line)?.[1];
      continue;
    }
    if(!name||!line.startsWith('        version: '))continue;
    const v=/^        version: (\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)(?:\(.*\))?$/.exec(line)?.[1];
    versions.set(name,versions.has(name)?null:versionOrNull(v));
  }
  return versions;
}
export function auditCore(root,coreRoots={}){
  const contract=fixedJson(root,'release-versions.json'),composer=fixedJson(root,'server/composer.json'),lock=fixedJson(root,'server/composer.lock');
  const installed=fixedJson(root,'server/vendor/composer/installed.json');
  const find=(d)=>{const a=Array.isArray(d)?d:d?.packages;return Array.isArray(a)?a.find(x=>x.name==='peanut-admin/core'):null;};
  const locked=find(lock),pkg=find(installed);
  const php=packageLocation(root,'server/vendor/peanut-admin/core',coreRoots['peanut-core-php'],'','vendor');
  const meta=php.root?fixedJson(php.root,(php.rel?php.rel+'/':'')+'composer.json'):null;
  let phpOrigin=php.origin;
  if(php.root&&meta?.name!=='peanut-admin/core')phpOrigin='unknown';
  if(phpOrigin==='installed_package'&&pkg?.dist?.type==='path')phpOrigin='local_copy';
  const reference=x=>x?.source?.reference??x?.dist?.reference??null;
  const phpVersion=phpOrigin==='authorized_local_path'?versionOrNull(meta?.version):['installed_package','local_copy'].includes(phpOrigin)?versionOrNull(pkg?.version??meta?.version):null;
  const rows=[{client:'php',package:'peanut-admin/core',...declared(composer?.require?.['peanut-admin/core']),contract_version:versionOrNull(contract?.core_php?.resolved_version??contract?.core_php),locked_version:versionOrNull(locked?.version),observed_version:phpVersion,origin:phpOrigin,reference_match:phpOrigin==='installed_package'&&reference(locked)&&reference(pkg)?reference(locked)===reference(pkg):null}];
  for(const client of ['web','platform','pc','uniapp']){
    const manifest=fixedJson(root,client+'/package.json');if(!manifest)continue;
    const deps={...manifest.devDependencies,...manifest.dependencies},locks=frontendLocks(root,client);
    for(const k of coreWeb){
      const pkgName='@peanut-admin/'+k;if(typeof deps[pkgName]!=='string')continue;
      const resolved=packageLocation(root,client+'/node_modules/'+pkgName,coreRoots['peanut-core-web'],'packages/'+k,'node_modules');
      const m=resolved.root?fixedJson(resolved.root,(resolved.rel?resolved.rel+'/':'')+'package.json'):null;
      const origin=resolved.root&&m?.name!==pkgName?'unknown':resolved.origin;
      rows.push({client,package:pkgName,...declared(deps[pkgName]),contract_version:versionOrNull(contract?.core_web?.packages?.[pkgName]?.version),locked_version:locks.get(pkgName)??null,observed_version:['installed_package','authorized_local_path'].includes(origin)?versionOrNull(m?.version):null,origin,reference_match:null});
    }
  }
  return rows;
}
function emptyNative(reason='none'){return {status:'not_run',target:null,plan_sha256:null,plan_file_sha256:null,automatic:0,preserved:0,conflicts:0,reason,actions:[],actions_truncated:false};}
function bound(dir,state,id){
  if(!/^binding_[a-f0-9]{32}$/.test(id??''))fail('R4_BINDING_REQUIRED');
  const l=readL0(dir,state),b=l.bindings[id],r=l.candidates.find(x=>x.candidate.root_id===b?.root_id);
  if(!b||!r)fail('R4_BINDING_UNKNOWN');
  const {root,identity}=admittedRoot(r,l.scopes);
  if(identity.kind!=='application')fail('R4_APP_REQUIRED');
  const coreRoots={};
  for(const c of l.candidates){
    if(!['peanut-core-php','peanut-core-web'].includes(c.candidate.slug)||c.candidate.kind!=='component')continue;
    try{const admitted=admittedRoot(c,l.scopes);if(admitted.identity.slug===c.candidate.slug){
      (coreRoots[c.candidate.slug]??=[]).push(admitted.root);
    }}catch{/* absent or replaced authorized source is unknown */}
  }
  return {root,identity,revision:b.revision,root_id:r.candidate.root_id,scope_id:r.scope_id,coreRoots};
}
function localEnv(php){
  const base=php?path.dirname(php)+':':'';
  return {PATH:base+'/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME,LANG:'C',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:''};
}
function git(root,args){
  const r=spawnSync('/usr/bin/git',['-C',root,...args],{encoding:'utf8',env:localEnv(),timeout:5000,maxBuffer:1048576});
  if(r.error||r.signal)fail('R4_GIT_UNAVAILABLE');return r;
}
export function checkIgnored(root){
  // Native plans may write only this pre-existing or ignored state directory.
  // An ignore rule does not authorize overwriting an already tracked file.
  const ignored=git(root,['check-ignore','-q','--','.peanut/upgrades/']);
  const probe=git(root,['check-ignore','-q','--','.peanut/upgrades/r4-plan-probe.json']),tracked=git(root,['ls-files','--','.peanut/upgrades/']);
  if(ignored.status!==0||probe.status!==0||tracked.status!==0||tracked.stdout.trim())fail('R4_PLAN_DIR_NOT_IGNORED');
  for(const rel of ['.peanut','.peanut/upgrades']){
    const p=path.join(root,rel);
    const st=fs.lstatSync(p,{throwIfNoEntry:false});
    if(st&&(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(p)!==p))fail('R4_PATH_DENIED');
  }
}
function targetInput(root,archiveSha,metadataSha,releasePins=null){
  if(!isDigest(archiveSha)||!isDigest(metadataSha))fail('R4_FIXED_INPUT_REQUIRED');
  const rel='.peanut/upgrades/template-packages/'+archiveSha;
  const meta=readJson(root,rel+'/template-package.json',{allowState:true,max:4*1024*1024});
  if(meta.sha!==metadataSha)fail('R4_INPUT_CHANGED');
  const d=meta.value;
  if(d.archive?.sha256!==archiveSha||!['peanut-scaffold-multi-tenant.tgz','peanut-scaffold-standalone.tgz'].includes(d.archive.name)||d.source?.repository!=='peanut-business/peanut-admin-code'||!isVersion(d.version)||!['standalone','multi-tenant'].includes(d.edition)||!['development','stable','prerelease'].includes(d.source.channel)||!/^[a-f0-9]{40}$/.test(d.source.commit??'')||!/^[a-f0-9]{40}$/.test(d.source.tree??''))fail('R4_FIXED_INPUT_INVALID');
  const archive=bytes(root,rel+'/'+d.archive.name,{allowState:true,max:64*1024*1024});
  if(archive.sha!==archiveSha||archive.bytes.length!==d.archive.bytes)fail('R4_INPUT_CHANGED');
  // A formal release may contain producer metadata whose original channel is
  // development. The published-release proof is a distinct native selection.
  if(releasePins&&(!isDigest(releasePins.candidate_lock_sha256)||releasePins.archive_sha256!==archiveSha||releasePins.metadata_sha256!==metadataSha||releasePins.ref!=='v'+d.version||releasePins.channel!==(d.version.includes('-')?'prerelease':'stable')))fail('R4_FIXED_INPUT_INVALID');
  return {target:{version:d.version,edition:d.edition,archive_sha256:archiveSha,metadata_sha256:metadataSha,source_commit:d.source.commit,source_tree:d.source.tree,channel:releasePins?.channel??d.source.channel},archive:path.join(root,rel,d.archive.name),metadata:path.join(root,rel,'template-package.json')};
}
function privateJson(dir,name,value){
  ensureDir(dir);const p=path.join(dir,name);
  if(fs.existsSync(p)){const s=fs.lstatSync(p);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||(s.mode&0o077)||s.uid!==process.getuid?.())fail('R4_STATE_UNSAFE');}
  const tmp=path.join(dir,'.r4-'+randomBytes(12).toString('hex'));let fd;
  try{fd=fs.openSync(tmp,'wx',0o600);fs.writeFileSync(fd,JSON.stringify(value)+'\n');fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(tmp,p);syncDirectory(dir);}
  finally{if(fd!==undefined)fs.closeSync(fd);if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
}
function readPrivate(dir,name){
  const p=path.join(dir,name);if(!fs.existsSync(p))return null;ensureDir(dir);
  const s=fs.lstatSync(p);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||(s.mode&0o077)||s.uid!==process.getuid?.()||s.size>2*1024*1024)fail('R4_STATE_UNSAFE');
  return JSON.parse(fs.readFileSync(p,'utf8'));
}
function syncDirectory(p){const fd=fs.openSync(p,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function sourcePathAllowed(rel,plan){
  if(rel==='.peanut/application-manifest.json')return true;
  if(typeof rel!=='string')return false;
  if(['server/config/local/peanut.php','server/config/peanut.local.php'].includes(rel))return false;
  if(rel.startsWith('.peanut/')){
    return [plan.identity?.from?.version,plan.identity?.to?.version].some(v=>{
      if(!isVersion(v))return false;
      const prefix='.peanut/scaffold-baseline/'+v+'/files/';
      if(!rel.startsWith(prefix))return false;
      const source=rel.slice(prefix.length);
      return !source.startsWith('.peanut/')&&sourcePathAllowed(source,plan);
    });
  }
  return safeRelative(rel)||localAuditSources.has(rel);
}
function sourceState(root,rel,plan){
  if(!sourcePathAllowed(rel,plan))fail('DEV_LOCAL_RECOVERY_PATH_DENIED');
  try{
    const f=bytes(root,rel,{allowState:true,max:32*1024*1024});
    return {present:true,sha256:f.sha,mode:f.mode};
  }catch(e){if(e.code==='ENOENT')return {present:false,sha256:null,mode:null};throw e;}
}
// The native recovery file uses path keys. This is local-only JSON, not the
// signed wire canonicalizer (which intentionally disallows path keys).
function sortedNativeJson(x){
  if(Array.isArray(x))return '['+x.map(sortedNativeJson).join(',')+']';
  if(x!==null&&typeof x==='object')return '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+sortedNativeJson(x[k])).join(',')+'}';
  return JSON.stringify(x);
}
function stateEqual(a,b){return a.present===b.present&&a.sha256===b.sha256&&a.mode===b.mode;}
const missingSource={present:false,sha256:null,mode:null};
function targetSource(sha,mode){return isDigest(sha)&&Number.isInteger(mode)?{present:true,sha256:sha,mode}:null;}

/** Read the existing native recovery manifest and seal the current source.
 * A partial apply can only be reconciled when each affected file is either
 * the native preimage or an exact planned afterimage. A changed application
 * manifest during a partial apply requires local reconciliation. */
export function sealDevRecovery(root,plan,sourceHead,{partial=false,restored=false,php}={}){
  if (partial && plan.execution_id) {
    const input = '.peanut/upgrades/plans/' + plan.candidate + '-' + plan.execution_id + '.json';
    // The bound engine checks the failed postimage. The Runner still seals
    // the actual tree and rejects unrelated Git changes and private paths.
    partial = inspectExecution(root, input, php, true) === 'legacy';
  }
  return recoveryFiles(root, plan, sourceHead, partial, restored, true).seal;
}
function recoveryFiles(root, plan, sourceHead, partial, restored, requireExclusiveTree) {
  if(!/^scaffold-[a-f0-9]{24}$/.test(plan?.candidate??'')||plan.candidate!=='scaffold-'+plan.plan_sha256?.replace(/^sha256:/,'').slice(0,24))fail('DEV_LOCAL_PLAN_MISMATCH');
  const id=plan.execution_id;
  if(id!==undefined&&(typeof id!=='string'||id.length!==37||!/^exec_[a-f0-9]{32}$/.test(id)))fail('DEV_LOCAL_PLAN_MISMATCH');
  const file='.peanut/upgrades/backups/'+plan.candidate+(id===undefined?'':'/'+id)+'/recovery.json';
  const f=readJson(root,file,{allowState:true,max:32*1024*1024}),r=f.value;
  if(r.protocol!=='peanut.scaffold-recovery.v2'||r.schema_version!==2||r.candidate!==plan.candidate||r.execution_id!==id||
    !r.files||Array.isArray(r.files)||r.pre_tree_sha256!=='sha256:'+digest(sortedNativeJson(r.files)))fail('DEV_LOCAL_RECOVERY_INVALID');
  const keys=Object.keys(r.files).sort();
  if(!keys.includes('.peanut/application-manifest.json')||keys.length>12000||!keys.every(rel=>sourcePathAllowed(rel,plan)))fail('DEV_LOCAL_RECOVERY_PATH_DENIED');
  if (requireExclusiveTree) {
    const git=nativeGitFacts(root,root,{strict:true,localChanges:true});
    if(git.head!==sourceHead||!Array.isArray(git.local_changed_paths)||git.local_changed_paths.some(rel=>!Object.hasOwn(r.files,rel)))fail('DEV_LOCAL_RECOVERY_GIT_CHANGED');
  }
  const expected=new Map();
  for(const action of partial ? plan.actions : []){
    const rel=action.path,base='.peanut/scaffold-baseline/'+plan.identity.to.version+'/files/'+rel;
    if(['create','replace','regenerate','rename'].includes(action.action))expected.set(rel,targetSource(action.application_sha256??action.target_sha256,action.mode));
    if(action.action==='rename-preserve'&&action.rename_preserve==='source')expected.set(rel,action.rename_from_current);
    if(action.action==='delete')expected.set(rel,missingSource);
    if(['rename','rename-preserve'].includes(action.action))expected.set(action.rename_from,missingSource);
    if(['create','replace','regenerate','rename','rename-preserve','preserve'].includes(action.action))expected.set(base,targetSource(action.target_sha256,0o644));
  }
  const rows=[];const deadline=Date.now()+45000;
  for(const rel of keys){
    if(Date.now()>deadline)fail('DEV_LOCAL_RECOVERY_LIMIT');
    const before=r.files[rel];
    if(!before||typeof before.present!=='boolean'||
      (before.present?(!isDigest(before.sha256)||!Number.isInteger(before.mode)||before.mode<0||before.mode>0o777||before.backup!=='files/'+rel):
        (before.sha256!==null||before.mode!==null||before.backup!==null)))fail('DEV_LOCAL_RECOVERY_INVALID');
    const actual=sourceState(root,rel,plan);
    const after=expected.get(rel);
    if(restored&&!stateEqual(actual,before))fail('DEV_LOCAL_RECOVERY_VERIFY_FAILED');
    if(partial&&!stateEqual(actual,before)&&(!after||!stateEqual(actual,after)))fail('DEV_LOCAL_RECOVERY_UNATTRIBUTED');
    rows.push({path:rel,state:actual});
  }
  const seal = {backup_sha256:f.sha,tree_sha256:digest(canonical(rows)),source_head:sourceHead,file_count:keys.length};
  return {seal, rows};
}

// Task acknowledgements expire. The local operation receipt and native
// journal remain authoritative for the exact source revision they verified.
function findVerifiedUpgrade(dir, task, state, head) {
  let found = null;
  for (const name of fs.readdirSync(dir)) {
    if (!/^dev-operation-task_[a-f0-9]{32}\.json$/.test(name)) continue;
    const op = readPrivate(dir, name);
    const source = op?.task;
    if (op?.phase !== 'source_verified' || source?.kind !== 'dev_apply_upgrade' ||
        source.source_head !== head || source.binding_id !== task.binding_id ||
        source.root_id !== task.root_id || source.binding_revision !== task.binding_revision ||
        op.identity?.runner_id !== state.runner_id || op.identity.installation_epoch !== state.installation_epoch) continue;
    if (found || name !== devOperationName(source.task_id) || !op.seal || !op.execution_receipt)
      fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
    found = op;
  }
  return found;
}

// A Git review may also contain unrelated individual files. Only a completed
// execution on the same binding can attest to the generated baseline.
export function verifiedGitUpgrade(task, dir, state, local, head) {
  const op = findVerifiedUpgrade(dir, task, state, head);
  if (!op) return null;
  const original = op.task;
  const prior = local.tasks[original.task_id];
  if (prior && (!prior.done || prior.rejected || prior.payload?.phase !== 'source_verified' ||
      canonical(prior.task) !== canonical(original) || prior.payload.execution_id !== original.execution_id ||
      prior.payload.plan_sha256 !== original.plan_sha256)) fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  const binding = bound(dir, state, task.binding_id);
  if (binding.revision !== task.binding_revision || binding.root_id !== task.root_id ||
      op.identity.task_id !== original.task_id || op.identity.execution_id !== original.execution_id ||
      op.identity.binding_id !== task.binding_id || op.identity.binding_revision !== task.binding_revision ||
      op.identity.root_id !== task.root_id || op.identity.plan_sha256 !== original.plan_sha256 ||
      original.channel !== 'stable' || original.environment !== 'development' || original.observe_only !== false ||
      !executionId(original.execution_id)) fail('DEV_LOCAL_BINDING_MISMATCH');
  const trust = readPrivate(dir, stateName(task.binding_id, 'trust'));
  const receipt = op.execution_receipt;
  const plan = sourcePlan(binding.root, receipt);
  const native = inspectSavedNativePlan(binding.root, receipt.plan_path);
  if (!trust || trust.revoked || trust.runner_id !== state.runner_id ||
      trust.installation_epoch !== state.installation_epoch || trust.root !== binding.root ||
      trust.root_id !== task.root_id || trust.scope_id !== binding.scope_id || trust.revision !== task.binding_revision ||
      trust.release_pins?.channel !== 'stable' || trust.release_pins.ref !== original.ref ||
      native.source_channel !== 'stable' || native.plan_sha256 !== original.plan_sha256 ||
      native.archive_sha256 !== trust.target.archive_sha256 || native.metadata_sha256 !== trust.target.metadata_sha256 ||
      plan.execution_id !== original.execution_id || inspectSavedNativeJournal(binding.root, receipt.plan_path).journal_state !== 'verified')
    fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  const snapshot = recoveryFiles(binding.root, plan, head, false, false, false);
  if (canonical(snapshot.seal) !== canonical(op.seal)) fail('DEV_LOCAL_RECOVERY_UNATTRIBUTED');
  return new Map(snapshot.rows.map(row => [row.path, row.state]));
}
function devOperationName(id){
  if(!/^task_[a-f0-9]{32}$/.test(id??''))fail('DEV_LOCAL_TASK_DENIED');
  return 'dev-operation-'+id+'.json';
}
function devLock(root){
  checkIgnored(root);
  const parent=checked(root,'.peanut/upgrades',true);
  if(!fs.lstatSync(parent).isDirectory())fail('DEV_LOCAL_PLAN_MISMATCH');
  return path.join(parent,'dev-local-active.json');
}
function readDevLock(root){
  const p=devLock(root);
  if(!fs.existsSync(p))return null;
  const st=fs.lstatSync(p);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||(st.mode&0o077)!==0||st.uid!==process.getuid?.()||st.size>4096)fail('DEV_LOCAL_OPERATION_FROZEN');
  return readJson(root,'.peanut/upgrades/dev-local-active.json',{allowState:true,max:4096}).value;
}
function acquireDevLock(root,identity){
  const p=devLock(root);let fd;
  try{fd=fs.openSync(p,'wx',0o600);fs.writeFileSync(fd,canonical(identity)+'\n');fs.fsyncSync(fd);}
  catch(e){if(e.code==='EEXIST')fail('DEV_LOCAL_OPERATION_FROZEN');throw e;}
  finally{if(fd!==undefined)fs.closeSync(fd);}
  syncDirectory(path.dirname(p));
}
function releaseDevLock(root,identity){
  if(canonical(readDevLock(root))!==canonical(identity))fail('DEV_LOCAL_OPERATION_FROZEN');
  const p=devLock(root);fs.unlinkSync(p);syncDirectory(path.dirname(p));
}
/** Local maintenance entry; shares the physical-root guard with signed writes. */
export async function psmLocalServices(opts,dir,state){
  const id=opts['--binding'],b=bound(dir,state,id),l=readL0(dir,state);
  const record=l.candidates.find(x=>x.candidate.root_id===b.root_id);
  developmentWorkspace(record,l.scopes);
  const registry=readJson(b.root,'resources/project-resources.json').value;
  if(registry.project_id!==b.identity.slug)fail('PSM_TARGET_UNVERIFIED');
  const backup=opts['--backup-dir'],resource=opts['--database-resource'];
  if(backup!==undefined){
    if(opts['--restart']===true||!path.isAbsolute(backup)||fs.realpathSync(backup)!==backup||
      !/^[-a-zA-Z0-9_.]{1,128}$/.test(resource??''))fail('ARGUMENT_INVALID');
  }else if(resource!==undefined)fail('ARGUMENT_INVALID');
  if(opts['--restart']!==true&&backup===undefined)return withPsm(async call=>({status:'observed',services:publicPsmRows(await psmInventory(call,b.root,registry))}));
  guardTarget(b);
  if(readDevLock(b.root))fail('DEV_LOCAL_OPERATION_FROZEN');
  const identity={kind:backup?'psm_local_backup':'psm_local_restart',task_id:'task_'+randomBytes(16).toString('hex'),runner_id:state.runner_id,
    installation_epoch:state.installation_epoch,root_id:b.root_id,binding_id:id,binding_revision:b.revision};
  const name=devOperationName(identity.task_id);
  acquireDevLock(b.root,identity);
  let started=false,result;
  const stages={};
  try{
    result=await withPsm(call=>psmMaintenance(call,b.root,registry,async assertStopped=>{
      if(!backup)return;
      // A failed read-only export is not an uncertain application mutation.
      try{await assertStopped();const result=pairedDevelopmentBackup(b.root,backup,resource);await assertStopped();return result;}
      catch{return {status:'backup_failed'};}
    },{onStage:(phase,services)=>{
      stages[phase]=services;
      privateJson(dir,name,{identity,phase,stages});
      started=true;
    }}));
    privateJson(dir,name,{identity,phase:result.status,stages,services:result.services,...(result.value?{backup:result.value}:{})});
  }catch(e){
    if(!started)releaseDevLock(b.root,identity);
    throw e;
  }
  if(['restarted','restored_after_failure'].includes(result.status))releaseDevLock(b.root,identity);
  if(backup&&result.status==='restarted')return {status:result.value?.status==='snapshot_verified'?'backup_verified':'backup_failed',
    services:result.services,backup:result.value};
  return result;
}
function gitDeliveryContext(task,dir,state,enabled){
  if(!enabled||task.kind!=='dev_git_delivery'||task.observe_only!==false||task.environment!=='development')fail('DEV_LOCAL_TASK_DENIED');
  const l=readL0(dir,state),binding=l.bindings[task.binding_id],record=l.candidates.find(x=>x.candidate.root_id===task.root_id);
  if(!binding||!record||binding.revision!==task.binding_revision||binding.root_id!==task.root_id)fail('DEV_LOCAL_BINDING_MISMATCH');
  const {root}=developmentWorkspace(record,l.scopes),scope=l.scopes.find(x=>x.scope_id===record.scope_id);
  if(scope?.git_delivery!==true)fail('DEV_LOCAL_SCOPE_REQUIRED');
  return {root,scope,l};
}
const adoptionResult=(task,phase,backup=null,servicesRestored=false)=>({phase,plan_sha256:task.plan_sha256,
  change_count:task.change_count,backup_sha256:backup,services_restored:servicesRestored});
function preparedNative(root,config,confirm,backup){
  const maintenance = config.release_maintenance === true;
  if (maintenance && confirm) verifyDevelopmentBackup(backup,config.backup_dir,config.database_resource);
  const cli=fileURLToPath(new URL('../../bin/peanut.js',import.meta.url));
  const args=[cli,'module','reconcile','--release-locked','--prepared-release',
    maintenance ? '--release-maintenance' : '--development-prepared',
    ...(maintenance && confirm ? ['--maintenance-backup',path.join(backup.output,'receipt.json')] : []),
    ...(confirm?['--confirm-development-plan',confirm]:['--plan-only']),'--root',root];
  const result=spawnSync(process.execPath,args,{cwd:root,encoding:'utf8',timeout:180000,maxBuffer:16*1024*1024,
    env:{...localEnv(),PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      PEANUT_DEPLOYMENT_TARGET:'local-development',PEANUT_DATABASE_CONSUMER:'host',PEANUT_DATABASE_RESOURCE_ID:config.database_resource}});
  if(result.error||result.signal||result.status!==0)fail('DEV_LOCAL_PLAN_MISMATCH');
  let v;try{v=JSON.parse(result.stdout);}catch{fail('DEV_LOCAL_PLAN_MISMATCH');}
  if(v?.development_prepared!==true||!isDigest(v.development_plan_sha256)||!Number.isInteger(v.change_count))fail('DEV_LOCAL_PLAN_MISMATCH');
  if (!confirm && (v.release_maintenance === true) !== maintenance) fail('DEV_LOCAL_PLAN_MISMATCH');
  if(confirm?(v.status!=='adopted'||v.development_plan_sha256!==confirm):v.readonly!==true||v.may_apply!==true)fail('DEV_LOCAL_PLAN_MISMATCH');
  return v;
}
function preparedContext(task,dir,state,enabled){
  if(!enabled||state.state!=='active'||task.kind!=='dev_adopt_prepared'||task.observe_only!==false||
    task.environment!=='development'||task.expires_at<now())fail('DEV_LOCAL_TASK_DENIED');
  const b=bound(dir,state,task.binding_id),l=readL0(dir,state);
  const record=l.candidates.find(x=>x.candidate.root_id===task.root_id);
  if(!record||b.root_id!==task.root_id||b.revision!==task.binding_revision)fail('DEV_LOCAL_BINDING_MISMATCH');
  developmentWorkspace(record,l.scopes);guardTarget(b);
  const scope=l.scopes.find(x=>x.scope_id===b.scope_id),config=scope?.prepared_adoption;
  if(!config||!path.isAbsolute(config.backup_dir)||!/^[-a-zA-Z0-9_.]{1,128}$/.test(config.database_resource??''))fail('DEV_LOCAL_SCOPE_REQUIRED');
  const saved=readPrivate(dir,stateName(task.binding_id,'analysis')),report=saved?.report;
  const plan=report?.instances?.length===1?report.instances[0].development_adoption:null;
  if(saved?.runner_id!==state.runner_id||saved.installation_epoch!==state.installation_epoch||saved.root_id!==b.root_id||
    report.binding_id!==task.binding_id||report.binding_revision!==b.revision||report.report_id!==task.report_id||
    report.observed_at<now()-600||report.observed_at>now()+300||plan?.status!=='review_required'||
    plan.plan_sha256!==task.plan_sha256||plan.change_count!==task.change_count)fail('DEV_LOCAL_REPORT_MISSING');
  const registry=readJson(b.root,'resources/project-resources.json').value;
  if(registry.project_id!==b.identity.slug)fail('DEV_LOCAL_TARGET_DENIED');
  const checkSource=()=>{
    const g=nativeGitFacts(b.root,b.root,{strict:true});
    const audit=auditRoot(b.root);
    if(g.branch!=='dev'||g.head!==task.source_head||g.dirty!==false||
      audit.manifest_sha256!==report.manifest_sha256||audit.module_lock_sha256!==report.module_lock_sha256||
      audit.host.content_sha256!==report.host.content_sha256)fail('DEV_LOCAL_SOURCE_CHANGED');
  };
  const checkPlan=()=>{
    checkSource();
    const v=preparedNative(b.root,config);
    if(v.development_plan_sha256!==task.plan_sha256||v.change_count!==task.change_count)fail('DEV_LOCAL_PLAN_MISMATCH');
    if (config.release_maintenance) {
      const pending = Object.hasOwn(v, 'pending_migrations') ? v.pending_migrations : v.packages.flatMap(pkg => pkg.application_migrations
        .filter(row => row.disposition === 'pending')
        .map(row => row.module_key + '@' + row.migration_key));
      if (canonical(pending) !== canonical(plan.pending_migrations ?? [])) fail('DEV_LOCAL_PLAN_MISMATCH');
    }
  };
  return {b,config,registry,checkPlan,checkSource};
}
export function recordPreparedVerification(op,adopted){
  if(op.entered!==true||op.native_verified!==false||adopted.status!=='adopted'||
    adopted.development_plan_sha256!==op.task.plan_sha256||adopted.change_count!==op.task.change_count||
    !isDigest(adopted.verified_plan_sha256)||!isDigest(op.backup?.receipt_sha256)||
    op.backup.source_head!==op.task.source_head)fail('DEV_LOCAL_PLAN_MISMATCH');
  op.native_verified_plan_sha256=adopted.verified_plan_sha256;
  op.native_verified=true;
  op.phase='native_verified';
}
export async function devAdoptPrepared(task,dir,state,{enabled=false}={}){
  const {b,config,registry,checkPlan,checkSource}=preparedContext(task,dir,state,enabled),name=devOperationName(task.task_id);
  if(readPrivate(dir,name)||readDevLock(b.root))fail('DEV_LOCAL_OPERATION_FROZEN');
  checkPlan();
  const identity={kind:task.kind,task_id:task.task_id,runner_id:state.runner_id,installation_epoch:state.installation_epoch,
    binding_id:task.binding_id,binding_revision:task.binding_revision,root_id:task.root_id,plan_sha256:task.plan_sha256};
  const op={identity,task,phase:'prepared',stages:{},source_audit:auditRoot(b.root).host.content_sha256,entered:false,native_verified:false};
  acquireDevLock(b.root,identity);
  try{privateJson(dir,name,op);}catch(e){releaseDevLock(b.root,identity);throw e;}

  let result=adoptionResult(task,'outcome_unknown'),backup=null,entered=false,started=false;
  try{
    checkBackupAccess(b.root,config.database_resource);
    const maintenance=await withPsm(call=>psmMaintenance(call,b.root,registry,async assertStopped=>{
      try{
        checkPlan();
        backup=pairedDevelopmentBackup(b.root,config.backup_dir,config.database_resource);
        op.backup=backup;privateJson(dir,name,op);
        verifyDevelopmentBackup(backup,config.backup_dir,config.database_resource);
        await assertStopped();checkPlan();await assertStopped();
        if(task.expires_at<now())fail('DEV_LOCAL_TASK_DENIED');
      }catch{return 'blocked_no_change';}
      // From this point failure must retain the original maintenance window.
      op.phase='executing';op.entered=true;privateJson(dir,name,op);entered=true;
      const adopted=preparedNative(b.root,config,task.plan_sha256,backup);
      if(adopted.change_count!==task.change_count)fail('DEV_LOCAL_PLAN_MISMATCH');
      // Persist the locked postcondition before the independent read. Recovery
      // still rechecks the source, backup and native plan before any restart.
      if(Object.hasOwn(adopted,'verified_plan_sha256')){
        recordPreparedVerification(op,adopted);
        privateJson(dir,name,op);
      }
      checkSource();
      const after=preparedNative(b.root,config);
      if(after.change_count!==0)fail('DEV_LOCAL_PLAN_MISMATCH');
      if(op.native_verified){
        verifyPreparedRecoveryPlan(op,after);
      }else{
        // Earlier Scaffold releases expose the postcondition only via plan-only.
        recordPreparedVerification(op,{...adopted,verified_plan_sha256:after.development_plan_sha256});
        privateJson(dir,name,op);
      }
      return 'adopted';
    },{onStage:(phase,services,localTargets)=>{
      op.stages[phase]=services;
      if(phase==='prepared')op.original_services=localTargets;
      op.phase=phase;privateJson(dir,name,op);started=true;
    }}));
    const restored=['restarted','restored_after_failure'].includes(maintenance.status);
    if(restored&&maintenance.value==='adopted')result=adoptionResult(task,'adopted',backup.receipt_sha256,true);
    else if(restored&&!entered)result=adoptionResult(task,'blocked_no_change',backup?.receipt_sha256??null,true);
    else result=adoptionResult(task,'maintenance_required',backup?.receipt_sha256??null,false);
  }catch{
    if(!started&&!entered)result=adoptionResult(task,'blocked_no_change');
  }
  // One recovery attempt within the current signed request, before its
  // terminal receipt. Never repeat the migration or reopen a settled task.
  if(started && !result.services_restored && task.expires_at>=now() &&
    (!op.entered || op.native_verified)){
    try{
      const recovery=preparedRestoreContext(task.task_id,task.binding_id,op,dir,state);
      if(task.expires_at<now())fail('DEV_LOCAL_TASK_DENIED');
      await recovery.restore();
      result=recovery.result;
    }catch{
      result=adoptionResult(task,'maintenance_required',backup?.receipt_sha256??null,false);
    }
  }
  privateJson(dir,name,{...op,phase:result.phase,result});
  if(['adopted','blocked_no_change'].includes(result.phase))releaseDevLock(b.root,identity);
  return result;
}
export function devAdoptPreparedOutcome(task,dir,state){
  try{
    const b=bound(dir,state,task.binding_id),op=readPrivate(dir,devOperationName(task.task_id)),lock=readDevLock(b.root);
    if(b.root_id!==task.root_id||b.revision!==task.binding_revision)return adoptionResult(task,'outcome_unknown');
    if(!op)return lock?.task_id===task.task_id?adoptionResult(task,'outcome_unknown'):adoptionResult(task,'blocked_no_change');
    if(op.identity?.runner_id!==state.runner_id||op.identity?.installation_epoch!==state.installation_epoch||
      canonical(op.task)!==canonical(task))return adoptionResult(task,'outcome_unknown');
    if(op.result){
      if(['adopted','blocked_no_change'].includes(op.result.phase)&&canonical(lock)===canonical(op.identity))releaseDevLock(b.root,op.identity);
      return op.result;
    }
    return adoptionResult(task,'outcome_unknown',op.backup?.receipt_sha256??null);
  }catch{return adoptionResult(task,'outcome_unknown');}
}
// The native digest binds the database identity, registry, source inputs
// and installation plan. Zero changes alone cannot establish that identity.
export function verifyPreparedRecoveryPlan(op,native){
  if(!isDigest(native?.development_plan_sha256)||!Number.isInteger(native?.change_count)||
    (op.native_verified===true ? op.entered!==true||!isDigest(op.native_verified_plan_sha256)||
      native.development_plan_sha256!==op.native_verified_plan_sha256||native.change_count!==0||
      !isDigest(op.backup?.receipt_sha256)||op.backup?.source_head!==op.task?.source_head :
      op.native_verified!==false||op.entered!==false||native.development_plan_sha256!==op.task?.plan_sha256||
      native.change_count!==op.task?.change_count))fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  return native.development_plan_sha256;
}
function preparedRestoreContext(id,bindingId,op,dir,state){
  const identity=op?.identity,task=op?.task;
  const b=bound(dir,state,bindingId),l=readL0(dir,state);
  if(state?.state!=='active'||identity?.kind!=='dev_adopt_prepared'||identity.task_id!==id||
    identity.binding_id!==bindingId||identity.root_id!==b.root_id||identity.binding_revision!==b.revision||
    identity.runner_id!==state.runner_id||identity.installation_epoch!==state.installation_epoch||
    task?.plan_sha256!==identity.plan_sha256||task.task_id!==id||
    canonical(readDevLock(b.root))!==canonical(identity)||
    !Array.isArray(op.original_services)||typeof op.entered!=='boolean'||typeof op.native_verified!=='boolean')
    fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  const record=l.candidates.find(x=>x.candidate.root_id===b.root_id);
  developmentWorkspace(record,l.scopes);guardTarget(b);
  const config=l.scopes.find(x=>x.scope_id===b.scope_id)?.prepared_adoption;
  if(!config||!/^[-a-zA-Z0-9_.]{1,128}$/.test(config.database_resource??''))fail('DEV_LOCAL_SCOPE_REQUIRED');
  const registry=readJson(b.root,'resources/project-resources.json').value;
  if(registry.project_id!==b.identity.slug||op.entered&&!op.native_verified)fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  const check=()=>{
    const git=nativeGitFacts(b.root,b.root,{strict:true});
    if(git.branch!=='dev'||git.head!==task.source_head||git.dirty!==false||
      auditRoot(b.root).host.content_sha256!==op.source_audit)fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
    const native=preparedNative(b.root,config);
    return verifyPreparedRecoveryPlan(op,native);
  };
  const verifiedPlan=check();
  if(op.native_verified)verifyDevelopmentBackup(op.backup,config.backup_dir,config.database_resource);
  const result=adoptionResult(task,op.native_verified?'adopted':'blocked_no_change',op.backup?.receipt_sha256??null,true);
  const restore=async()=>{
    await withPsm(call=>psmRestoreOriginal(call,b.root,registry,op.original_services));
    if(check()!==verifiedPlan)fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  };
  return {identity,b,l,registry,verifiedPlan,result,restore};
}

// Finish only an interrupted, still authorized operation. A returned failure
// belongs to reconciliation, and an uncertain migration must remain stopped.
export async function resumePreparedServices(task,dir,state,allowed){
  const name=devOperationName(task.task_id);
  const op=readPrivate(dir,name);
  if(!op||op.result||op.reconciliation||!op.original_services?.length||
    op.entered&&!op.native_verified)return;
  if(!allowed||task.expires_at<now()||canonical(task)!==canonical(op.task))return;
  const {b,identity,result,restore}=preparedRestoreContext(task.task_id,task.binding_id,op,dir,state);
  await restore();
  privateJson(dir,name,{...op,phase:result.phase,result});
  releaseDevLock(b.root,identity);
}

export async function reconcilePreparedAdoption(opts,dir,state,send=sendTaskAck){
  const id=opts['--task'],bindingId=opts['--binding'],name=devOperationName(id);
  const op=readPrivate(dir,name);
  const {identity,b,l,registry,verifiedPlan,result,restore}=preparedRestoreContext(id,bindingId,op,dir,state);
  const confirmation=digest(canonical({identity,verifiedPlan,result,original_services:op.original_services}));
  if(opts['--check']===true){
    const services=await withPsm(call=>psmRestoreOriginal(call,b.root,registry,op.original_services,{checkOnly:true}));
    return {task_id:id,phase:result.phase,confirmation_sha256:confirmation,services:services.services};
  }
  if(opts['--confirm-plan-sha256']!==confirmation)fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  const pending=op.reconciliation??{result,confirmation,request_id:randomBytes(16).toString('hex')};
  if(canonical(pending.result)!==canonical(result)||pending.confirmation!==confirmation)fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  privateJson(dir,name,{...op,reconciliation:pending});
  await restore();
  const payload={task_id:id,outcome:'dev_adoption_complete',adoption:{...result,reconciliation:true}};
  const ack=await send(state,'task-ack',payload,pending.request_id);
  if(ack.task_id!==id||ack.state!=='dev_adoption_complete')fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  privateJson(dir,name,{...op,original_result:op.original_result??op.result??null,phase:result.phase,result:payload.adoption,reconciliation:pending});
  if(l.tasks[id]){l.tasks[id]={...l.tasks[id],kind:'ack',payload,request_id:pending.request_id,done:true};delete l.tasks[id].rejected;writeL0(dir,l);}
  releaseDevLock(b.root,identity);
  return {task_id:id,phase:result.phase,services_restored:true};
}
const gitDeliveryFallback=(task,code='DEV_GIT_OUTCOME_UNKNOWN',phase='outcome_unknown')=>({action:task.intent.action,phase,source_head:task.intent.head,code});
export function devGitDelivery(task,dir,state,{enabled=false}={}){
  const {root,scope,l}=gitDeliveryContext(task,dir,state,enabled),name=devOperationName(task.task_id),intent=task.intent;
  if(readPrivate(dir,name)||readDevLock(root))fail('DEV_LOCAL_OPERATION_FROZEN');
  const prior=l.tasks[intent.original_task_id],proof=prior?.payload?.review;
  if(intent.action==='commit'&&(!prior?.done||prior.rejected||prior.git_review_binding!==task.binding_id||prior.git_review_revision!==task.binding_revision||proof?.head!==intent.head||proof.review_sha256!==intent.review_sha256||intent.paths.some(p=>!proof.changes.some(c=>c.path===p))))return gitDeliveryFallback(task,'DEV_GIT_REVIEW_CHANGED','blocked_no_change');
  if(['sync','push'].includes(intent.action)&&(!prior?.done||prior.rejected||prior.task?.binding_id!==task.binding_id||prior.task?.binding_revision!==task.binding_revision||prior.payload?.git_delivery?.phase!=='fetched'||prior.payload.git_delivery.head!==intent.head||prior.payload.git_delivery.remote_head!==intent.remote_head))return gitDeliveryFallback(task,'DEV_GIT_REMOTE_CHANGED','blocked_no_change');
  const identity={kind:task.kind,task_id:task.task_id,runner_id:state.runner_id,installation_epoch:state.installation_epoch,root_id:task.root_id,binding_id:task.binding_id,binding_revision:task.binding_revision,source_head:intent.head,action:intent.action};
  privateJson(dir,name,{identity,phase:'prepared'});
  acquireDevLock(root,identity);
  privateJson(dir,name,{identity,phase:'executing'});
  const result=nativeGitDelivery(root,intent,scope.git_origin,head => verifiedGitUpgrade(task,dir,state,l,head));
  privateJson(dir,name,{identity,phase:result.phase,result});
  if(!['staged_pending','outcome_unknown'].includes(result.phase))releaseDevLock(root,identity);
  return result;
}
export function devGitDeliveryOutcome(task,dir,state){
  try{
    // Receipt recovery must work even after the write grant is disabled.
    const l=readL0(dir,state),binding=l.bindings[task.binding_id],record=l.candidates.find(x=>x.candidate.root_id===task.root_id);
    if(!binding||!record||binding.revision!==task.binding_revision||binding.root_id!==task.root_id)return gitDeliveryFallback(task);
    const {root}=admittedRoot(record,l.scopes),name=devOperationName(task.task_id),op=readPrivate(dir,name),lock=readDevLock(root);
    if(!op)return lock?.task_id===task.task_id?gitDeliveryFallback(task):gitDeliveryFallback(task,'DEV_GIT_NOT_STARTED','blocked_no_change');
    if(op.identity?.task_id!==task.task_id||op.identity?.runner_id!==state.runner_id||op.identity?.installation_epoch!==state.installation_epoch||op.identity?.root_id!==task.root_id||op.identity?.binding_revision!==task.binding_revision)return gitDeliveryFallback(task);
    if(op.result){
      if(!['staged_pending','outcome_unknown'].includes(op.result.phase)&&lock&&canonical(lock)===canonical(op.identity))releaseDevLock(root,op.identity);
      return op.result;
    }
    if(op.phase==='prepared'&&!lock)return gitDeliveryFallback(task,'DEV_GIT_NOT_STARTED','blocked_no_change');
  }catch{}
  return gitDeliveryFallback(task);
}
// Local operator only: accept the clean dev state after investigating a
// failed/uncertain Git action. Never replay it or claim it succeeded.
export async function reconcileGitDelivery(opts,dir,state,send=sendTaskAck){
  const id=opts['--task'],bindingId=opts['--binding'],name=devOperationName(id);
  const op=readPrivate(dir,name),identity=op?.identity;
  const l=readL0(dir,state),binding=l.bindings[bindingId],record=l.candidates.find(x=>x.candidate.root_id===binding?.root_id);
  if(!identity||state?.state!=='active'||identity.kind!=='dev_git_delivery'||identity.task_id!==id||identity.binding_id!==bindingId||
     identity.runner_id!==state.runner_id||identity.installation_epoch!==state.installation_epoch||!binding||!record||
     identity.root_id!==binding.root_id||identity.binding_revision!==binding.revision)fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  const {root}=developmentWorkspace(record,l.scopes),lock=readDevLock(root);
  if(op.phase==='locally_reconciled'&&!lock)return {task_id:id,phase:op.phase,head:op.result.head};
  if(!['staged_pending','outcome_unknown','executing','locally_reconciled'].includes(op.phase)||canonical(lock)!==canonical(identity))fail('DEV_LOCAL_OPERATION_FROZEN');
  const fact=()=>nativeGitFacts(root,root,{strict:true});
  const current=fact();
  const pendingHead = op.reconciliation?.result?.head;
  if (opts['--check'] === true && pendingHead && (current.head !== pendingHead || current.dirty !== false)) {
    return {task_id:id,action:identity.action,head:current.head??null,clean:current.dirty===false,
      may_reconcile:false,required_head:pendingHead};
  }
  if(current.dirty!==false||!current.head)fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  if(opts['--check']===true)return {task_id:id,action:identity.action,head:current.head,clean:true,may_reconcile:true};
  if(opts['--confirm-head']!==current.head)fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  const result={action:identity.action,phase:'locally_reconciled',source_head:identity.source_head,head:current.head};
  const pending=op.reconciliation??{result,request_id:randomBytes(16).toString('hex')};
  if(canonical(pending.result)!==canonical(result))fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  privateJson(dir,name,{...op,reconciliation:pending});
  const payload={task_id:id,outcome:'git_delivery_complete',git_delivery:result};
  const ack=await send(state,'task-ack',payload,pending.request_id);
  if(ack.task_id!==id||ack.state!=='git_delivery_complete')fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  const after=fact();if(after.head!==current.head||after.dirty!==false)fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  privateJson(dir,name,{...op,original_result:op.original_result??op.result??null,phase:result.phase,result,reconciliation:pending});
  if(l.tasks[id]){l.tasks[id]={...l.tasks[id],kind:'ack',payload,request_id:pending.request_id,done:true};delete l.tasks[id].rejected;writeL0(dir,l);}
  releaseDevLock(root,identity);
  return {task_id:id,phase:result.phase,head:result.head};
}
function sourcePlan(root,receipt){
  if(!/^\.peanut\/upgrades\/plans\/[A-Za-z0-9_-]+\.json$/.test(receipt?.plan_path??''))fail('DEV_LOCAL_PLAN_MISMATCH');
  const f=readJson(root,receipt.plan_path,{allowState:true,max:32*1024*1024});
  if(f.sha!==receipt.report.native.plan_file_sha256||f.value.plan_sha256!=='sha256:'+receipt.report.native.plan_sha256)fail('DEV_LOCAL_PLAN_MISMATCH');
  return f.value;
}
export function devSourceBlocker(plan,before){
  // Do not admit a remote source apply when its recovery would need to
  // read/restore a protected local configuration or an unknown file class.
  if(plan.identity?.application_config?.['server/config/local/peanut.php']?.present)return 'protected_config';
  const paths=[];
  for(const action of plan.actions??[]){
    if(action.conflict===true)return 'plan_mismatch';
    paths.push(action.path);
    if(action.rename_from)paths.push(action.rename_from);
  }
  for(const row of before.manifest.files??[]){
    if(['managed','generated-managed'].includes(row.classification)&&row.baseline_path)paths.push(row.baseline_path);
  }
  if(paths.length>12000||paths.some(p=>!sourcePathAllowed(p,plan)))return 'recovery_path_denied';
  return null;
}
function checkRecoveryPaths(plan,before){
  const reason=devSourceBlocker(plan,before);
  if(reason)fail('DEV_LOCAL_'+reason.toUpperCase());
}
function runNativeSource(root,php,flag,planPath,extra=[]){
  const cli=fileURLToPath(new URL('../../bin/peanut.js',import.meta.url));
  const r=spawnSync(process.execPath,[...process.execArgv.filter(x=>x==='--use-system-ca'),cli,'upgrade','--path',root,flag,planPath,...extra],
    {cwd:root,env:localEnv(php),encoding:'utf8',timeout:180000,maxBuffer:32*1024*1024});
  let output=null;try{output=JSON.parse(r.stdout);}catch{}
  // Never return raw native output, paths, or exception text to the center.
  const known=typeof r.stderr==='string'?r.stderr.match(/^PEANUT_UPGRADE_NATIVE_FAILED: authorize: (SCAFFOLD_EXECUTION_GIT_REQUIRED|SCAFFOLD_EXECUTION_DIRTY|SCAFFOLD_EXECUTION_UNSETTLED|SCAFFOLD_EXECUTION_REPLAY|SCAFFOLD_EXECUTION_PLAN_MISMATCH)\s*$/):null;
  return {ended:!r.error&&!r.signal&&Number.isInteger(r.status),ok:r.status===0&&!r.error&&!r.signal,output,diagnostic:known?.[1]??'UNKNOWN'};
}
function devContext(task,dir,state,enabled){
  if(state?.state!=='active'||enabled!==true||task.observe_only!==false||task.environment!=='development'||task.channel!=='stable'||
    !/^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(task.ref??'')||
    !Number.isSafeInteger(task.expires_at)||task.expires_at<now())fail('DEV_LOCAL_TASK_DENIED');
  const b=bound(dir,state,task.binding_id),l=readL0(dir,state);
  const record=l.candidates.find(x=>x.candidate.root_id===task.root_id);
  if(!record||b.root_id!==task.root_id||b.revision!==task.binding_revision)fail('DEV_LOCAL_BINDING_MISMATCH');
  developmentWorkspace(record,l.scopes);guardTarget(b);
  const trust=readPrivate(dir,stateName(task.binding_id,'trust'));
  if(!trust||trust.revoked||trust.runner_id!==state.runner_id||trust.installation_epoch!==state.installation_epoch||
    trust.root!==b.root||trust.root_id!==b.root_id||trust.scope_id!==b.scope_id||trust.revision!==b.revision||
    trust.release_pins?.channel!=='stable'||trust.release_pins.ref!==task.ref||
    canonical(phpPin(trust.php.path))!==canonical(trust.php))fail('DEV_LOCAL_TRUST_TARGET_MISMATCH');
  return {b,l,record,trust};
}

/** Internal source-only consumer. Not a public command and not advertised by
 * r0.3. The signed task transport must durably claim the fixed intent before
 * calling this adapter. Native apply/verify/recover remain authoritative. */
export async function devSourceApply(task,dir,state,{enabled=false,managed=false}={}){
  if(task.kind!=='dev_apply_upgrade')fail('DEV_LOCAL_TASK_DENIED');
  if(!executionId(task.execution_id))fail('DEV_LOCAL_EXECUTION_BATCH_REQUIRED');
  const {b,l,record,trust}=devContext(task,dir,state,enabled),name=devOperationName(task.task_id);
  if(readPrivate(dir,name)||readDevLock(b.root))fail('DEV_LOCAL_OPERATION_FROZEN');
  const receipt=readPrivate(dir,stateName(task.binding_id,'receipt'));
  assertDevApplyReceipt(task,receipt,state,now());
  const qualify=()=>qualifyDevLocal({enabled,task,binding:l.bindings[task.binding_id],record,scopes:l.scopes,receipt});
  qualify();
  const checked=await r4Command('preflight-check',{'--binding':task.binding_id},dir,state);
  if(!checked.fresh_local_inputs||checked.report_id!==task.report_id||checked.native_status!=='ready')fail('DEV_LOCAL_PLAN_MISMATCH');
  let plan=sourcePlan(b.root,receipt);
  const before=auditRoot(b.root);
  checkRecoveryPaths(plan,before);
  const admission = inspectExecution(b.root,receipt.plan_path,trust.php.path);
  if(admission==='unsettled')fail('DEV_LOCAL_EXECUTION_UNSETTLED');
  if(admission!=='settled')fail('DEV_LOCAL_EXECUTION_BATCH_UNSUPPORTED');
  const identity={task_id:task.task_id,binding_id:task.binding_id,binding_revision:task.binding_revision,root_id:task.root_id,
    runner_id:state.runner_id,installation_epoch:state.installation_epoch,plan_sha256:task.plan_sha256,execution_id:task.execution_id};
  qualify();
  if(task.expires_at<now())fail('DEV_LOCAL_TASK_DENIED');
  acquireDevLock(b.root,identity);
  let op={identity,task,receipt,phase:'started',started_at:now()};
  privateJson(dir,name,op);
  let phase='outcome_unknown',seal=null;
  const apply = () => {
    const authorized=runNativeSource(b.root,trust.php.path,'--authorize-plan',receipt.plan_path,
      ['--execution-id',task.execution_id,'--confirm-plan-sha256','sha256:'+task.plan_sha256]);
    if(!authorized.ok){op={...op,native_authorization_diagnostic:authorized.diagnostic};try{process.stderr.write(JSON.stringify({task_id:task.task_id,kind:task.kind,code:authorized.diagnostic,mappedReason:'UNVERIFIED'})+'\n');}catch{}}
    if(!authorized.ok||authorized.output?.status!=='authorized'||authorized.output.execution_id!==task.execution_id||
      authorized.output.plan_sha256!=='sha256:'+task.plan_sha256)fail('DEV_LOCAL_EXECUTION_AUTHORIZATION_UNKNOWN');
    const executionPath='.peanut/upgrades/plans/'+plan.candidate+'-'+task.execution_id+'.json';
    if(path.resolve(b.root,authorized.output.plan_path)!==path.resolve(b.root,executionPath))fail('DEV_LOCAL_PLAN_MISMATCH');
    const native=inspectSavedNativePlan(b.root,executionPath);
    if(native.plan_sha256!==task.plan_sha256||native.archive_sha256!==trust.target.archive_sha256||
      native.metadata_sha256!==trust.target.metadata_sha256||native.source_channel!=='stable'||native.major_change!==false)fail('DEV_LOCAL_PLAN_MISMATCH');
    const executionReceipt={...receipt,plan_path:executionPath,report:{...receipt.report,native:{...receipt.report.native,plan_file_sha256:native.plan_file_sha256}}};
    plan=sourcePlan(b.root,executionReceipt);
    if(plan.execution_id!==task.execution_id||plan.execution_source_head!==task.source_head||
      inspectSavedNativeJournal(b.root,executionPath).journal_state!=='not_started')fail('DEV_LOCAL_PLAN_MISMATCH');
    op={...op,execution_receipt:executionReceipt};
    privateJson(dir,name,op);
    if(task.expires_at<now())fail('DEV_LOCAL_TASK_DENIED');
    qualify();
    const result=runNativeSource(b.root,trust.php.path,'--apply-plan',executionPath);
    const journal=inspectSavedNativeJournal(b.root,executionPath);
    if(result.ok&&result.output?.status==='verified'&&result.output?.verified?.candidate===plan.candidate&&journal.journal_state==='verified'){
      const after=auditRoot(b.root);
      if(after.manifest.template.version!==receipt.report.native.target.version||
        after.module_lock_sha256!==before.module_lock_sha256)fail('DEV_LOCAL_SOURCE_VERIFY_FAILED');
      seal=sealDevRecovery(b.root,plan,task.source_head);
      if (managed) privateJson(dir,name,{...op,phase:'source_verified',seal,maintenance:'maintenance_required'});
      phase='source_verified';
    }else if(result.ended&&journal.journal_state==='failed'){
      seal=sealDevRecovery(b.root,plan,task.source_head,{partial:true,php:trust.php.path});
      phase='source_partial';
    }
  };
  try {
    if (managed) {
      const config = l.scopes.find(scope=>scope.scope_id===b.scope_id)?.prepared_adoption;
      const registry = readJson(b.root,'resources/project-resources.json').value;
      const backend = registry.resources?.local_listeners?.filter(row=>
        row.working_directory==='server' && ['central-web-development','local-development'].includes(row.environment));
      const deployment = developmentCompose(registry);
      const database = deployment && backend?.length===0 ? deployment.database_resource_id :
        backend?.length===1 && !deployment ? backend[0].database : null;
      if (!config || registry.project_id!==b.identity.slug || !database || database!==config.database_resource) {
        phase = 'blocked_no_change';
      } else {
        phase = 'blocked_no_change';
        checkBackupAccess(b.root,config.database_resource);
        phase = 'outcome_unknown';
        const maintenance = await withPsm(call=>psmMaintenance(call,b.root,registry,async assertStopped=>{
          try {
            qualify();
            op.backup = pairedDevelopmentBackup(b.root,config.backup_dir,config.database_resource);
            verifyDevelopmentBackup(op.backup,config.backup_dir,config.database_resource);
            privateJson(dir,name,op);
            await assertStopped();
            qualify();
            if (task.expires_at < now()) fail('DEV_LOCAL_TASK_DENIED');
          } catch {
            return 'blocked_no_change';
          }
          apply();
          if (phase!=='source_verified') fail('DEV_LOCAL_SOURCE_VERIFY_FAILED');
          return phase;
        },{onStage:(stage,services,targets)=>{
          op.maintenance = stage;
          if (stage==='prepared') op.original_services = targets;
          privateJson(dir,name,op);
        }}));
        op.maintenance = maintenance.status;
        if (maintenance.status==='restarted' || maintenance.status==='restored_after_failure') {
          phase = maintenance.value ?? 'blocked_no_change';
        } else if (phase==='source_verified') {
          // The verified native journal and seal still allow a controlled rollback.
          try {
            await withPsm(call=>psmRestoreOriginal(call,b.root,registry,op.original_services));
            op.maintenance = 'restored';
          } catch {
            op.maintenance = 'maintenance_required';
          }
        }
      }
    } else {
      apply();
    }
  }catch{/* Unknown outcomes retain the original intent and physical-root guard. */}
  // A failed checkpoint after native verification must leave the durable
  // execution receipt available for service reconciliation on the next poll.
  if (managed && phase==='outcome_unknown' && seal && op.execution_receipt) return {pendingRestore:true};
  privateJson(dir,name,{...op,phase,seal,finished_at:now()});
  if (op.maintenance==='maintenance_required' && phase==='source_verified') return {pendingRestore:true};
  if(['source_verified','blocked_no_change'].includes(phase))releaseDevLock(b.root,identity);
  return {phase,plan_sha256:task.plan_sha256,source_verified:phase==='source_verified',runtime_verified:false,recovery_available:seal!==null};
}

/** Restore only the original native plan. A dirty worktree is acceptable only
 * when every current byte still matches the sealed outcome of that operation. */
export async function devSourceRecover(task,dir,state,{enabled=false,managed=false}={}){
  if(task.kind!=='dev_recover_upgrade')fail('DEV_LOCAL_TASK_DENIED');
  const {b,trust}=devContext(task,dir,state,enabled),name=devOperationName(task.original_task_id);
  const recoveryName=devOperationName(task.task_id),op=readPrivate(dir,name);
  if(readPrivate(dir,recoveryName)||!op||!['source_verified','source_partial'].includes(op.phase)||!op.seal||
    op.identity.runner_id!==state.runner_id||op.identity.installation_epoch!==state.installation_epoch||
    op.identity.task_id!==task.original_task_id||op.task.task_id!==task.original_task_id||
    op.task.root_id!==task.root_id||op.task.binding_id!==task.binding_id||op.task.binding_revision!==task.binding_revision||
    op.task.plan_sha256!==task.plan_sha256||op.task.source_head!==task.source_head||op.task.report_id!==task.report_id||op.task.ref!==task.ref||
    op.task.execution_id!==task.execution_id||(task.execution_id!==undefined&&(!executionId(task.execution_id)||!op.execution_receipt)))fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  if (managed && !op.original_services) fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  const receipt=op.execution_receipt??op.receipt,plan=sourcePlan(b.root,receipt),native=inspectSavedNativePlan(b.root,receipt.plan_path);
  if(plan.execution_id!==task.execution_id)fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  if(native.plan_sha256!==task.plan_sha256||native.source_channel!=='stable'||native.major_change!==false||
    native.archive_sha256!==trust.target.archive_sha256||native.metadata_sha256!==trust.target.metadata_sha256)fail('DEV_LOCAL_PLAN_MISMATCH');
  const journal=inspectSavedNativeJournal(b.root,receipt.plan_path);
  if(journal.journal_state!==(op.phase==='source_verified'?'verified':'failed'))fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  const verifySeal=()=>{if(canonical(sealDevRecovery(b.root,plan,task.source_head,{partial:op.phase==='source_partial',php:trust.php.path}))!==canonical(op.seal))fail('DEV_LOCAL_RECOVERY_UNATTRIBUTED');};
  verifySeal();
  const lock=readDevLock(b.root);
  if(op.phase==='source_partial'){
    if(canonical(lock)!==canonical(op.identity))fail('DEV_LOCAL_OPERATION_FROZEN');
  }else{
    if(lock)fail('DEV_LOCAL_OPERATION_FROZEN');
    acquireDevLock(b.root,op.identity);
  }
  const attempt={identity:op.identity,task,phase:'recovery_started',started_at:now(),original_services:op.original_services};
  privateJson(dir,recoveryName,attempt);
  let phase='outcome_unknown';
  const recover = () => {
    verifySeal();
    if(task.expires_at<now())fail('DEV_LOCAL_TASK_DENIED');
    const result=runNativeSource(b.root,trust.php.path,'--recover-plan',receipt.plan_path);
    if(result.ok&&result.output?.status==='recovered'&&result.output?.recovery?.status==='recovered'&&
      result.output?.recovery?.candidate===plan.candidate&&inspectSavedNativeJournal(b.root,receipt.plan_path).journal_state==='recovered'){
      sealDevRecovery(b.root,plan,task.source_head,{restored:true});
      const git=nativeGitFacts(b.root,b.root,{strict:true});
      if(git.head!==task.source_head||git.dirty!==false)fail('DEV_LOCAL_RECOVERY_VERIFY_FAILED');
      assertUnchanged(receipt.report,auditRoot(b.root));
      phase='source_recovered';
      if (op.original_services) privateJson(dir,recoveryName,{...attempt,phase,maintenance:'maintenance_required',original_services:op.original_services});
    }
    if (phase!=='source_recovered') fail('DEV_LOCAL_RECOVERY_VERIFY_FAILED');
  };
  try {
    if (op.original_services) {
      const registry = readJson(b.root,'resources/project-resources.json').value;
      if (registry.project_id!==b.identity.slug) fail('PSM_TARGET_UNVERIFIED');
      await withPsm(async call=>{
        await psmRestoreOriginal(call,b.root,registry,op.original_services,{checkOnly:true});
        const result = await psmMaintenance(call,b.root,registry,async assertStopped=>{
          await assertStopped();
          recover();
          return phase;
        });
        if (result.value!=='source_recovered') fail('DEV_LOCAL_RECOVERY_VERIFY_FAILED');
        await psmRestoreOriginal(call,b.root,registry,op.original_services);
      });
    } else {
      recover();
    }
  }catch{
    if (phase==='source_recovered') {
      privateJson(dir,recoveryName,{...attempt,phase,maintenance:'maintenance_required',original_services:op.original_services});
      return {pendingRestore:true};
    }
    phase='outcome_unknown';
  }
  privateJson(dir,name,{...op,original_phase:op.phase,phase,recovery_task_id:task.task_id});
  privateJson(dir,recoveryName,{...attempt,phase,finished_at:now()});
  if(phase==='source_recovered')releaseDevLock(b.root,op.identity);
  return {phase,plan_sha256:task.plan_sha256,source_recovered:phase==='source_recovered',runtime_verified:false,recovery_available:false};
}

/** Reconcile a claimed operation after restart without invoking native apply
 * or recover. The operation receipt is written before the first native call. */
export async function resumeSourceServices(task,dir,state,enabled) {
  const name=devOperationName(task.task_id);
  const op=readPrivate(dir,name);
  if (!op) return true;
  const interrupted = op.original_services && ['started','recovery_started'].includes(op.phase);
  if (!interrupted && !['source_verified','source_recovered','blocked_no_change'].includes(op.phase)) return true;
  if (!enabled || canonical(op.task)!==canonical(task) || op.identity.runner_id!==state.runner_id ||
      op.identity.installation_epoch!==state.installation_epoch) return false;
  const b=bound(dir,state,task.binding_id);
  if (b.root_id!==task.root_id || b.revision!==task.binding_revision) return false;
  const lock = readDevLock(b.root);
  if (!lock) return op.maintenance!=='maintenance_required';
  if (canonical(lock)!==canonical(op.identity)) return false;
  if (!interrupted && op.maintenance!=='maintenance_required') {
    releaseDevLock(b.root,op.identity);
    return true;
  }
  const registry=readJson(b.root,'resources/project-resources.json').value;
  if (registry.project_id!==b.identity.slug) return false;
  const originalName=devOperationName(task.original_task_id??task.task_id);
  const original=task.kind==='dev_recover_upgrade'?readPrivate(dir,originalName):op;
  const receipt=original.execution_receipt;
  if (!receipt) return true;
  const plan=sourcePlan(b.root,receipt);
  const restored=task.kind==='dev_recover_upgrade';
  const journal=inspectSavedNativeJournal(b.root,receipt.plan_path);
  if (plan.execution_id!==task.execution_id || plan.plan_sha256!=='sha256:'+task.plan_sha256 ||
      journal.journal_state!==(restored?'recovered':'verified')) return interrupted;
  const seal=sealDevRecovery(b.root,plan,task.source_head,{restored});
  if (interrupted) {
    const audit=auditRoot(b.root);
    if (!restored && (audit.manifest.template.version!==receipt.report.native.target.version ||
        audit.module_lock_sha256!==receipt.report.module_lock_sha256)) return false;
    if (restored) {
      const git=nativeGitFacts(b.root,b.root,{strict:true});
      if (git.head!==task.source_head || git.dirty!==false) return false;
      assertUnchanged(receipt.report,audit);
    }
    op.phase=restored?'source_recovered':'source_verified';
    op.maintenance='maintenance_required';
    if (!restored) op.seal=seal;
    privateJson(dir,name,op);
  }
  if (!restored && canonical(seal)!==canonical(op.seal)) return false;
  if (restored) assertUnchanged(receipt.report,auditRoot(b.root));
  await withPsm(call=>psmRestoreOriginal(call,b.root,registry,op.original_services));
  if (restored) privateJson(dir,originalName,{...original,original_phase:original.original_phase??original.phase,
    phase:op.phase,recovery_task_id:task.task_id});
  privateJson(dir,name,{...op,maintenance:'restored',finished_at:now()});
  releaseDevLock(b.root,op.identity);
  return true;
}

export function devSourceOutcome(task,dir,state){
  const unknown=()=>({phase:'outcome_unknown',plan_sha256:task.plan_sha256,recovery_available:false,runtime_verified:false});
  try{
    const op=readPrivate(dir,devOperationName(task.task_id));
    if(!op){
      // The native call cannot precede its durable operation receipt. A lost
      // receipt after acquiring a root guard is nevertheless frozen.
      if(task.kind==='dev_apply_upgrade'){
        const b=bound(dir,state,task.binding_id);
        const lock=readDevLock(b.root);
        if(lock?.task_id===task.task_id)return unknown();
      }
      return {...unknown(),phase:'blocked_no_change'};
    }
    if(op.identity.runner_id!==state.runner_id||op.identity.installation_epoch!==state.installation_epoch||
      canonical(op.task)!==canonical(task))return unknown();
    const phase=task.kind==='dev_apply_upgrade'?(op.original_phase??op.phase):op.phase;
    if(!['source_verified','source_partial','source_recovered','blocked_no_change','outcome_unknown'].includes(phase))return unknown();
    if(task.kind==='dev_apply_upgrade'&&['source_verified','source_partial'].includes(phase)&&!op.seal)return unknown();
    return {...unknown(),phase,recovery_available:task.kind==='dev_apply_upgrade'&&['source_verified','source_partial'].includes(phase)&&Boolean(op.seal)};
  }catch{return unknown();}
}
/** Local operator-only settlement of an authorization that never started.
 * It is not an apply/recover command. Never settle a persisted execution plan
 * or a partial mutation. Preserve the original outcome and release the guard
 * only after the original paired center acknowledges the signed correction. */
export async function reconcileUnstarted(opts,dir,state){
  const id=opts['--task'],binding=opts['--binding'],exec=opts['--execution-id'],sha=opts['--confirm-plan-sha256'];
  if(state?.state!=='active'||!executionId(exec)||!isDigest(sha))fail('DEV_LOCAL_TASK_DENIED');
  const name=devOperationName(id),op=readPrivate(dir,name),task=op?.task;
  if(!op||!task||task.task_id!==id||task.kind!=='dev_apply_upgrade'||task.binding_id!==binding||task.execution_id!==exec||task.plan_sha256!==sha||
      op.execution_receipt||op.seal||!Number.isSafeInteger(op.started_at)||!Number.isSafeInteger(op.finished_at)||op.finished_at<op.started_at||
      !(op.phase==='outcome_unknown'||op.phase==='blocked_no_change'&&op.reconciliation?.acknowledged===true))fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  const b=bound(dir,state,binding),l=readL0(dir,state),record=l.candidates.find(x=>x.candidate.root_id===task.root_id);
  const identity={task_id:id,binding_id:binding,binding_revision:task.binding_revision,root_id:task.root_id,runner_id:state.runner_id,installation_epoch:state.installation_epoch,plan_sha256:sha,execution_id:exec};
  if(canonical(op.identity)!==canonical(identity)||b.revision!==task.binding_revision||b.root_id!==task.root_id)fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  guardTarget(b);
  const lock=readDevLock(b.root);
  if(op.phase==='blocked_no_change'&&op.reconciliation?.acknowledged===true&&!lock)return {task_id:id,execution_id:exec,phase:'blocked_no_change',reconciled:true};
  if(canonical(lock)!==canonical(identity))fail('DEV_LOCAL_OPERATION_FROZEN');
  assertDevApplyReceipt(task,op.receipt,state,op.started_at);
  qualifyDevLocal({enabled:true,task,binding:l.bindings[binding],record,scopes:l.scopes,receipt:op.receipt});
  const trust=readPrivate(dir,stateName(binding,'trust'));
  if(!trust||trust.revoked||trust.runner_id!==state.runner_id||trust.installation_epoch!==state.installation_epoch||trust.root!==b.root||trust.root_id!==b.root_id||trust.scope_id!==b.scope_id||trust.revision!==b.revision||trust.release_pins?.channel!=='stable'||trust.release_pins.ref!==task.ref||canonical(trust.target)!==canonical(op.receipt.report.native.target)||canonical(phpPin(trust.php.path))!==canonical(trust.php))fail('DEV_LOCAL_TRUST_TARGET_MISMATCH');
  const plan=sourcePlan(b.root,op.receipt);
  assertUnchanged(op.receipt.report,auditRoot(b.root));nativeStateMatches(b.root,plan);
  const native=inspectUnstartedExecution(b.root,op.receipt.plan_path,exec,trust.php.path);
  qualifyDevLocal({enabled:true,task,binding:l.bindings[binding],record,scopes:l.scopes,receipt:op.receipt});
  const proof={kind:'native_authorization_not_started',source_head:task.source_head,report_id:task.report_id,proof_sha256:digest(canonical({identity,native,plan_file_sha256:op.receipt.report.native.plan_file_sha256,source_head:task.source_head}))};
  const prior=op.reconciliation;
  if(prior&&canonical(prior.proof)!==canonical(proof))fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  if(opts['--check']===true)return {task_id:id,execution_id:exec,phase:op.phase,proof_sha256:proof.proof_sha256,may_reconcile:true,read_only:true};
  const reconciliation=prior??{proof,request_id:randomBytes(16).toString('hex'),acknowledged:false};
  privateJson(dir,name,{...op,reconciliation});
  if(!reconciliation.acknowledged){
    const ack=await sendTaskAck(state,'task-ack',{task_id:id,outcome:'dev_source_complete',phase:'blocked_no_change',plan_sha256:sha,execution_id:exec,recovery_available:false,runtime_verified:false,reconciliation:proof},reconciliation.request_id);
    if(ack.task_id!==id||ack.state!=='dev_source_complete')fail('DEV_LOCAL_RECOVERY_UNVERIFIED');
  }
  privateJson(dir,name,{...op,original_phase:'outcome_unknown',phase:'blocked_no_change',reconciliation:{...reconciliation,acknowledged:true}});
  releaseDevLock(b.root,identity);
  return {task_id:id,execution_id:exec,phase:'blocked_no_change',reconciled:true};
}
function guardTarget(b){
  if(b.identity.slug==='peanut-application-delivery-center')fail('R4_SELF_PLAN_DENIED');
  checkIgnored(b.root);
}
function phpPin(p){
  if(!p||!path.isAbsolute(p))fail('R4_PHP_REQUIRED');
  const real=fs.realpathSync(p),st=fs.statSync(real);
  if(!st.isFile()||path.basename(real)!=='php'||st.size>128*1024*1024)fail('R4_PHP_INVALID');
  fs.accessSync(real,fs.constants.X_OK);
  return {path:real,sha256:digest(fs.readFileSync(real))};
}
function sameInputs(a,b){return a.manifest_sha256===b.manifest_sha256&&a.module_lock_sha256===b.module_lock_sha256&&a.host.content_sha256===b.host.content_sha256;}
export function assertUnchanged(before,after){if(!sameInputs(before,after))fail('R4_INPUT_CHANGED');}
function stateName(binding,kind){return 'r4-'+kind+'-'+binding+'.json';}
function nativeStateMatches(root,plan){
  let nativeOnly=0;
  for(const rows of [plan.managed_pre_state,plan.app_owned_pre_state]){
    if(!rows||typeof rows!=='object'||Array.isArray(rows))fail('R4_NATIVE_PLAN_INVALID');
    for(const [rel,e] of Object.entries(rows)){
      if(typeof rel!=='string'||path.isAbsolute(rel)||rel.includes('\\')||rel.split('/').some(x=>!x||x==='.'||x==='..'))fail('R4_NATIVE_PLAN_INVALID');
      // The native plan includes protected app-owned state (e.g. local
      // configuration). Never read it via the R4 observation probe.
      // The original native apply revalidates all of it under its own lock.
      if(!safeRelative(rel)){nativeOnly++;continue;}
      const s=fileState(root,rel);
      if(e?.present===false?s.state!=='missing':s.state!=='present'||s.sha!==e.sha256||s.mode!==e.mode)fail('R4_INPUT_CHANGED');
    }
  }
  return nativeOnly;
}
function reviewCandidate(b,before,trust,planPath,native){
  const f=readJson(b.root,planPath,{allowState:true,max:32*1024*1024}),plan=f.value;
  const e=readJson(b.root,'.peanut/upgrades/engine-bindings/'+digest(planPath)+'.json',{allowState:true,max:4*1024*1024});
  const engine=e.value,m=before.manifest,from=plan.identity?.from,to=plan.identity?.to;
  const metadata=readJson(b.root,'.peanut/upgrades/template-packages/'+native.target.archive_sha256+'/template-package.json',{allowState:true,max:4*1024*1024});
  const clean=v=>typeof v==='string'?v.replace(/^sha256:/,''):null;
  if(plan.protocol!=='peanut.scaffold-upgrade-plan.v2'||plan.status!=='ready'||plan.summary?.conflicts!==0||f.sha!==native.plan_file_sha256||clean(plan.plan_sha256)!==native.plan_sha256||
    engine.protocol!=='peanut.cli-template-upgrade-binding.v1'||engine.root!==b.root||engine.plan_path!==planPath||engine.plan_file_sha256!==f.sha||engine.plan_sha256!==plan.plan_sha256||engine.major_change!==false||
    metadata.sha!==native.target.metadata_sha256||canonical(metadata.value)!==canonical(engine.metadata)||engine.metadata?.archive?.sha256!==native.target.archive_sha256||engine.metadata?.version!==native.target.version||engine.metadata?.source?.commit!==native.target.source_commit||engine.metadata?.source?.tree!==native.target.source_tree||
    from?.version!==m.template?.version||from?.source_commit!==m.template?.source_commit||from?.source_tree!==m.template?.source_tree||to?.version!==native.target.version||to?.source_commit!==native.target.source_commit||to?.source_tree!==native.target.source_tree||
    clean(plan.identity?.application_manifest_sha256)!==before.manifest_sha256)fail('R5_NATIVE_EVIDENCE_INCOMPLETE');
  if(trust.release_pins&&(engine.provenance?.channel!==trust.release_pins.channel||engine.provenance?.requested_ref!==trust.release_pins.ref||engine.provenance?.candidate_lock_sha256!==trust.release_pins.candidate_lock_sha256))fail('R5_NATIVE_EVIDENCE_INCOMPLETE');
  const managed=clean(plan.identity?.managed_pre_sha256),owned=clean(plan.identity?.app_owned_pre_sha256);
  if(![managed,owned,engine.metadata?.upgrade_tooling_sha256,trust.php.sha256].every(isDigest))fail('R5_NATIVE_EVIDENCE_INCOMPLETE');
  nativeStateMatches(b.root,plan);
  return {root_id:b.root_id,scope_id:b.scope_id,from_version:from.version,from_commit:from.source_commit,from_tree:from.source_tree,
    pre_state_sha256:digest(canonical({managed_pre_sha256:managed,app_owned_pre_sha256:owned})),engine_binding_sha256:e.sha,php_sha256:trust.php.sha256,tooling_sha256:engine.metadata.upgrade_tooling_sha256,selection_channel:engine.provenance?.channel};
}
// Only the local operator can attach instance observations. No file path, command
// or execution permission is accepted from the center.
export async function readInstanceEvidence(stream,report){
  if(stream.isTTY)fail('R4_INSTANCE_INPUT_REQUIRED');
  const chunks=[];
  let size=0;
  for await(const chunk of stream){
    size+=chunk.length;
    if(size>524288)fail('R4_INSTANCE_INPUT_TOO_LARGE');
    chunks.push(chunk);
  }
  let data;
  try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}
  catch{fail('R4_INSTANCE_INPUT_INVALID');}
  if(!data||Object.keys(data).length!==4||data.binding_id!==report.binding_id||
    data.manifest_sha256!==report.manifest_sha256||data.module_lock_sha256!==report.module_lock_sha256||
    !validR4('r4_instances',data.instances)||!data.instances.length||
    new Set(data.instances.map(x=>x.instance_id)).size!==data.instances.length||
    data.instances.some(x=>x.observed_at>report.observed_at||
      (x.development_adoption&&!validAdoptionProjection(x.development_adoption))))fail('R4_INSTANCE_INPUT_INVALID');
  return data.instances;
}

function validAdoptionProjection(p){
  if(p.status==='unchanged')return p.change_count===0&&p.plan_sha256!==null&&p.reason==='none';
  if(p.status==='review_required')return p.change_count>0&&p.plan_sha256!==null&&p.reason==='none';
  return p.status==='blocked'&&p.change_count===null&&p.plan_sha256===null&&p.reason!=='none';
}

// An analysis may refer to a prior native plan only for the same single application.
// Never attach a source workspace's plan to one of its other runtime instances.
export async function instancePlan(instance,saved,recheck,at){
  const native=saved?.report?.native;
  if(!native||native.status==='not_run')return;
  const target=instance.components.find(row=>row.key==='scaffold');
  const age=at-saved.report.observed_at;
  if(!target||!native.target||!isDigest(target.artifact_sha256)||native.target.version!==target.target||
      native.target.archive_sha256!==target.artifact_sha256||native.target.edition!==instance.edition||
      (instance.receipt&&instance.receipt.finished_at>saved.report.observed_at)||
      !Number.isSafeInteger(age)||age<0||age>600||!['ready','blocked'].includes(native.status)||!isDigest(native.plan_sha256)){
    instance.preflight='unknown';
    return;
  }
  const checked=await recheck();
  if(!checked.fresh_local_inputs||checked.report_id!==saved.report.report_id||
      checked.native_status!==native.status)fail('R4_INPUT_CHANGED');
  instance.observed_at=Math.min(instance.observed_at,saved.report.observed_at);
  instance.preflight=native.status;
  instance.plan_sha256=native.plan_sha256;
}

export async function r4Command(command,opts,dir,state,send=sendR4){
  const id=opts['--binding'],b=bound(dir,state,id),name=stateName(id,'trust'),receiptName=stateName(id,'receipt');
  if(command==='trust-preflight'){
    guardTarget(b);
    if(auditRoot(b.root).host.inventory_conflict_count)fail('R4_INVENTORY_INVALID');
    const php=phpPin(opts['--php']);
    let releasePins=null;
    if(opts['--ref']){
      if(opts['--archive-sha256']||opts['--metadata-sha256'])fail('R4_FIXED_INPUT_REQUIRED');
      releasePins=await cachePublishedTemplateInput(b.root,opts['--ref']);
    }
    const input=targetInput(b.root,releasePins?.archive_sha256??opts['--archive-sha256'],releasePins?.metadata_sha256??opts['--metadata-sha256'],releasePins);
    if(input.target.edition!==b.identity.edition)fail('R4_EDITION_MISMATCH');
    privateJson(dir,name,{runner_id:state.runner_id,installation_epoch:state.installation_epoch,root:b.root,root_id:b.root_id,scope_id:b.scope_id,revision:b.revision,target:input.target,php,...(releasePins?{release_pins:releasePins}:{}),approved_at:now()});
    return {trusted:true,binding_id:id,binding_revision:b.revision,target:input.target};
  }
  if(command==='untrust-preflight'){privateJson(dir,name,{revoked:true});return {trusted:false,binding_id:id};}
  if(command==='preflight-check'){
    const saved=readPrivate(dir,receiptName);
    if(!saved||saved.runner_id!==state.runner_id||saved.installation_epoch!==state.installation_epoch||
      saved.root_id!==b.root_id||saved.report?.binding_id!==id||saved.report.binding_revision!==b.revision||
      !validR4('r4_evidence',saved.report))fail('R4_RECEIPT_MISSING');
    if(['ready','blocked'].includes(saved.report.native.status)!==Boolean(saved.plan_path))fail('R4_NATIVE_PLAN_INVALID');
    assertUnchanged(saved.report,auditRoot(b.root));
    if(saved.report.native.target){
      guardTarget(b);
      const trust=readPrivate(dir,name);
      if(!trust||trust.revoked||trust.runner_id!==state.runner_id||trust.installation_epoch!==state.installation_epoch||trust.root_id!==b.root_id||trust.root!==b.root||trust.scope_id!==b.scope_id||trust.revision!==b.revision)fail('R4_TRUST_REQUIRED');
      const input=targetInput(b.root,trust.target.archive_sha256,trust.target.metadata_sha256,trust.release_pins??null);
      if(canonical(input.target)!==canonical(saved.report.native.target)||canonical(input.target)!==canonical(trust.target)||canonical(phpPin(trust.php.path))!==canonical(trust.php))fail('R4_INPUT_CHANGED');
    }
    let nativeOnly=0;
    if(saved.plan_path){
      const f=readJson(b.root,saved.plan_path,{allowState:true,max:32*1024*1024});
      if(f.sha!==saved.report.native.plan_file_sha256)fail('R4_INPUT_CHANGED');
      nativeOnly=nativeStateMatches(b.root,f.value);
      const native=inspectSavedNativePlan(b.root,saved.plan_path),report=saved.report.native,candidate=saved.report.r5_candidate;
      if(native.plan_file_sha256!==report.plan_file_sha256||native.plan_sha256!==report.plan_sha256||native.status!==report.status||native.archive_sha256!==report.target.archive_sha256||native.metadata_sha256!==report.target.metadata_sha256)fail('R4_INPUT_CHANGED');
      if(candidate&&(native.engine_binding_sha256!==candidate.engine_binding_sha256||native.tooling_sha256!==candidate.tooling_sha256||native.source_channel!==candidate.selection_channel||native.major_change!==false))fail('R5_NATIVE_EVIDENCE_INCOMPLETE');
    }
    return {fresh_local_inputs:true,native_pre_state_recheck_required:nativeOnly>0,native_only_paths:nativeOnly,report_id:saved.report.report_id,native_status:saved.report.native.status,apply_authorized:false};
  }
  if(command==='refresh-preflight'){
    const saved=readPrivate(dir,receiptName);
    if(!saved||saved.runner_id!==state.runner_id||saved.installation_epoch!==state.installation_epoch||saved.root_id!==b.root_id||saved.report?.binding_id!==id||saved.report?.binding_revision!==b.revision||!validR4('r4_evidence',saved.report)||saved.report.native.status!=='ready'||!saved.report.r5_candidate||!saved.plan_path)fail('R5_NATIVE_READY_PLAN_REQUIRED');
    const checked=await r4Command('preflight-check',opts,dir,state);
    const before=auditRoot(b.root);assertUnchanged(saved.report,before);
    const trust=readPrivate(dir,name);
    const candidate=reviewCandidate(b,before,trust,saved.plan_path,saved.report.native);
    if(canonical(candidate)!==canonical(saved.report.r5_candidate)||canonical(before.host)!==canonical(saved.report.host)||canonical(before.modules)!==canonical(saved.report.modules)||canonical(auditCore(b.root,b.coreRoots))!==canonical(saved.report.core))fail('R4_INPUT_CHANGED');
    const report={...saved.report,report_id:'r4_'+randomBytes(16).toString('hex'),observed_at:now(),recheck:{original_report_id:saved.report.recheck?.original_report_id??saved.report.report_id,native_only_paths:checked.native_only_paths}};
    if(!validR4('r4_evidence',report))fail('R4_REPORT_INVALID');
    // Original plan and prior signed evidence remain immutable. No native
    // plan/resolve/apply is invoked by this refresh.
    privateJson(dir,receiptName,{...saved,report});
    const ack=await send(state,report);
    return {report_id:ack.report_id,stored:ack.stored,original_report_id:report.recheck.original_report_id,plan_sha256:report.native.plan_sha256,native_only_paths:report.recheck.native_only_paths,apply_authorized:false};
  }
  const before=auditRoot(b.root);
  let native=emptyNative(),planPath=null,r5Candidate=null;
  if(['preflight','resolve-preflight'].includes(command)){
    if(before.host.inventory_conflict_count)fail('R4_INVENTORY_INVALID');
    guardTarget(b);
    const trust=readPrivate(dir,name);
    if(!trust||trust.revoked||trust.runner_id!==state.runner_id||trust.installation_epoch!==state.installation_epoch||trust.root!==b.root||trust.root_id!==b.root_id||trust.scope_id!==b.scope_id||trust.revision!==b.revision)fail('R4_TRUST_REQUIRED');
    // Internal fixed-ref constraint for the authenticated development consumer.
    // It never creates trust or accepts a remote PHP executable or archive path.
    if(opts['--expected-stable-ref']!==undefined&&(!trust.release_pins||trust.release_pins.channel!=='stable'||
      trust.release_pins.ref!==opts['--expected-stable-ref']||'v'+trust.target.version!==opts['--expected-stable-ref']))fail('DEV_LOCAL_TRUST_TARGET_MISMATCH');
    const input=targetInput(b.root,trust.target.archive_sha256,trust.target.metadata_sha256,trust.release_pins??null);
    if(canonical(input.target)!==canonical(trust.target)||canonical(phpPin(trust.php.path))!==canonical(trust.php))fail('R4_INPUT_CHANGED');
    const cli=fileURLToPath(new URL('../../bin/peanut.js',import.meta.url));
    const scope = readL0(dir,state).scopes.find(item => item.scope_id === b.scope_id);
    if (opts['--expected-stable-ref'] && scope?.dev_local && scope.prepared_adoption) {
      checkBackupAccess(b.root,scope.prepared_adoption.database_resource);
    }
    const selection=trust.release_pins?['--ref',trust.release_pins.ref,'--expected-archive-sha256',trust.release_pins.archive_sha256,'--expected-metadata-sha256',trust.release_pins.metadata_sha256,'--expected-candidate-lock-sha256',trust.release_pins.candidate_lock_sha256]:['--archive',input.archive,'--manifest',input.metadata];
    let operation=['--plan',...selection];
    if(command==='resolve-preflight'){
      const saved=readPrivate(dir,receiptName);
      if(!saved||saved.runner_id!==state.runner_id||saved.installation_epoch!==state.installation_epoch||saved.root_id!==b.root_id||saved.report?.binding_id!==id||saved.report?.binding_revision!==b.revision||!validR4('r4_evidence',saved.report)||saved.report.native.status!=='blocked')fail('R4_BLOCKED_RECEIPT_REQUIRED');
      if(opts['--expected-report-id']!==undefined&&saved.report.report_id!==opts['--expected-report-id'])fail('R4_INPUT_CHANGED');
      assertUnchanged(saved.report,before);
      if(canonical(saved.report.native.target)!==canonical(input.target)||saved.report.native.plan_sha256!==opts['--confirm-plan-sha256'])fail('R4_INPUT_CHANGED');
      const plan=saved.plan_path;
      if(!/^\.peanut\/upgrades\/plans\/[A-Za-z0-9_-]+\.json$/.test(plan??''))fail('R4_NATIVE_PLAN_INVALID');
      const f=readJson(b.root,plan,{allowState:true,max:32*1024*1024});
      if(f.sha!==saved.report.native.plan_file_sha256||f.value.status!=='blocked'||f.value.plan_sha256!=='sha256:'+opts['--confirm-plan-sha256'])fail('R4_INPUT_CHANGED');
      nativeStateMatches(b.root,f.value);
      const boundPlan=inspectSavedNativePlan(b.root,plan);
      if(boundPlan.archive_sha256!==input.target.archive_sha256||boundPlan.metadata_sha256!==input.target.metadata_sha256||boundPlan.source_channel!==input.target.channel||boundPlan.major_change!==false)fail('R4_FIXED_INPUT_CHANGED');
      const parsePaths=v=>{if(v==='-')return [];if(typeof v!=='string'||!v.length)fail('R4_RESOLUTION_REQUIRED');const list=v.split(',');if(new Set(list).size!==list.length||list.some(p=>!safeRelative(p)||p.startsWith('.peanut/')))fail('R4_RESOLUTION_INVALID');return list;};
      const preserve=parsePaths(opts['--preserve-paths']),replace=parsePaths(opts['--replace-paths']),all=[...preserve,...replace].sort(),conflicts=f.value.actions.filter(x=>x.conflict===true).map(x=>x.path).sort();
      if (conflicts.some(file => ['composer.lock','pnpm-lock.yaml','package-lock.json','yarn.lock','modules.lock'].includes(path.basename(file)))) {
        fail('R4_RESOLUTION_INVALID');
      }
      if(!conflicts.length||canonical(all)!==canonical(conflicts))fail('R4_RESOLUTION_INVALID');
      operation=['--resolve-plan',plan,'--confirm-plan-sha256','sha256:'+opts['--confirm-plan-sha256'],'--preserve-paths',opts['--preserve-paths'],'--replace-paths',opts['--replace-paths']];
    }
    const res=spawnSync(process.execPath,[...process.execArgv.filter(x=>x==='--use-system-ca'),cli,'upgrade','--path',b.root,...operation],{cwd:b.root,env:localEnv(trust.php.path),encoding:'utf8',timeout:180000,maxBuffer:32*1024*1024});
    native={...emptyNative(),target:input.target};
    // No raw native stdout/stderr sent to center or CLI output.
    const allowed=['up_to_date','ready','blocked','source_range_unsupported','source_identity_mismatch','source_identity_unknown','source_ahead','source_diverged'];
    let v=null;try{v=JSON.parse(res.stdout);}catch{}
    const negative=['blocked','source_range_unsupported','source_identity_mismatch','source_identity_unknown','source_ahead','source_diverged'];
    if(res.error||res.signal||!v||!allowed.includes(v.status)||(res.status!==0&&!(res.status===1&&negative.includes(v.status)))){native.status='failed';native.reason='native_rejected';}
    else{
      native.status=allowed.includes(v.status)?v.status:'unsupported';
      native.reason=v.status==='up_to_date'?'no_applicable_change':v.status==='blocked'?'native_conflict':'no_native_plan';
      if(['ready','blocked'].includes(v.status)&&typeof v.plan_path!=='string')fail('R4_NATIVE_PLAN_INVALID');
      if(['ready','blocked'].includes(v.status)){
        planPath=path.relative(b.root,path.resolve(b.root,v.plan_path)).split(path.sep).join('/');
        if(!/^\.peanut\/upgrades\/plans\/[A-Za-z0-9_-]+\.json$/.test(planPath))fail('R4_NATIVE_PLAN_INVALID');
        const f=readJson(b.root,planPath,{allowState:true,max:32*1024*1024}),plan=f.value;
        if(plan.protocol!=='peanut.scaffold-upgrade-plan.v2'||!isDigest(plan.plan_sha256?.replace(/^sha256:/,''))||plan.status!==v.status||plan.identity?.to?.version!==input.target.version)fail('R4_NATIVE_PLAN_INVALID');
        nativeStateMatches(b.root,plan);
        native.plan_sha256=plan.plan_sha256.replace(/^sha256:/,'');native.plan_file_sha256=f.sha;
        for(const k of ['automatic','preserved','conflicts'])native[k]=plan.summary?.[k]??0;
        native.reason=plan.status==='blocked'?'native_conflict':'none';
        if(!Array.isArray(plan.actions)||plan.actions.length>4096)fail('R4_NATIVE_PLAN_INVALID');
        if(plan.status==='ready'){
          const admission = inspectExecution(b.root,planPath,trust.php.path);
          native.execution_batches = admission !== 'unsupported';
          const blocker=admission === 'unsettled' ? 'unsettled_execution' : devSourceBlocker(plan,before);
          if(blocker)native.dev_source_blocker=blocker;
        }
        for(const a of [...plan.actions.filter(x=>x.conflict===true),...plan.actions.filter(x=>x.conflict!==true)]){
          if(a.action==='preserve'&&a.reason==='already_at_target'&&!a.conflict)continue;
          if(!safeRelative(a.path)||a.path.startsWith('.peanut/')||!['managed','generated-managed','app-owned'].includes(a.classification)){native.actions_truncated=true;continue;}
          if(native.actions.length>=256){native.actions_truncated=true;continue;}
          native.actions.push({path:a.path,classification:a.classification,action:['preserve','replace','create','delete','regenerate','rename','conflict'].includes(a.action)?a.action:'other',reason:typeof a.reason==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(a.reason)?a.reason:'other',conflict:a.conflict===true});
        }
      }
    }
    assertUnchanged(before,auditRoot(b.root));
    if(command==='resolve-preflight'&&native.status!=='ready')fail('R4_NATIVE_RESOLUTION_FAILED');
    if(native.status==='ready'&&planPath){
      try{const candidate=reviewCandidate(b,before,trust,planPath,native);if(validR4('r4_r5_candidate',candidate))r5Candidate=candidate;}
      catch{/* R4 evidence is still useful; no R5 review candidate on incomplete proof. */}
    }
  }else if(command!=='analyze')fail('COMMAND_UNSUPPORTED');
  const report={schema:'dev.preflight.r4',report_id:'r4_'+randomBytes(16).toString('hex'),binding_id:id,binding_revision:b.revision,observed_at:now(),manifest_sha256:before.manifest_sha256,module_lock_sha256:before.module_lock_sha256,host:before.host,modules:before.modules,core:auditCore(b.root,b.coreRoots),native};
  if(command==='analyze'&&opts['--instances-stdin']){
    report.instances=await readInstanceEvidence(process.stdin,report);
    const [item]=report.instances;
    if(report.instances.length===1&&item.preflight==='not_run'&&item.plan_sha256===null&&
        b.identity.slug!=='peanut-application-delivery-center'){
      await instancePlan(item,readPrivate(dir,receiptName),
        ()=>r4Command('preflight-check',opts,dir,state),report.observed_at);
    }
  }
  if(r5Candidate)report.r5_candidate=r5Candidate;
  if(!validR4('r4_evidence',report))fail('R4_REPORT_INVALID');
  // An observation must never replace a frozen preflight used by resolve/check.
  const destination=command==='analyze'?stateName(id,'analysis'):receiptName;
  privateJson(dir,destination,{runner_id:state.runner_id,installation_epoch:state.installation_epoch,root_id:b.root_id,report,plan_path:planPath});
  const ack=await send(state,report);
  return {report_id:ack.report_id,stored:ack.stored,binding_id:id,host:{matched:report.host.matched,modified:report.host.modified,missing:report.host.missing,unknown:report.host.unknown,app_owned:report.host.app_owned},module_count:report.modules.length,inventory_conflict_count:report.host.inventory_conflict_count,core_rows:report.core.length,native:report.native,apply_authorized:false};
}

/** Local, read-only R5 readiness; never generates or executes a native plan.
 * The current R5 transport/issuer/approval adapter is not enabled.
 */
export async function r5LocalReadiness(opts,dir,state){
  const id=opts['--binding'],b=bound(dir,state,id);
  const blockers=['R5_LIVE_SECURITY_NOT_ENABLED','R5_WRITE_APPROVAL_REQUIRED'];
  const view={binding_id:id,binding_revision:b.revision,application_slug:b.identity.slug,
    native_status:'not_run',report_id:null,local_inputs_match:null,local_receipt_rechecked:false,
    apply_authorized:false,blockers};
  if(b.identity.slug==='peanut-application-delivery-center'){
    blockers.push('R5_CONTROL_PLANE_DENIED');return view;
  }
  const before=auditRoot(b.root);
  if(before.host.inventory_conflict_count)blockers.push('R5_INVENTORY_CONFLICT');
  const saved=readPrivate(dir,stateName(id,'receipt'));
  if(!saved||saved.runner_id!==state.runner_id||saved.installation_epoch!==state.installation_epoch||
    saved.root_id!==b.root_id||saved.report?.binding_revision!==b.revision||
    saved.report?.binding_id!==id||!validR4('r4_evidence',saved.report)){
    blockers.push('R5_CURRENT_NATIVE_RECEIPT_REQUIRED');return view;
  }
  view.report_id=saved.report.report_id;view.native_status=saved.report.native.status;
  view.local_inputs_match=sameInputs(saved.report,before);
  if(!view.local_inputs_match)blockers.push('R5_LOCAL_INPUT_CHANGED');
  if(saved.report.observed_at<now()-600||saved.report.observed_at>now()+300)blockers.push('R5_FRESH_REPORT_REQUIRED');
  if(view.native_status==='up_to_date')blockers.push('R5_NO_APPLICABLE_CHANGE');
  else if(view.native_status!=='ready')blockers.push('R5_NATIVE_READY_PLAN_REQUIRED');
  if(['ready','up_to_date'].includes(view.native_status)&&view.local_inputs_match&&!before.host.inventory_conflict_count){
    try{
      if(view.native_status==='ready'&&(!saved.plan_path||!/^\.peanut\/upgrades\/plans\/[A-Za-z0-9_-]+\.json$/.test(saved.plan_path)||
        saved.report.native.conflicts!==0))fail('R5_NATIVE_READY_PLAN_REQUIRED');
      const checked=await r4Command('preflight-check',opts,dir,state);
      view.local_receipt_rechecked=checked.fresh_local_inputs===true;
      if(checked.native_pre_state_recheck_required)blockers.push('R5_NATIVE_PROTECTED_STATE_RECHECK_REQUIRED');
    }catch(e){blockers.push(/^[A-Z][A-Z0-9_]{2,80}$/.test(e.message)?e.message:'R5_LOCAL_RECHECK_FAILED');}
  }
  if(view.native_status==='ready')blockers.push('R5_NATIVE_ENGINE_AND_RECOVERY_QUALIFICATION_REQUIRED');
  return view;
}
