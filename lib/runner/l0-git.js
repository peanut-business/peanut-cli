import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';

// Read-only native Git with a deliberately conservative repository/configuration
// admission gate. Never fetch, invoke configured filters/hooks, or write index.
const safeCore=new Set(['repositoryformatversion','filemode','bare','logallrefupdates','ignorecase','precomposeunicode','autocrlf','eol','safecrlf','symlinks']);
const configAllowed=k=>k.startsWith('core.')&&safeCore.has(k.slice(5))||k==='extensions.worktreeconfig'||/^(?:branch\..+\.(?:remote|merge|pushremote|vscode-merge-base)|remote\..+\.(?:url|pushurl|fetch)|user\.(?:name|email))$/i.test(k);
const sensitive=name=>name.split('/').some(part=>/^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.git-credentials|credentials?|secrets?|private|id_rsa|id_ed25519|auth\.json|.*\.(?:pem|key|p12|pfx|kdbx))$/i.test(part)&&!/^\.env\.(?:example|template|sample)$/i.test(part));
// These exact scaffold fixtures contain no instance configuration. Admit only
// their known byte sequence in both index and worktree, not arbitrary .env
// or private files. They remain forbidden as review/commit/diff selections.
const publicFixtures=new Map([
  ['server/storage/private/.gitkeep',''],
  ['web/.env.multi-tenant','VITE_API_BASE_URL=\nVITE_DEPLOYMENT_MODE=multi-tenant\n'],
  ['web/.env.standalone','VITE_API_BASE_URL=\nVITE_DEPLOYMENT_MODE=standalone\n'],
]);
// Generated public API descriptions can exceed the ordinary review cap.
// Only admit these exact paths up to 8 MiB, with the same total and digest checks.
const reviewFileLimit=rel=>['server/generated/openapi.json','server/generated/api-catalog.json','web/src/generated/openapi.d.ts'].includes(rel)?8*1024*1024:2*1024*1024;
function regular(p){try{const x=fs.lstatSync(p);return x.isFile()&&!x.isSymbolicLink()&&fs.realpathSync(p)===p;}catch{return false;}}
function directory(p){try{const x=fs.lstatSync(p);return x.isDirectory()&&!x.isSymbolicLink()&&fs.realpathSync(p)===p;}catch{return false;}}
function probe(repo,root,{strict=false,localChanges=false,review=false,commit=null,diff=null,verifyUpgrade=null}={}){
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
    result.branch='dev';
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
  function safeFixture(name){
    const known=publicFixtures.get(name);
    if(known===undefined)return false;
    const bytes=Buffer.from(known),absolute=path.join(repo,name);
    const object=Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes]);
    const row=run(['ls-files','--stage','-z','--',':(literal)'+name]);
    if(!['sha1','sha256'].some(alg=>row==='100644 '+createHash(alg).update(object).digest('hex')+' 0\t'+name+'\0'))return false;
    if(!regular(absolute))return false;
    try{
      const fd=fs.openSync(absolute,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
      try{
        const st=fs.fstatSync(fd);
        return st.isFile()&&st.size===bytes.length&&fs.readFileSync(fd).equals(bytes);
      }finally{fs.closeSync(fd);}
    }catch{return false;}
  }
  if(files!==null&&!files.split('\0').filter(Boolean).some(name=>sensitive(name)&&!safeFixture(name))){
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
        let rows=status.split('\0').filter(Boolean);
        const baseline = '.peanut/scaffold-baseline';
        const generated = rows.filter(row => row.slice(3).startsWith(baseline + '/'));
        let sealed = null;
        if (generated.length && verifyUpgrade) {
          try { sealed = verifyUpgrade(result.head); }
          catch { return result; }
        }
        const baselineEntries = [];
        if (sealed) {
          for (const row of generated) {
            const name = row.slice(3);
            const state = sealed.get(name);
            if (!state || sensitive(name) || row.slice(0,3) !== (state.present ? '?? ' : ' D ')) return result;
            baselineEntries.push({path:name, content_sha256:state.sha256,
              content_mode:state.present ? (state.mode & 0o100 ? '100755' : '100644') : null});
          }
          rows = rows.filter(row => !row.slice(3).startsWith(baseline + '/'));
          if (rows.some(row => row.slice(3) === baseline)) return result;
        }
        if(rows.length + (sealed ? 1 : 0) > 128)return result;
        const indexPath=path.join(gitDir,'index');
        if(!regular(indexPath))return result;
        const hash=b=>createHash('sha256').update(b).digest('hex');
        if(fs.statSync(indexPath).size>16*1024*1024)return result;
        const indexBefore=hash(fs.readFileSync(indexPath));
        const limit = name => sealed?.has(name) && name === 'RELEASE_SBOM.spdx.json'
          ? 8 * 1024 * 1024 : reviewFileLimit(name);
        let total=0;
        const changes=[];
        let selectedDiff=null;
        for(const row of rows){
          const xy=row.slice(0,2),rel=row.slice(3);
          if(row[2]!==' '||!(xy==='??'||/^[ AMD][ MD]$/.test(xy)&&xy!=='  ')||
            !rel||rel.length>512||/^[A-Za-z]:/.test(rel)||/[\x00-\x1f\x7f\\]/.test(rel)||path.isAbsolute(rel)||
            rel.split('/').some(x=>!x||x==='.'||x==='..'||['.git','.local','node_modules','vendor'].includes(x.toLowerCase()))||
            sensitive(rel)||/^server\/config\/(?:local(?:\/|$)|peanut\.local\.php$)/i.test(rel)||/^\.peanut\/upgrades(?:\/|$)/i.test(rel))return result;
          const absolute=path.join(root,rel);
          // No symlink traversal, external files, or directories. A missing
          // file is eligible only when the worktree/index reports deletion.
          let content=null,contentMode=null,selectedText=null;
          try{
            if(!regular(absolute))throw Error('not regular');
            const fd=fs.openSync(absolute,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
            try{
              const st=fs.fstatSync(fd);
              if(!st.isFile()||st.size>limit(rel)||total+st.size>16*1024*1024)return result;
              const bytes=fs.readFileSync(fd);
              if(bytes.length!==st.size||bytes.includes(0))return result;
              total+=bytes.length;content=hash(bytes);contentMode=(st.mode&0o100)?'100755':'100644';
              if(diff?.path===rel)selectedText=bytes.toString('utf8');
            }finally{fs.closeSync(fd);}
          }catch{
            if(fs.existsSync(absolute)||!xy.includes('D')||!directory(path.dirname(absolute)))return result;
          }
          // Literal pathspec, no external diff or text conversion, no raw
          // patch contents in the result. Both staged and unstaged changes
          // have their own digests so a changed index invalidates a review.
          const literal=':(literal)'+rel;
          const flags=['--no-ext-diff','--no-textconv','--no-renames','--no-color','--unified=0','--binary'];
          const stagedPatch=run(['diff','--cached',...flags,'HEAD','--',literal]);
          const isInventory = sealed?.has(rel) && rel === 'RELEASE_SBOM.spdx.json';
          if (isInventory && (content !== sealed.get(rel).sha256 || xy !== ' M' || diff?.path === rel)) return result;
          const worktreePatch=isInventory ? content : run(['diff',...flags,'--',literal]);
          if(stagedPatch===null||worktreePatch===null)return result;
          if(diff?.path===rel){
            const staged=stagedPatch;
            const worktree=xy==='??'&&selectedText!==null
              ?selectedText.replace(/\n$/,'').split('\n').filter((line,i)=>line!==''||i!==0||selectedText!=='').map(line=>'+'+line).join('\n')
              :worktreePatch;
            if(staged!==null&&worktree!==null)selectedDiff={path:rel,staged,worktree};
          }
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
              if(!st.isFile()||st.size>limit(entry.path)||((st.mode&0o100)?'100755':'100644')!==entry.content_mode||hash(fs.readFileSync(fd))!==entry.content_sha256)return result;
            }finally{fs.closeSync(fd);}
          }
        }
        if (sealed) {
          let current;
          try { current = verifyUpgrade(result.head); }
          catch { return result; }
          if (!current || baselineEntries.some(entry => current.get(entry.path)?.sha256 !== entry.content_sha256)) return result;
          changes.push({path:baseline,index_status:' ',worktree_status:'M',members:baselineEntries});
        }
        const snapshot={head:result.head,index_sha256:indexBefore,changes};
        result.review={...snapshot,review_sha256:hash(JSON.stringify(snapshot))};
        if(diff!==null&&diff.review_sha256===result.review.review_sha256&&selectedDiff){
          result.diff=selectedDiff;
        }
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
          // A partial baseline commit would strand the remaining upgrade on a new HEAD.
          if (sealed && changes.some(entry => (entry.members || sealed.has(entry.path)) && !selected.has(entry.path)))
            return rejected('DEV_GIT_SELECTION_INVALID');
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
          const expanded = chosen.flatMap(entry => entry.members ?? [entry]);
          const selectedFiles = new Set(expanded.map(entry => entry.path));
          const literal=[...selectedFiles].map(x=>':(literal)'+x);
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
          if(!actual||actual.length!==selectedFiles.size||actual.some(x=>!selectedFiles.has(x))||
             run(['rev-parse','--verify','HEAD'])?.trim()!==result.head)return afterFailure('DEV_GIT_STAGE_MISMATCH');
          if (sealed && selected.has(baseline)) {
            const index = run(['ls-files','--stage','-z','--',':(literal)'+baseline]);
            if (index === null) return afterFailure('DEV_GIT_STAGE_MISMATCH');
            const staged = new Map();
            for (const row of index.split('\0').filter(Boolean)) {
              const match = row.match(/^(100(?:644|755)) ([a-f0-9]{40,64}) 0\t(.+)$/);
              if (!match || staged.has(match[3])) return afterFailure('DEV_GIT_STAGE_MISMATCH');
              staged.set(match[3], match);
            }
            for (const entry of baselineEntries) {
              const match = staged.get(entry.path);
              if (entry.content_sha256 === null) {
                if (match) return afterFailure('DEV_GIT_STAGE_MISMATCH');
                continue;
              }
              if (!match || match[1] !== entry.content_mode) return afterFailure('DEV_GIT_STAGE_MISMATCH');
              const file = path.join(root, entry.path);
              if (!regular(file)) return afterFailure('DEV_GIT_STAGE_MISMATCH');
              const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
              let bytes;
              try {
                const stat = fs.fstatSync(fd);
                if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024)
                  return afterFailure('DEV_GIT_STAGE_MISMATCH');
                bytes = fs.readFileSync(fd);
              } finally { fs.closeSync(fd); }
              const blob = createHash(match[2].length === 40 ? 'sha1' : 'sha256')
                .update('blob '+bytes.length+'\0').update(bytes).digest('hex');
              if (hash(bytes) !== entry.content_sha256 || blob !== match[2]) return afterFailure('DEV_GIT_STAGE_MISMATCH');
            }
          }
          for(const entry of chosen){
            if (entry.members) continue;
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
export function nativeGitReview(root,verifyUpgrade=null){
  const result=probe(root,root,{strict:true,review:true,verifyUpgrade});
  if(!result.review)throw Error('DEV_GIT_REVIEW_UNAVAILABLE');
  return {...result.review,dirty:result.dirty,dirty_file_count:result.dirty_file_count,
    ahead:result.ahead,behind:result.behind,upstream_checked_at:result.upstream_checked_at};
}

// Explicit single-file local review. No upload, staging or mutation.
export function nativeGitDiff(root,selection,verifyUpgrade=null){
  if(!selection||typeof selection.path!=='string'||!/^[a-f0-9]{64}$/.test(selection.review_sha256??''))throw Error('DEV_GIT_SELECTION_INVALID');
  const result=probe(root,root,{strict:true,review:true,verifyUpgrade,diff:selection});
  if(!result.review||result.review.review_sha256!==selection.review_sha256)throw Error('DEV_GIT_REVIEW_CHANGED');
  if(!result.diff||Buffer.byteLength(result.diff.staged)+Buffer.byteLength(result.diff.worktree)>32768||
    /[\x00\x1b\ufffd]|GIT binary patch|Binary files /.test(result.diff.staged+result.diff.worktree))throw Error('DEV_GIT_DIFF_UNAVAILABLE');
  return result.diff;
}

// Explicit selected-file review for the paired center. Never transmit a
// sensitive path, binary patch, large patch or likely credential literal.
// The user must separately consent to transfer; this is not a secret scanner.
export function centerGitDiff(root,selection,verifyUpgrade=null){
  if(selection?.confirm!==true||!/[.](?:php|ts|tsx|js|mjs|vue|json|ya?ml|md|css|scss|sql|py|sh|txt|html|xml|lock)$/i.test(selection.path??''))throw Error('DEV_GIT_DIFF_REQUIRES_LOCAL_REVIEW');
  const diff=nativeGitDiff(root,selection,verifyUpgrade);
  const text=diff.staged+'\n'+diff.worktree;
  if(Buffer.byteLength(text)>16384||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]{12,}|\bAKIA[A-Z0-9]{12,}|:\/\/[^\s/:]+:[^\s/@]+@|(?:password|passwd|secret|api[_-]?key|access[_-]?token|authorization)\s*['"]?\s*(?::|=>|=)\s*['"][^'"]{4,}/i.test(text))throw Error('DEV_GIT_DIFF_REQUIRES_LOCAL_REVIEW');
  return diff;
}

