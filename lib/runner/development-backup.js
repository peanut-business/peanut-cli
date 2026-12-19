import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';

const fail=()=>{throw Error('DEVELOPMENT_BACKUP_FAILED');};
const env={PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',HOME:os.homedir(),LANG:'C',COPYFILE_DISABLE:'1',
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_OPTIONAL_LOCKS:'0'};
function run(root,exe,args,options={}){
  const r=spawnSync(exe,args,{cwd:root,env,encoding:'utf8',timeout:120000,maxBuffer:8*1024*1024,...options});
  if(r.error||r.signal||r.status!==0)fail();
  return r.stdout;
}
function hash(file){
  const h=createHash('sha256'),fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW),b=Buffer.alloc(1048576);
  try{let n;while((n=fs.readSync(fd,b,0,b.length,null))>0)h.update(b.subarray(0,n));return h.digest('hex');}
  finally{fs.closeSync(fd);}
}
function fileFact(file){
  const s=fs.lstatSync(file);
  if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||fs.realpathSync(file)!==file)fail();
  return {bytes:s.size,mode:s.mode&0o777,sha256:hash(file)};
}
// Instance configuration/storage from the native paired-recovery contract.
// Keep credentials and dumps only in the private local backup directory.
function instanceFiles(root){
  const entries={};
  const visit=rel=>{
    const file=path.join(root,rel);
    let st;try{st=fs.lstatSync(file);}catch(e){if(e.code==='ENOENT')return;throw e;}
    if(st.isSymbolicLink()||fs.realpathSync(file)!==file||/[\x00-\x1f\x7f]/.test(rel))fail();
    if(st.isDirectory()){for(const name of fs.readdirSync(file).sort())visit(rel+'/'+name);return;}
    if(Object.keys(entries).length>=4096)fail();
    entries[rel]=fileFact(file);
  };
  for(const rel of ['server/.env','server/config/peanut.local.php','server/config/local/peanut.php',
    'server/private/resources/project-resources.json','server/private/installation','server/private/collaboration',
    'server/private/development-proxy.env','server/docker/.env','server/docker/collaboration.env','server/docker/tls',
    'server/storage/public','server/storage/private','server/public/uploads'])visit(rel);
  // The native source APP registry uses the private override when present.
  // Otherwise retain the exact versioned registry alongside instance files.
  if (!entries['server/private/resources/project-resources.json']) {
    const registry = 'resources/project-resources.json';
    if (run(root,'/usr/bin/git',['ls-files','--error-unmatch','--',registry]).trim() !== registry) fail();
    entries[registry] = fileFact(path.join(root,registry));
  }
  visit('server/private/resources/configuration.json');
  if(!entries['server/.env']||!entries['server/private/installation/installed.json'])fail();
  return entries;
}
const names=s=>s.split('\n').filter(x=>x&&!x.endsWith('/')).sort();
function archive(root,dest,exe,args){
  const fd=fs.openSync(dest,'wx',0o600);
  try{run(root,exe,args,{stdio:['ignore',fd,'ignore']});fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  return fileFact(dest);
}
export function verifyDevelopmentBackup(backup,outputRoot,resourceId){
  const dir=backup?.output;
  if(!dir||path.dirname(dir)!==outputRoot||!/^paired-[A-Za-z0-9]+$/.test(path.basename(dir))||
    fs.realpathSync(dir)!==dir)fail();
  const st=fs.lstatSync(dir);
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700)fail();
  const receiptPath=path.join(dir,'receipt.json'),receiptFact=fileFact(receiptPath);
  if(receiptFact.mode!==0o600||receiptFact.sha256!==backup.receipt_sha256||receiptFact.bytes>2*1024*1024)fail();
  const receipt=JSON.parse(fs.readFileSync(receiptPath,'utf8'));
  if(!resourceId||receipt.database?.resource_id!==resourceId)fail();
  if(receipt.status!=='snapshot_verified'||receipt.source_head!==backup.source_head||
    receipt.database?.tables!==backup.tables)fail();
  const names=['database.sql','instance-files.tar.gz','source.tar.gz'];
  if(JSON.stringify(Object.keys(receipt.artifacts??{}).sort())!==JSON.stringify(names))fail();
  for(const name of names){
    const actual=fileFact(path.join(dir,name)),expected=receipt.artifacts[name];
    if(actual.mode!==0o600||actual.bytes!==expected.bytes||actual.sha256!==expected.sha256||
      actual.sha256!==backup.artifacts?.[name]?.sha256)fail();
  }
  return receipt;
}
// mysqldump --events needs SHOW EVENTS even when no events exist.
// Run with the application's guarded identity before entering maintenance.
// Docker and host may share one registered SSH forward. Only project the
// endpoint for this PHP process, retaining the ordinary account and DB guard.
const backupEnvironment = `
    require_once 'server/database/environment-guard.php';
    $resource = registeredDatabase(projectResourceRegistry($registrySha), getenv('PEANUT_DATABASE_RESOURCE_ID'));
    $forward = $resource['transport'] ?? null;
    if (is_array($forward) && requiredEnvironment('DB_HOST') === 'host.docker.internal') {
        $host = registeredDatabaseEndpoint($resource, 'host');
        $container = registeredDatabaseEndpoint($resource, 'container');
        if ($host['host'] !== '127.0.0.1' || $host['host'] !== ($forward['local_host'] ?? null)
            || $container['host'] !== requiredEnvironment('DB_HOST')
            || $container['host'] !== ($forward['container_host'] ?? null)
            || $host['port'] !== $container['port'] || $host['port'] !== ($forward['final_port'] ?? null)
            || (string)$host['port'] !== requiredEnvironment('DB_PORT')
            || $resource['host'] !== ($forward['remote_host'] ?? null)
            || $resource['port'] !== ($forward['remote_port'] ?? null)) exit(1);
        app()->env->set('DB_HOST', $host['host']);
    }
`;

