import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

// Read-only native Git with a deliberately conservative repository/configuration
// admission gate. Never fetch, invoke configured filters/hooks, or write index.
const safeCore=new Set(['repositoryformatversion','filemode','bare','logallrefupdates','ignorecase','precomposeunicode','autocrlf','eol','safecrlf','symlinks']);
const configAllowed=k=>k.startsWith('core.')&&safeCore.has(k.slice(5))||k==='extensions.worktreeconfig'||/^(?:branch\..+\.(?:remote|merge|pushremote|vscode-merge-base)|remote\..+\.(?:url|pushurl|fetch)|user\.(?:name|email))$/i.test(k);
const sensitive=name=>name.split('/').some(part=>/^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.git-credentials|credentials?|secrets?|private|id_rsa|id_ed25519|auth\.json|.*\.(?:pem|key|p12|pfx|kdbx))$/i.test(part)&&!/^\.env\.(?:example|template|sample)$/i.test(part));
function regular(p){try{const x=fs.lstatSync(p);return x.isFile()&&!x.isSymbolicLink()&&fs.realpathSync(p)===p;}catch{return false;}}
function directory(p){try{const x=fs.lstatSync(p);return x.isDirectory()&&!x.isSymbolicLink()&&fs.realpathSync(p)===p;}catch{return false;}}
export function nativeGitFacts(repo,root){
  const result={dirty:null,ahead:null,behind:null,upstream_checked_at:null};
  const gitDir=path.join(repo,'.git');
  if(!directory(gitDir)||!regular(path.join(gitDir,'config'))||!directory(path.join(gitDir,'objects')))return result;
  for(const rel of ['commondir','objects/info/alternates','objects/info/http-alternates','shallow'])if(fs.existsSync(path.join(gitDir,rel)))return result;
  const git=['/usr/bin/git','/usr/local/bin/git','/opt/homebrew/bin/git'].find(x=>fs.existsSync(x));
  if(!git)return result;
  const env={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_ATTR_NOSYSTEM:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:''};
  const prefix=['--no-optional-locks','--git-dir='+gitDir,'--work-tree='+repo,'-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null','-c','core.untrackedCache=false','-c','core.attributesFile=/dev/null','-c','core.excludesFile=/dev/null'];
  function run(args){const r=spawnSync(git,[...prefix,...args],{cwd:repo,env,encoding:'utf8',timeout:3000,maxBuffer:2*1024*1024});return r.error||r.status!==0?null:r.stdout;}
  // Names only, never config values or credentials. Reject any unknown key,
  // includes, filters, external commands and partial-clone configuration.
  const raw=run(['config','--local','--no-includes','--name-only','--null','--list']);
  if(raw===null||raw.split('\0').filter(Boolean).some(k=>!configAllowed(k)))return result;
  const worktreeConfig=path.join(gitDir,'config.worktree');
  if(fs.existsSync(worktreeConfig)){
    if(!regular(worktreeConfig))return result;
    const w=run(['config','--worktree','--no-includes','--name-only','--null','--list']);
    if(w===null||w.split('\0').filter(Boolean).some(k=>!configAllowed(k)))return result;
  }
  const relative=path.relative(repo,root);
  if(relative.startsWith('..'+path.sep)||path.isAbsolute(relative))return result;
  const args=['--',relative||'.'];
  const files=run(['ls-files','-z','--cached',...args]);
  if(files!==null&&!files.split('\0').filter(Boolean).some(sensitive)){
    const status=run(['status','--porcelain=v1','-z','--untracked-files=normal','--ignore-submodules=all','--no-renames',...args]);
    if(status!==null)result.dirty=status.length>0;
  }
  // Cached local upstream ref only, no remote communication. No upstream is unknown.
  const counts=run(['rev-list','--left-right','--count','HEAD...@{upstream}']);
  const m=counts?.trim().match(/^(\d+)\s+(\d+)$/);
  if(m&&Number.isSafeInteger(Number(m[1]))&&Number.isSafeInteger(Number(m[2]))){
    result.ahead=Number(m[1]);result.behind=Number(m[2]);result.upstream_checked_at=Math.floor(Date.now()/1000);
  }
  return result;
}
