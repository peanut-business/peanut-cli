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
export function nativeGitFacts(repo,root,{strict=false,localChanges=false}={}){
  const result={dirty:null,dirty_file_count:null,ahead:null,behind:null,upstream_checked_at:null};
  const gitDir=path.join(repo,'.git');
  if(strict&&repo!==root)return result;
  if(!directory(gitDir)||!regular(path.join(gitDir,'config'))||!directory(path.join(gitDir,'objects')))return result;
  for(const rel of ['commondir','objects/info/alternates','objects/info/http-alternates','shallow'])if(fs.existsSync(path.join(gitDir,rel)))return result;
  const git=['/usr/bin/git','/usr/local/bin/git','/opt/homebrew/bin/git'].find(x=>fs.existsSync(x));
  if(!git)return result;
  const env={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_ATTR_NOSYSTEM:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:''};
  const prefix=['--no-optional-locks','--git-dir='+gitDir,'--work-tree='+repo,'-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null','-c','core.untrackedCache=false','-c','core.attributesFile=/dev/null','-c','core.excludesFile=/dev/null'];
  // Managed scaffold baselines can make even a clean index exceed 2 MiB.
  // Allow bounded larger index listings only; incomplete probes still fail closed.
  function run(args){const r=spawnSync(git,[...prefix,...args],{cwd:repo,env,encoding:'utf8',timeout:3000,maxBuffer:(args[0]==='ls-files'?16:2)*1024*1024});return r.error||r.status!==0?null:r.stdout;}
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
  if(strict){
    if(run(['symbolic-ref','--quiet','HEAD'])?.trim()!=='refs/heads/dev')return result;
    const head=run(['rev-parse','--verify','HEAD'])?.trim();
    if(!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head??''))return result;
    result.head=head;
    // The ordinary observation may describe a subdirectory. A maintenance
    // qualification must instead cover the complete independent worktree.
    // Unknown index states, submodules, hidden paths and interrupted Git
    // operations are deliberately not declared clean.
    for(const name of ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','REBASE_HEAD','rebase-merge','rebase-apply','sequencer','BISECT_LOG','index.lock']){
      if(fs.existsSync(path.join(gitDir,name)))return result;
    }
    const staged=run(['ls-files','--stage','-z',...args]);
    const flags=run(['ls-files','-v','-z',...args]);
    if(staged===null||flags===null||staged.split('\0').filter(Boolean).some(x=>!/^100(?:644|755) [a-f0-9]{40,64} 0\t/.test(x))||
      flags.split('\0').filter(Boolean).some(x=>!x.startsWith('H ')))return result;
  }
  const files=run(['ls-files','-z','--cached',...args]);
  if(files!==null&&!files.split('\0').filter(Boolean).some(sensitive)){
    const status=run(['status','--porcelain=v1','-z','--untracked-files=all',strict?'--ignore-submodules=none':'--ignore-submodules=all','--no-renames',...args]);
    if(status!==null){
      result.dirty=status.length>0;
      // No renames: one NUL-delimited porcelain record per changed path.
      // Never upload path names; only the bounded count is public evidence.
      result.dirty_file_count=status.split('\0').filter(Boolean).length;
      // Only local qualification consumes paths. Never request this option
      // from an observation producer, or serialize this result on the wire.
      if(strict&&localChanges){
        const rows=status.split('\0').filter(Boolean);
        if(rows.some(x=>x.length<4||x[2]!==' '||![' M',' D','??'].includes(x.slice(0,2))||sensitive(x.slice(3))))return {...result,dirty:null};
        result.local_changed_paths=rows.map(x=>x.slice(3));
      }
    }
  }
  // Cached local upstream ref only, no remote communication. No upstream is unknown.
  const counts=run(['rev-list','--left-right','--count','HEAD...@{upstream}']);
  const m=counts?.trim().match(/^(\d+)\s+(\d+)$/);
  if(m&&Number.isSafeInteger(Number(m[1]))&&Number.isSafeInteger(Number(m[2]))){
    result.ahead=Number(m[1]);result.behind=Number(m[2]);result.upstream_checked_at=Math.floor(Date.now()/1000);
  }
  return result;
}