export function checkBackupAccess(root, resourceId) {
  const tool = path.join(root, 'scripts/project-env');
  const guard = path.join(root, 'server/database/environment-guard.php');
  const script = path.join(root, 'server/database/development-backup.php');
  for (const file of [tool, guard, script]) {
    if (!fs.existsSync(file) || fs.realpathSync(file) !== file) fail();
  }
  // Older installed applications have no read-only backup command.
  const nativeCheck = fs.readFileSync(script, 'utf8').includes("=== '--check'");
  const probe = backupEnvironment + (nativeCheck ? "require 'server/database/development-backup.php';" : `
    $config = guardedDatabaseConfig();
    $resource = registeredDatabase(projectResourceRegistry($registrySha), $config['resource_id']);
    if ($config['environment'] !== 'development' || $config['deployment_target'] !== 'local-development'
        || $config['consumer'] !== 'host' || $config['resource_id'] !== getenv('PEANUT_DATABASE_RESOURCE_ID')) exit(1);
    $db = guardedConnection($config, 3);
    $row = $db->query('SELECT DATABASE() AS db, @@server_uuid AS uuid')->fetch();
    if ($row['db'] !== $config['database'] || $row['uuid'] !== ($resource['server_uuid'] ?? null)) exit(1);
    try {
        $db->query('SHOW EVENTS')->closeCursor();
    } catch (PDOException $e) {
        if (in_array($e->errorInfo[1] ?? null, [1044,1142], true)) exit(42);
        exit(1);
    }
  `);
  const result = spawnSync('/usr/bin/env', ['python3', tool, '--root', root, '--state-root', root,
    '--tools', 'php', 'run', '--', 'php', '-r', probe, '--', '--check'], {
    cwd: root, timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 65536,
    env: {...env, PEANUT_DEPLOYMENT_TARGET:'local-development', PEANUT_DATABASE_CONSUMER:'host',
      PEANUT_DATABASE_RESOURCE_ID:resourceId}
  });
  if (result.status === 42) throw Error('BACKUP_EVENT_DENIED');
  if (result.status !== 0) throw Error('BACKUP_CHECK_FAILED');
  if (nativeCheck) {
    let report;
    try { report = JSON.parse(result.stdout); } catch { throw Error('BACKUP_CHECK_FAILED'); }
    if (report?.status !== 'ready' || report.resource_id !== resourceId) throw Error('BACKUP_CHECK_FAILED');
  }
}