// Internal, exclusive-lease consumer. Not exposed as a command or wire task.
// The eventual caller must obtain fresh explicit content-review consent,
// persist intent and reconcile any staged_pending/outcome_unknown result.
export function nativeGitCommit(root,consent,verifyUpgrade=null){
  if(!consent||consent.confirm!==true)return {phase:'blocked_no_change',code:'DEV_GIT_CONFIRM_REQUIRED'};
  const result=probe(root,root,{strict:true,review:true,verifyUpgrade,commit:consent});
  return result.commit??{phase:'blocked_no_change',code:'DEV_GIT_REVIEW_UNAVAILABLE'};
}

// The same checkout path is used by remote delivery and local Git fixtures.
export function nativeGitFastForward({run,fact,remote,source,target,ahead}){
  const action='sync';
  const block=code=>({action,phase:'blocked_no_change',source_head:source,code});
  const unknown=()=>({action,phase:'outcome_unknown',source_head:source,code:'DEV_GIT_SYNC_UNVERIFIED'});
  const before=fact();
  if(before.head!==source||before.dirty!==false||remote()!==target)return block('DEV_GIT_REVIEW_CHANGED');
  if(ahead!==0||run(['merge-base','--is-ancestor',source,target])===null)return block('DEV_GIT_NOT_FAST_FORWARD');
  const delta=run(['diff','--no-ext-diff','--no-textconv','--name-only','--no-renames','-z',source,target,'--']);
  if(delta===null||delta.split('\0').filter(Boolean).some(p=>sensitive(p)||p.startsWith('.peanut/upgrades/')||p.split('/').some(x=>['.git','.local','node_modules','vendor'].includes(x))))return block('DEV_GIT_REMOTE_REVIEW_REQUIRED');
  const tree=run(['ls-tree','-r','-z',target]);
  if(tree===null||tree.split('\0').filter(Boolean).some(x=>!/^100(?:644|755) blob [a-f0-9]{40,64}\t/.test(x)))return block('DEV_GIT_REMOTE_REVIEW_REQUIRED');
  if(source!==target&&run(['merge','--ff-only','--no-overwrite-ignore',target],45000)===null)return unknown();
  const current=fact();if(current.head!==target||current.dirty!==false||remote()!==target)return unknown();
  return {action,phase:'synchronized',source_head:source,head:target,remote_head:target,ahead:0,behind:0};
}

