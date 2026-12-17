import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';

// Read-only native Git with a deliberately conservative repository/configuration
// admission gate. Never fetch, invoke configured filters/hooks, or write index.
const safeCore=new Set(['repositoryformatversion','filemode','bare','logallrefupdates','ignorecase','precomposeunicode','autocrlf','eol','safecrlf','symlinks']);
const configAllowed=k=>k.startsWith('core.')&&safeCore.has(k.slice(5))||k==='extensions.worktreeconfig'||/^(?:branch\..+\.(?:remote|merge|pushremote|vscode-merge-base)|remote\..+\.(?:url|pushurl|fetch)|user\.(?:name|email))$/i.test(k);
const sensitive=name=>name.split('/').some(part=>/^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.git-credentials|credentials?|secrets?|private|id_rsa|id_ed25519|auth\.json|.*\.(?:pem|key|p12|pfx|kdbx))$/i.test(part)&&!/^\.env\.(?:example|template|sample)$/i.test(part));
function regular(p){try{const x=fs.lstatSync(p);return x.isFile()&&!x.isSymbolicLink()&&fs.realpathSync(p)===p;}catch{return false;}}
function directory(p){try{const x=fs.lstatSync(p);return x.isDirectory()&&!x.isSymbolicLink()&&fs.realpathSync(p)===p;}catch{return false;}}
function probe(repo,root,{strict=false,localChanges=false,review=false,commit=null}={}){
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
      if(strict&&review){
        // Explicit local review only: never serialize this branch on the
        // observation protocol. Bind HEAD, index and exact worktree bytes.
        const rows=status.split('\0').filter(Boolean);
        if(rows.length>128)return result;
        const indexPath=path.join(gitDir,'index');
        if(!regular(indexPath))return result;
        const hash=b=>createHash('sha256').update(b).digest('hex');
        if(fs.statSync(indexPath).size>16*1024*1024)return result;
        const indexBefore=hash(fs.readFileSync(indexPath));
        let total=0;
        const changes=[];
        for(const row of rows){
          const xy=row.slice(0,2),rel=row.slice(3);
          if(row[2]!==' '||!(xy==='??'||/^[ AMD][ MD]$/.test(xy)&&xy!=='  ')||
            !rel||rel.length>512||/^[A-Za-z]:/.test(rel)||/[\x00-\x1f\x7f\\]/.test(rel)||path.isAbsolute(rel)||
            rel.split('/').some(x=>!x||x==='.'||x==='..'||['.git','.local','node_modules','vendor'].includes(x.toLowerCase()))||
            sensitive(rel)||/^server\/config\/(?:local(?:\/|$)|peanut\.local\.php$)/i.test(rel)||/^\.peanut\/upgrades(?:\/|$)/i.test(rel))return result;
          const absolute=path.join(root,rel);
          // No symlink traversal, external files, or directories. A missing
          // file is eligible only when the worktree/index reports deletion.
          let content=null,contentMode=null;
          try{
            if(!regular(absolute))throw Error('not regular');
            const fd=fs.openSync(absolute,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
            try{
              const st=fs.fstatSync(fd);
              if(!st.isFile()||st.size>2*1024*1024||total+st.size>16*1024*1024)return result;
              const bytes=fs.readFileSync(fd);
              if(bytes.length!==st.size||bytes.includes(0))return result;
              total+=bytes.length;content=hash(bytes);contentMode=(st.mode&0o100)?'100755':'100644';
            }finally{fs.closeSync(fd);}
          }catch{
            if(fs.existsSync(absolute)||!xy.includes('D')||!directory(path.dirname(absolute)))return result;
          }
          // Literal pathspec, no external diff or text conversion, no raw
          // patch contents in the result. Both staged and unstaged changes
          // have their own digests so a changed index invalidates a review.
          const literal=':(literal)'+rel;
          const stagedPatch=run(['diff','--cached','--no-ext-diff','--no-textconv','--binary','HEAD','--',literal]);
          const worktreePatch=run(['diff','--no-ext-diff','--no-textconv','--binary','--',literal]);
          if(stagedPatch===null||worktreePatch===null)return result;
          changes.push({path:rel,index_status:xy[0],worktree_status:xy[1],content_sha256:content,content_mode:contentMode,
            staged_sha256:hash(stagedPatch),worktree_sha256:hash(worktreePatch)});
        }
        if(run(['rev-parse','--verify','HEAD'])?.trim()!==result.head||
          run(['symbolic-ref','--quiet','HEAD'])?.trim()!=='refs/heads/dev'||
          hash(fs.readFileSync(indexPath))!==indexBefore||
          run(['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none','--no-renames',...args])!==status)return result;
        // Recheck worktree bytes after all probes, not merely the dirty count.
        for(const entry of changes){
          const absolute=path.join(root,entry.path);
          if(entry.content_sha256===null){if(fs.existsSync(absolute))return result;}
          else {
            if(!regular(absolute))return result;
            const fd=fs.openSync(absolute,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
            try{
              const st=fs.fstatSync(fd);
              if(!st.isFile()||st.size>2*1024*1024||((st.mode&0o100)?'100755':'100644')!==entry.content_mode||hash(fs.readFileSync(fd))!==entry.content_sha256)return result;
            }finally{fs.closeSync(fd);}
          }
        }
        const snapshot={head:result.head,index_sha256:indexBefore,changes};
        result.review={...snapshot,review_sha256:hash(JSON.stringify(snapshot))};
        if(commit!==null){
          // Native write adapter. Call only under an exclusive maintenance
          // lease with explicit consent; it is NOT a remotely dispatched
          // action yet. No staging, commit or push is inferred from a review.
          const rejected=code=>{result.commit={phase:'blocked_no_change',code};return result;};
          if(commit.review_sha256!==result.review.review_sha256)return rejected('DEV_GIT_REVIEW_CHANGED');
          if(!Array.isArray(commit.paths)||commit.paths.length===0||commit.paths.length>128||
             commit.paths.some(x=>typeof x!=='string')||new Set(commit.paths).size!==commit.paths.length||
             typeof commit.message!=='string'||!commit.message.trim()||commit.message.length>200||
             /[\x00-\x1f\x7f]/.test(commit.message))return rejected('DEV_GIT_SELECTION_INVALID');
          const selected=new Set(commit.paths),chosen=changes.filter(x=>selected.has(x.path));
          if(chosen.length!==selected.size||changes.some(x=>x.index_status!==' '&&x.index_status!=='?'&&!selected.has(x.path))||
             chosen.some(x=>x.index_status!==' '&&x.index_status!=='?'&&x.worktree_status!==' '))return rejected('DEV_GIT_SELECTION_INVALID');
          // Do not bypass configured hooks. Unknown active hooks or
          // transformations require the developer's normal local Git flow.
          const hooks=path.join(gitDir,'hooks');
          if(fs.existsSync(hooks)){
            if(!directory(hooks))return rejected('DEV_GIT_HOOKS_REQUIRE_LOCAL');
            for(const name of fs.readdirSync(hooks)){
              if(name.endsWith('.sample'))continue;
              const h=fs.lstatSync(path.join(hooks,name));
              if(!h.isFile()||h.isSymbolicLink()||(h.mode&0o111))return rejected('DEV_GIT_HOOKS_REQUIRE_LOCAL');
            }
          }
          const writePrefix=prefix.filter((x,i)=>x!=='core.hooksPath=/dev/null'&&!(x==='-c'&&prefix[i+1]==='core.hooksPath=/dev/null'));
          const native=(argv,binary=false)=>{
            const r=spawnSync(git,[...writePrefix,...argv],{cwd:repo,env,encoding:binary?null:'utf8',timeout:30000,maxBuffer:16*1024*1024});
            return r.error||r.status!==0?null:r.stdout;
          };
          if(native(['var','GIT_AUTHOR_IDENT'])===null||native(['var','GIT_COMMITTER_IDENT'])===null)return rejected('DEV_GIT_IDENTITY_REQUIRED');
          const literal=commit.paths.map(x=>':(literal)'+x);
          const afterFailure=code=>{
            const head=run(['rev-parse','--verify','HEAD'])?.trim();
            result.commit={phase:head===result.head?'staged_pending':'outcome_unknown',code};
            return result;
          };
          // Explicit pathspec only. If Git fails after staging, preserve the
          // index and report it; never reset or retry a mutation silently.
          if(native(['add','--all','--',...literal])===null)return afterFailure('DEV_GIT_STAGE_FAILED');
          const stagedPaths=run(['diff','--cached','--name-only','--no-renames','-z','HEAD','--']);
          const actual=stagedPaths?.split('\0').filter(Boolean);
          if(!actual||actual.length!==selected.size||actual.some(x=>!selected.has(x))||
             run(['rev-parse','--verify','HEAD'])?.trim()!==result.head)return afterFailure('DEV_GIT_STAGE_MISMATCH');
          for(const entry of chosen){
            const rawStage=run(['ls-files','--stage','-z','--',':(literal)'+entry.path]);
            if(rawStage===null)return afterFailure('DEV_GIT_STAGE_MISMATCH');
            if(entry.content_sha256===null){if(rawStage!=='')return afterFailure('DEV_GIT_STAGE_MISMATCH');continue;}
            const m=rawStage.match(/^(100(?:644|755)) ([a-f0-9]{40,64}) 0\t([^\0]+)\0$/);
            if(!m||m[1]!==entry.content_mode||m[3]!==entry.path)return afterFailure('DEV_GIT_STAGE_MISMATCH');
            const blob=native(['cat-file','blob',m[2]],true);
            if(blob===null||hash(blob)!==entry.content_sha256)return afterFailure('DEV_GIT_STAGE_MISMATCH');
          }
          if(native(['diff','--cached','--check','HEAD','--'])===null)return afterFailure('DEV_GIT_DIFF_CHECK_FAILED');
          const tree=native(['write-tree'])?.trim();
          if(!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(tree??'')||
             run(['rev-parse','--verify','HEAD'])?.trim()!==result.head)return afterFailure('DEV_GIT_STAGE_MISMATCH');
          if(native(['commit','-m',commit.message])===null)return afterFailure('DEV_GIT_COMMIT_FAILED');
          const head=run(['rev-parse','--verify','HEAD'])?.trim();
          if(!head||head===result.head||run(['rev-parse','HEAD^'])?.trim()!==result.head||
             run(['rev-parse','HEAD^{tree}'])?.trim()!==tree||
             run(['symbolic-ref','--quiet','HEAD'])?.trim()!=='refs/heads/dev'){
            result.commit={phase:'outcome_unknown',code:'DEV_GIT_COMMIT_VERIFY_FAILED'};return result;
          }
          result.commit={phase:'committed',previous_head:result.head,head,tree,file_count:selected.size};
        }

      }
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

export function nativeGitFacts(repo,root,{strict=false,localChanges=false}={}){
  return probe(repo,root,{strict,localChanges});
}
export function nativeGitReview(root){
  const result=probe(root,root,{strict:true,review:true});
  if(!result.review)throw Error('DEV_GIT_REVIEW_UNAVAILABLE');
  return {...result.review,dirty:result.dirty,dirty_file_count:result.dirty_file_count,
    ahead:result.ahead,behind:result.behind,upstream_checked_at:result.upstream_checked_at};
}

// Internal, exclusive-lease consumer. Not exposed as a command or wire task.
// The eventual caller must obtain fresh explicit content-review consent,
// persist intent and reconcile any staged_pending/outcome_unknown result.
export function nativeGitCommit(root,consent){
  if(!consent||consent.confirm!==true)return {phase:'blocked_no_change',code:'DEV_GIT_CONFIRM_REQUIRED'};
  const result=probe(root,root,{strict:true,review:true,commit:consent});
  return result.commit??{phase:'blocked_no_change',code:'DEV_GIT_REVIEW_UNAVAILABLE'};
}
