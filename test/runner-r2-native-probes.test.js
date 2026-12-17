import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import net from 'node:net';
import {nativeGitFacts,nativeGitReview,nativeGitCommit} from '../lib/runner/l0-git.js';
import {localScope,discover,collect} from '../lib/runner/l0.js';

const git='/usr/bin/git';
function gitRun(root,args){
 const p=spawnSync(git,args,{cwd:root,encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:root,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_TERMINAL_PROMPT:'0'},timeout:5000});
 assert.equal(p.status,0,'synthetic git operation failed');return p.stdout.trim();
}
test('native git dirty and cached upstream without mutating the repository; unsafe filter refused',()=>{
 const root=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-r2-git-'));
 try{
  gitRun(root,['init','-b','dev']);fs.writeFileSync(path.join(root,'public.txt'),'one');
  gitRun(root,['add','public.txt']);gitRun(root,['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','fixture']);
  gitRun(root,['config','remote.fixture.url','https://fixture.example.test/no-network']);
  gitRun(root,['config','remote.fixture.fetch','+refs/heads/*:refs/remotes/fixture/*']);
  gitRun(root,['update-ref','refs/remotes/fixture/dev','HEAD']);
  gitRun(root,['config','branch.dev.remote','fixture']);gitRun(root,['config','branch.dev.merge','refs/heads/dev']);
  const index=fs.readFileSync(path.join(root,'.git/index'));
  const clean=nativeGitFacts(root,root);assert.equal(clean.dirty,false);assert.equal(clean.dirty_file_count,0);assert.equal(clean.ahead,0);assert.equal(clean.behind,0);
  fs.writeFileSync(path.join(root,'public.txt'),'changed text');assert.equal(nativeGitFacts(root,root).dirty,true);
  fs.mkdirSync(path.join(root,'new-files'));fs.writeFileSync(path.join(root,'new-files/a.txt'),'a');fs.writeFileSync(path.join(root,'new-files/b.txt'),'b');
  assert.equal(nativeGitFacts(root,root).dirty_file_count,3);
  assert.deepEqual(fs.readFileSync(path.join(root,'.git/index')),index);
  gitRun(root,['config','filter.fixture.clean','touch SHOULD_NOT_RUN']);
  fs.writeFileSync(path.join(root,'.gitattributes'),'public.txt filter=fixture\n');
  assert.equal(nativeGitFacts(root,root).dirty,null);assert.equal(nativeGitFacts(root,root).dirty_file_count,null);
  assert.equal(fs.existsSync(path.join(root,'SHOULD_NOT_RUN')),false);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('real loopback listener probe reports exact pid; runtime installation remains unverified',async()=>{
 const root=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-r2-service-'));
 const server=net.createServer(c=>c.destroy());
 try{
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  fs.mkdirSync(path.join(root,'.peanut'));fs.mkdirSync(path.join(root,'resources'));
  fs.writeFileSync(path.join(root,'.peanut/application-manifest.json'),JSON.stringify({application:{slug:'fixture-app',version:'1.0.0'},edition:{name:'multi-tenant'},template:{version:'5.1.28'}}));
  fs.writeFileSync(path.join(root,'resources/project-resources.json'),JSON.stringify({resources:{local_listeners:[{id:'fixture-listener',role:'backend',port:server.address().port,working_directory:'.'}],containers:[]}}));
  const scope=localScope(root,'fixture root'),row=discover([scope],[scope.scope_id])[0],groups=collect(row,[scope]),f=groups.services.entries[0];
  assert.equal(groups.services.state,'observed');assert.equal(f.listener_state,'listening');assert.equal(f.pid,process.pid);
  assert.equal(f.identity_state,'mismatch');assert.equal(f.runtime_installation_state,'unverified');
 }finally{await new Promise(resolve=>server.close(resolve));fs.rmSync(root,{recursive:true,force:true});}
});
test('strict Git maintenance qualification refuses hidden and interrupted state',()=>{
 const root=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-dev-git-'));
 try{
  gitRun(root,['init','-b','dev']);fs.writeFileSync(path.join(root,'public.txt'),'original');
  gitRun(root,['add','public.txt']);gitRun(root,['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','fixture']);
  const inspect=()=>nativeGitFacts(root,root,{strict:true});
  assert.equal(inspect().dirty,false);
  fs.writeFileSync(path.join(root,'public.txt'),'changed');
  assert.equal(inspect().dirty,true);
  gitRun(root,['update-index','--assume-unchanged','public.txt']);
  assert.equal(inspect().dirty,null);
  gitRun(root,['update-index','--no-assume-unchanged','public.txt']);
  fs.writeFileSync(path.join(root,'public.txt'),'original');
  gitRun(root,['update-index','--skip-worktree','public.txt']);
  assert.equal(inspect().dirty,null);
  gitRun(root,['update-index','--no-skip-worktree','public.txt']);
  const sub=path.join(root,'sub');fs.mkdirSync(sub);
  assert.equal(nativeGitFacts(root,sub,{strict:true}).dirty,null);
  fs.writeFileSync(path.join(root,'.git','MERGE_HEAD'),gitRun(root,['rev-parse','HEAD'])+'\n');
  assert.equal(inspect().dirty,null);
  fs.unlinkSync(path.join(root,'.git','MERGE_HEAD'));
  assert.equal(inspect().dirty,false);
  // A staged gitlink is not an independently qualified source tree.
  gitRun(root,['update-index','--add','--cacheinfo','160000,'+gitRun(root,['rev-parse','HEAD'])+',fixture-submodule']);
  assert.equal(inspect().dirty,null);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('strict Git qualifies a large clean managed index without weakening hidden-state checks',()=>{
 const root=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-large-git-'));
 try{
  gitRun(root,['init','-b','dev']);
  const dir=Array.from({length:4},(_,i)=>'baseline-'+i+'x'.repeat(130)).join('/');
  fs.mkdirSync(path.join(root,dir),{recursive:true});
  for(let i=0;i<4000;i++)fs.writeFileSync(path.join(root,dir,`file-${i}.txt`),'fixture');
  gitRun(root,['add','.']);gitRun(root,['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-q','-m','fixture']);
  const stage=spawnSync(git,['ls-files','--stage','-z'],{cwd:root,maxBuffer:8*1024*1024,timeout:5000});
  assert.equal(stage.status,0);assert.ok(stage.stdout.length>2*1024*1024,'fixture exceeds the previous probe bound');
  const inspect=()=>nativeGitFacts(root,root,{strict:true});
  const file=dir+'/file-0.txt';const index=fs.readFileSync(path.join(root,'.git/index'));
  assert.equal(inspect().dirty,false);assert.deepEqual(fs.readFileSync(path.join(root,'.git/index')),index);
  fs.writeFileSync(path.join(root,file),'changed');assert.equal(inspect().dirty,true);
  gitRun(root,['update-index','--assume-unchanged',file]);assert.equal(inspect().dirty,null);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('explicit local review binds staged, unstaged and untracked bytes without upload or index changes',()=>{
 const root=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-git-review-'));
 try{
  gitRun(root,['init','-b','dev']);
  fs.writeFileSync(path.join(root,'tracked.txt'),'base');
  fs.writeFileSync(path.join(root,'delete.txt'),'old');
  gitRun(root,['add','tracked.txt','delete.txt']);
  gitRun(root,['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','fixture']);
  assert.equal(nativeGitReview(root).changes.length,0);
  fs.writeFileSync(path.join(root,'tracked.txt'),'staged');
  gitRun(root,['add','tracked.txt']);
  fs.writeFileSync(path.join(root,'tracked.txt'),'worktree');
  fs.unlinkSync(path.join(root,'delete.txt'));
  fs.writeFileSync(path.join(root,'new.txt'),'new');
  const index=fs.readFileSync(path.join(root,'.git/index'));
  const a=nativeGitReview(root),b=nativeGitReview(root);
  assert.equal(a.review_sha256,b.review_sha256);
  assert.equal(a.head,gitRun(root,['rev-parse','HEAD']));
  assert.deepEqual(a.changes.map(x=>[x.path,x.index_status,x.worktree_status]),[['delete.txt',' ','D'],['tracked.txt','M','M'],['new.txt','?','?']]);
  assert.equal(a.changes[0].content_sha256,null);
  assert.notEqual(a.changes[1].staged_sha256,a.changes[1].worktree_sha256);
  assert.deepEqual(fs.readFileSync(path.join(root,'.git/index')),index);
  assert.equal(nativeGitFacts(root,root).review,undefined);
  assert.equal(JSON.stringify(a).includes('worktree"'),false);
  fs.writeFileSync(path.join(root,'new.txt'),'different');
  assert.notEqual(nativeGitReview(root).review_sha256,a.review_sha256);
  fs.writeFileSync(path.join(root,'.env'),'fixture-secret');
  assert.throws(()=>nativeGitReview(root),/DEV_GIT_REVIEW_UNAVAILABLE/);
  fs.unlinkSync(path.join(root,'.env'));
  fs.mkdirSync(path.join(root,'server/config/local'),{recursive:true});fs.writeFileSync(path.join(root,'server/config/local/peanut.php'),'fixture private configuration');
  assert.throws(()=>nativeGitReview(root),/DEV_GIT_REVIEW_UNAVAILABLE/);
  fs.unlinkSync(path.join(root,'server/config/local/peanut.php'));
  fs.symlinkSync('/etc/hosts',path.join(root,'link.txt'));
  assert.throws(()=>nativeGitReview(root),/DEV_GIT_REVIEW_UNAVAILABLE/);
  fs.unlinkSync(path.join(root,'link.txt'));
  gitRun(root,['config','filter.unsafe.clean','touch SHOULD_NOT_RUN']);
  assert.throws(()=>nativeGitReview(root),/DEV_GIT_REVIEW_UNAVAILABLE/);
  assert.equal(fs.existsSync(path.join(root,'SHOULD_NOT_RUN')),false);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('native selected commit requires exact review, preserves unrelated work and refuses hooks',()=>{
 const root=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-git-save-'));
 try{
  gitRun(root,['init','-b','dev']);
  gitRun(root,['config','user.name','Fixture']);gitRun(root,['config','user.email','fixture@example.test']);
  for(const n of ['keep.txt','change.txt','remove.txt'])fs.writeFileSync(path.join(root,n),'base\n');
  gitRun(root,['add','keep.txt','change.txt','remove.txt']);gitRun(root,['commit','-m','fixture']);
  const initial=gitRun(root,['rev-parse','HEAD']);
  fs.writeFileSync(path.join(root,'keep.txt'),'unrelated work\n');
  fs.writeFileSync(path.join(root,'change.txt'),'approved change\n');
  fs.writeFileSync(path.join(root,'new.txt'),'approved new file\n');
  fs.unlinkSync(path.join(root,'remove.txt'));
  const paths=['change.txt','new.txt','remove.txt'];
  const consent=()=>({confirm:true,review_sha256:nativeGitReview(root).review_sha256,paths,message:'Save reviewed changes'});
  const first=consent();
  assert.equal(nativeGitCommit(root,{...first,confirm:false}).phase,'blocked_no_change');
  fs.chmodSync(path.join(root,'new.txt'),0o755);
  assert.equal(nativeGitCommit(root,first).code,'DEV_GIT_REVIEW_CHANGED');
  fs.chmodSync(path.join(root,'new.txt'),0o644);
  fs.writeFileSync(path.join(root,'change.txt'),'changed after review\n');
  assert.equal(nativeGitCommit(root,first).code,'DEV_GIT_REVIEW_CHANGED');
  assert.equal(gitRun(root,['rev-parse','HEAD']),initial);
  gitRun(root,['add','keep.txt']);
  assert.equal(nativeGitCommit(root,consent()).code,'DEV_GIT_SELECTION_INVALID');
  gitRun(root,['restore','--staged','keep.txt']);
  gitRun(root,['add','change.txt']);fs.writeFileSync(path.join(root,'change.txt'),'mixed staging\n');
  assert.equal(nativeGitCommit(root,consent()).code,'DEV_GIT_SELECTION_INVALID');
  gitRun(root,['restore','--staged','change.txt']);
  const hook=path.join(root,'.git/hooks/pre-commit');
  fs.writeFileSync(hook,'#!/bin/sh\ntouch SHOULD_NOT_RUN\n', {mode:0o700});
  assert.equal(nativeGitCommit(root,consent()).code,'DEV_GIT_HOOKS_REQUIRE_LOCAL');
  assert.equal(fs.existsSync(path.join(root,'SHOULD_NOT_RUN')),false);fs.unlinkSync(hook);
  const saved=nativeGitCommit(root,consent());
  assert.equal(saved.phase,'committed',JSON.stringify(saved));assert.equal(saved.previous_head,initial);
  assert.equal(saved.file_count,3);assert.equal(gitRun(root,['rev-parse','HEAD']),saved.head);
  assert.equal(gitRun(root,['rev-parse','HEAD^{tree}']),saved.tree);
  assert.deepEqual(gitRun(root,['diff-tree','--no-commit-id','--name-only','-r','HEAD']).split('\n'),['change.txt','new.txt','remove.txt']);
  assert.equal(gitRun(root,['status','--porcelain']), 'M keep.txt');
  assert.equal(fs.readFileSync(path.join(root,'keep.txt'),'utf8'),'unrelated work\n');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('failed staged check preserves changes rather than automatically resetting',()=>{
 const root=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-git-stage-'));
 try{
  gitRun(root,['init','-b','dev']);gitRun(root,['config','user.name','Fixture']);gitRun(root,['config','user.email','fixture@example.test']);
  fs.writeFileSync(path.join(root,'code.txt'),'base\n');gitRun(root,['add','code.txt']);gitRun(root,['commit','-m','fixture']);
  const head=gitRun(root,['rev-parse','HEAD']);fs.writeFileSync(path.join(root,'code.txt'),'trailing whitespace  \n');
  const r=nativeGitCommit(root,{confirm:true,review_sha256:nativeGitReview(root).review_sha256,paths:['code.txt'],message:'Fixture check'});
  assert.equal(r.phase,'staged_pending');assert.equal(r.code,'DEV_GIT_DIFF_CHECK_FAILED');
  assert.equal(gitRun(root,['rev-parse','HEAD']),head);
  assert.equal(gitRun(root,['diff','--cached','--name-only']),'code.txt');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