// Native fixed-ref Git delivery. A locally admitted repository slug (never
// supplied by a center task) pins origin. Only GitHub SSH transport is
// supported in this candidate; no credential helper, arbitrary URL, force
// refspec, tags, submodule recursion or automatic conflict resolution.
export function nativeGitDelivery(root,intent,origin,verifyUpgrade=null){
  const action=intent?.action,source=intent?.head;
  const block=code=>({action,phase:'blocked_no_change',source_head:source,code});
  const unknown=code=>({action,phase:'outcome_unknown',source_head:source,code});
  const ok=(phase,head,extra={})=>({action,phase,source_head:source,head,...extra});
  if(intent?.confirm!==true||!['commit','fetch','sync','push'].includes(action)||!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(source??''))return block('DEV_GIT_SELECTION_INVALID');
  const fact=()=>nativeGitFacts(root,root,{strict:true});
  const before=fact();
  if(before.head!==source||before.dirty===null)return block('DEV_GIT_REVIEW_CHANGED');
  if(action==='commit'){
    const result=nativeGitCommit(root,intent,verifyUpgrade);
    if(result.phase==='committed')return ok('committed',result.head,{file_count:result.file_count});
    return {action,phase:result.phase,source_head:source,code:result.code};
  }
  if(before.dirty!==false)return block('DEV_GIT_DIRTY');
  if(typeof origin!=='string'||! /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(origin))return block('DEV_GIT_REMOTE_UNREGISTERED');
  const gitDir=path.join(root,'.git'),git=['/usr/bin/git','/usr/local/bin/git','/opt/homebrew/bin/git'].find(x=>fs.existsSync(x));
  const hooks=path.join(gitDir,'hooks');
  if(fs.existsSync(hooks)){
    if(!directory(hooks))return block('DEV_GIT_HOOKS_REQUIRE_LOCAL');
    for(const name of fs.readdirSync(hooks)){
      if(name.endsWith('.sample'))continue;
      const st=fs.lstatSync(path.join(hooks,name));
      if(!st.isFile()||st.isSymbolicLink()||(st.mode&0o111))return block('DEV_GIT_HOOKS_REQUIRE_LOCAL');
    }
  }
  const env={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME,LANG:'C',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_ATTR_NOSYSTEM:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'ssh',GIT_SSH_COMMAND:'/usr/bin/ssh -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8',...(process.env.SSH_AUTH_SOCK?{SSH_AUTH_SOCK:process.env.SSH_AUTH_SOCK}:{})};
  const prefix=['--git-dir='+gitDir,'--work-tree='+root,'-c','core.fsmonitor=false','-c','core.untrackedCache=false','-c','core.attributesFile=/dev/null','-c','core.excludesFile=/dev/null','-c','credential.helper='];
  const run=(args,timeout=5000)=>{const x=spawnSync(git,[...prefix,...args],{cwd:root,env,encoding:'utf8',timeout,maxBuffer:16*1024*1024});return !x.error&&!x.signal&&x.status===0?x.stdout:null;};
  const url='git@github.com:'+origin+'.git';
  const originUrls=run(['remote','get-url','--all','origin'])?.trim().split('\n');
  const pushUrls=run(['remote','get-url','--push','--all','origin'])?.trim().split('\n');
  const sameUrl=xs=>xs?.length===1&&[url,'ssh://git@github.com/'+origin+'.git'].includes(xs[0]);
  if(!sameUrl(originUrls)||!sameUrl(pushUrls)||run(['rev-parse','--symbolic-full-name','@{upstream}'])?.trim()!=='refs/remotes/origin/dev')return block('DEV_GIT_REMOTE_MISMATCH');
  const ref='refs/heads/dev',tracking='refs/remotes/origin/dev';
  const remote=()=>{const m=run(['ls-remote','--exit-code','--heads',url,ref],25000)?.trim().match(/^([a-f0-9]{40}|[a-f0-9]{64})\trefs\/heads\/dev$/);return m?.[1]??null;};
  const target=remote();if(!target)return block('DEV_GIT_REMOTE_UNAVAILABLE');
  const trackingHead=()=>run(['rev-parse','--verify',tracking])?.trim()??null;
  const ancestor=(a,b)=>run(['merge-base','--is-ancestor',a,b])!==null;
  const counts=(head,r)=>{const m=run(['rev-list','--left-right','--count',head+'...'+r])?.trim().match(/^(\d+)\s+(\d+)$/);return m?{ahead:Number(m[1]),behind:Number(m[2])}:null;};
  if(action==='fetch'){
    if(run(['fetch','--no-tags','--no-recurse-submodules','--no-write-fetch-head',url,ref+':'+tracking],45000)===null)return unknown('DEV_GIT_FETCH_UNVERIFIED');
    const current=fact(),after=remote(),n=counts(source,target);
    if(current.head!==source||current.dirty!==false||after!==target||trackingHead()!==target||!n)return unknown('DEV_GIT_FETCH_UNVERIFIED');
    return ok('fetched',source,{remote_head:target,...n});
  }
  if(intent.remote_head!==target||trackingHead()!==target)return block('DEV_GIT_REMOTE_CHANGED');
  const n=counts(source,target);if(!n)return block('DEV_GIT_REMOTE_UNAVAILABLE');
  if(action==='sync')return nativeGitFastForward({run,fact,remote,source,target,ahead:n.ahead});
  // Inspect the whole changed path set before any checkout or upload. Remote
  // history must not introduce protected paths or native operation state.
  const delta=run(['diff','--no-ext-diff','--no-textconv','--name-only','--no-renames','-z',source,target,'--']);
  if(delta===null||delta.split('\0').filter(Boolean).some(p=>sensitive(p)||p.startsWith('.peanut/upgrades/')||p.split('/').some(x=>['.git','.local','node_modules','vendor'].includes(x))))return block('DEV_GIT_REMOTE_REVIEW_REQUIRED');
  if(n.behind!==0||!ancestor(target,source))return block('DEV_GIT_NOT_FAST_FORWARD');
  const history=run(['rev-list','--max-count=129',target+'..'+source]);
  const commits=history?.trim().split('\n').filter(Boolean);
  if(!commits||commits.length>128||commits.some(c=>!/^[a-f0-9]{40,64}$/.test(c)))return block('DEV_GIT_REMOTE_REVIEW_REQUIRED');
  for(const c of commits){
    const changed=run(['diff-tree','-m','--root','--no-commit-id','--name-only','--no-renames','-r','-z',c]);
    if(changed===null||changed.split('\0').filter(Boolean).some(p=>sensitive(p)||p.startsWith('.peanut/upgrades/')||p.split('/').some(x=>['.git','.local','node_modules','vendor'].includes(x))))return block('DEV_GIT_REMOTE_REVIEW_REQUIRED');
  }
  if(source!==target&&run(['push','--porcelain','--no-follow-tags','--no-recurse-submodules',url,source+':'+ref],45000)===null)return unknown('DEV_GIT_PUSH_UNVERIFIED');
  if(remote()!==source||fact().head!==source||fact().dirty!==false)return unknown('DEV_GIT_PUSH_UNVERIFIED');
  // Do not manufacture a tracking ref. Fetch the actual successfully pushed
  // remote and verify the ref before representing it as synchronized.
  if(run(['fetch','--no-tags','--no-recurse-submodules','--no-write-fetch-head',url,ref+':'+tracking],45000)===null||trackingHead()!==source)return unknown('DEV_GIT_PUSH_UNVERIFIED');
  return ok('pushed',source,{remote_head:source,ahead:0,behind:0});
}