export function pairedDevelopmentBackup(root,outputRoot,resourceId){
  if(!path.isAbsolute(outputRoot)||fs.realpathSync(outputRoot)!==outputRoot||
    outputRoot===root||outputRoot.startsWith(root+path.sep)||!/^[-a-zA-Z0-9_.]{1,128}$/.test(resourceId??''))fail();
  const outStat=fs.lstatSync(outputRoot);
  if(!outStat.isDirectory()||outStat.uid!==process.getuid()||(outStat.mode&0o777)!==0o700)fail();
  const git=(...args)=>run(root,'/usr/bin/git',args).trim();
  if(git('branch','--show-current')!=='dev'||git('status','--porcelain','--untracked-files=all'))fail();
  const head=git('rev-parse','HEAD'),tree=git('rev-parse','HEAD^{tree}');
  const files=instanceFiles(root),tracked=git('ls-tree','-r','--name-only','HEAD').split('\n').sort();
  if(!/^[a-f0-9]{40,64}$/.test(head)||!tracked.length)fail();
  const output=fs.mkdtempSync(path.join(outputRoot,'paired-'));fs.chmodSync(output,0o700);
  const src=path.join(output,'source.tar.gz'),inst=path.join(output,'instance-files.tar.gz');
  const artifacts={
    'source.tar.gz':archive(root,src,'/usr/bin/git',['archive','--format=tar.gz',head]),
    'instance-files.tar.gz':archive(root,inst,'/usr/bin/tar',['-czf','-','-C',root,...Object.keys(files)])
  };
  if(JSON.stringify(names(run(root,'/usr/bin/tar',['-tzf',src])))!==JSON.stringify(tracked)||
    JSON.stringify(names(run(root,'/usr/bin/tar',['-tzf',inst])))!==JSON.stringify(Object.keys(files).sort()))fail();
  const script=path.join(root,'server/database/development-backup.php');
  if(!fs.existsSync(script)||fs.realpathSync(script)!==script)fail();
  const tool=path.join(root,'scripts/project-env');
  if(!fs.existsSync(tool)||fs.realpathSync(tool)!==tool)fail();
  const dump = backupEnvironment + "require 'server/database/development-backup.php';";
  const report=JSON.parse(run(root,'/usr/bin/env',['python3',tool,'--root',root,'--state-root',root,'--tools','php','run','--','php','-r',dump,'--',output],{env:{...env,
    PEANUT_DEPLOYMENT_TARGET:'local-development',PEANUT_DATABASE_CONSUMER:'host',PEANUT_DATABASE_RESOURCE_ID:resourceId}}));
  artifacts['database.sql']=fileFact(path.join(output,'database.sql'));
  if(report.status!=='verified'||report.resource_id!==resourceId||report.sha256!==artifacts['database.sql'].sha256||
    report.bytes!==artifacts['database.sql'].bytes||!Number.isSafeInteger(report.tables)||report.tables<1||
    JSON.stringify(files)!==JSON.stringify(instanceFiles(root))||head!==git('rev-parse','HEAD')||
    git('status','--porcelain','--untracked-files=all'))fail();
  const receipt={status:'snapshot_verified',source_head:head,source_tree:tree,database:report,artifacts,files,
    captured_at:new Date().toISOString(),restore_verified:false};
  const fd=fs.openSync(path.join(output,'receipt.json'),'wx',0o600);
  try{fs.writeFileSync(fd,JSON.stringify(receipt,null,2)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  return {status:receipt.status,source_head:head,tables:report.tables,file_count:Object.keys(files).length,
    artifacts,receipt_sha256:hash(path.join(output,'receipt.json')),output};
}
