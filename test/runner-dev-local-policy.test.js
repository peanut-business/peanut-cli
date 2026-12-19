import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {localScope,discover} from '../lib/runner/l0.js';
import {qualifyDevLocal} from '../lib/runner/dev-local-policy.js';
import {bindingWriteAllowed,heartbeatPayload,preflightInvocation} from '../lib/runner/l0-loop.js';
import {valid} from '../lib/runner/wire.js';
import {reconcileGitDelivery} from '../lib/runner/r4.js';
import {nativeGitFacts,nativeGitFastForward} from '../lib/runner/l0-git.js';
import {writeL0} from '../lib/runner/l0-state.js';

function fixture(fn,{slug='fixture-app',registry={resources:{databases:[],local_listeners:[{environment:'local-development'}],containers:[],optional_services:[],external_services:[]}}}={}){
  const root=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-dev-policy-'));
  const git=args=>{const r=spawnSync('/usr/bin/git',args,{cwd:root,encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:root,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null'}});assert.equal(r.status,0,'fixture git');return r.stdout.trim();};
  try{
    fs.mkdirSync(path.join(root,'.peanut'));fs.mkdirSync(path.join(root,'resources'));
    fs.writeFileSync(path.join(root,'.peanut/application-manifest.json'),JSON.stringify({application:{slug,version:'1.0.0'},edition:{name:'multi-tenant'},template:{version:'5.1.41'}}));
    if(registry!==null)fs.writeFileSync(path.join(root,'resources/project-resources.json'),JSON.stringify(registry));
    git(['init','-b','dev']);git(['add','.']);git(['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','fixture']);
    const scope={...localScope(root,'fixture'),dev_local:true};
    const record=discover([scope],[scope.scope_id])[0],binding={revision:1,root_id:record.candidate.root_id};
    const task={task_id:'task_fixture',kind:'dev_preflight',binding_id:'binding_'+'a'.repeat(32),binding_revision:1,root_id:binding.root_id,observe_only:false,environment:'development',channel:'stable',ref:'v5.1.43',source_head:git(['rev-parse','HEAD']),expires_at:Math.floor(Date.now()/1000)+420};
    fn({root,enabled:true,task,binding,record,scopes:[scope]});
  }finally{fs.rmSync(root,{recursive:true,force:true});}
}
test('native fast-forward merges real commits and refuses divergence or protected paths',()=>fixture(({root})=>{
  const run=(args)=>{const r=spawnSync('/usr/bin/git',args,{cwd:root,encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:root,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.test',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.test'}});return r.status===0?r.stdout:null;};
  const git=args=>{const r=run(args);assert.notEqual(r,null);return r.trim();};
  const source=git(['rev-parse','HEAD']);
  git(['checkout','-b','fixture-remote']);fs.writeFileSync(path.join(root,'remote.txt'),'new\n');git(['add','remote.txt']);git(['commit','-m','remote']);const target=git(['rev-parse','HEAD']);
  git(['checkout','dev']);const fact=()=>nativeGitFacts(root,root,{strict:true});const input={run,fact,remote:()=>target,source,target,ahead:0};
  assert.equal(nativeGitFastForward({...input,ahead:1}).code,'DEV_GIT_NOT_FAST_FORWARD');
  assert.equal(nativeGitFastForward({...input,remote:()=>source}).phase,'blocked_no_change');
  assert.equal(git(['rev-parse','HEAD']),source);
  assert.equal(nativeGitFastForward(input).phase,'synchronized');assert.equal(git(['rev-parse','HEAD']),target);assert.equal(fact().dirty,false);
  git(['checkout','fixture-remote']);fs.mkdirSync(path.join(root,'.local'));fs.writeFileSync(path.join(root,'.local','protected.txt'),'fixture\n');git(['add','-f','.local/protected.txt']);git(['commit','-m','protected']);const protectedHead=git(['rev-parse','HEAD']);git(['checkout','dev']);
  assert.equal(nativeGitFastForward({...input,source:target,target:protectedHead,remote:()=>protectedHead}).code,'DEV_GIT_REMOTE_REVIEW_REQUIRED');assert.equal(git(['rev-parse','HEAD']),target);
}));
test('dev-local preflight qualifies only explicitly admitted clean development root',()=>fixture(x=>{
  assert.deepEqual(qualifyDevLocal(x),{qualified:true,application_slug:'fixture-app',git_dirty:false});
  assert.throws(()=>qualifyDevLocal({...x,enabled:false}),/DEV_LOCAL_DISABLED/);
  assert.throws(()=>qualifyDevLocal({...x,scopes:x.scopes.map(s=>({...s,dev_local:false}))}),/DEV_LOCAL_SCOPE_REQUIRED/);
  assert.throws(()=>qualifyDevLocal({...x,task:{...x.task,observe_only:true}}),/DEV_LOCAL_OBSERVE_ONLY/);
  assert.throws(()=>qualifyDevLocal({...x,task:{...x.task,environment:'production'}}),/DEV_LOCAL_ENVIRONMENT_DENIED/);
  assert.throws(()=>qualifyDevLocal({...x,task:{...x.task,ref:'v5.1.43-rc.1'}}),/DEV_LOCAL_STABLE_REQUIRED/);
  assert.throws(()=>qualifyDevLocal({...x,task:{...x.task,binding_revision:2}}),/DEV_LOCAL_BINDING_MISMATCH/);
  assert.throws(()=>qualifyDevLocal({...x,task:{...x.task,source_head:'b'.repeat(40)}}),/DEV_LOCAL_SOURCE_CHANGED/);
  assert.throws(()=>qualifyDevLocal({...x,task:{...x.task,kind:'dev_apply_upgrade',plan_sha256:'a'.repeat(64)},receipt:{report:{native:{plan_sha256:'b'.repeat(64)}}}}),/DEV_LOCAL_PLAN_MISMATCH/);
  fs.writeFileSync(path.join(x.root,'uncommitted.txt'),'fixture');
  assert.throws(()=>qualifyDevLocal(x),/DEV_LOCAL_DIRTY/);
}));
test('dev-local denies delivery center',()=>{
  fixture(x=>assert.throws(()=>qualifyDevLocal(x),/DEV_LOCAL_TARGET_DENIED/),{slug:'peanut-application-delivery-center'});
});
test('dev-local qualification is independent of mixed resource inventory environments and status',()=>fixture(x=>{
  assert.deepEqual(qualifyDevLocal(x),{qualified:true,application_slug:'fixture-app',git_dirty:false});
},{registry:{resources:{databases:[{environments:['upgrade-recovery-test']}],local_listeners:[{environment:'documentation-preview'}],containers:[],optional_services:[{environment:'production',status:'retired'}],external_services:[]}}}));
test('dev-local qualification does not require a resource inventory',()=>fixture(x=>{
  assert.equal(fs.existsSync(path.join(x.root,'resources/project-resources.json')),false);
  assert.deepEqual(qualifyDevLocal(x),{qualified:true,application_slug:'fixture-app',git_dirty:false});
},{registry:null}));
test('signed preflight protocol exposes only fixed intent and explicit local consent',()=>fixture(x=>{
  const off=heartbeatPayload({scopes:x.scopes},'0.3.13');
  assert.deepEqual(off.capabilities,['discover','collect']);assert.equal(off.scopes[0].dev_local,undefined);
  const on=heartbeatPayload({scopes:x.scopes},'0.3.13',[],true);
  assert.ok(valid('heartbeat',on));assert.ok(on.capabilities.includes('dev_preflight'));assert.equal(on.scopes[0].dev_local,true);
  assert.ok(valid('task',x.task));
  for(const changes of [{observe_only:true},{environment:'production'},{ref:'v5.1.43-rc.1'},{kind:'dev_apply_upgrade'},{command:'arbitrary'},{root:'/not/a/remote/parameter'},{source_head:'bad'}])assert.equal(valid('task',{...x.task,...changes}),false);
  assert.ok(valid('task_ack',{task_id:x.task.task_id,outcome:'preflight_complete',report_id:'r4_fixture'}));
  const write=heartbeatPayload({scopes:x.scopes},'0.3.13',[],true,true);
  assert.ok(valid('heartbeat',write));assert.ok(write.capabilities.includes('dev_execution_batches'));
  assert.ok(!on.capabilities.includes('dev_execution_batches'));
  const task={...x.task,kind:'dev_apply_upgrade',original_task_id:'task_original',report_id:'r4_fixture',plan_sha256:'b'.repeat(64),execution_id:'exec_'+'c'.repeat(32)};
  const ack={task_id:task.task_id,outcome:'dev_source_complete',phase:'source_verified',plan_sha256:task.plan_sha256,execution_id:task.execution_id,recovery_available:true,runtime_verified:false};
  assert.ok(valid('task',task));assert.ok(valid('task_ack',ack));
  for(const id of ['../bad',task.execution_id+'\n','exec_'+'A'.repeat(32)]){
    assert.equal(valid('task',{...task,execution_id:id}),false);
    assert.equal(valid('task_ack',{...ack,execution_id:id}),false);
  }
}));
test('conflict choices require original durable task and fixed report',()=>fixture(x=>{
  const resolution={original_task_id:'task_'+'a'.repeat(32),report_id:'r4_'+'b'.repeat(32),plan_sha256:'c'.repeat(64),preserve_paths:['server/composer.json'],replace_paths:['web/pnpm-lock.yaml']};
  const task={...x.task,resolution};
  const prior={done:true,payload:{task_id:resolution.original_task_id,outcome:'preflight_complete',report_id:resolution.report_id}};
  assert.ok(valid('task',task));
  assert.ok(heartbeatPayload({scopes:x.scopes},'0.3.13',[],true).capabilities.includes('dev_preflight_resolve'));
  const command=preflightInvocation(task,prior);
  assert.equal(command.command,'resolve-preflight');assert.equal(command.opts['--expected-report-id'],resolution.report_id);
  assert.equal(command.opts['--preserve-paths'],'server/composer.json');
  assert.throws(()=>preflightInvocation(task,{...prior,done:false}),/DEV_LOCAL_RESOLUTION_RECEIPT_MISMATCH/);
  assert.throws(()=>preflightInvocation({...task,resolution:{...resolution,replace_paths:resolution.preserve_paths}},prior),/DEV_LOCAL_RESOLUTION_INVALID/);
  assert.throws(()=>preflightInvocation({...task,resolution:{...resolution,replace_paths:['x,y']}},prior),/DEV_LOCAL_RESOLUTION_INVALID/);
  assert.equal(valid('task',{...task,resolution:{...resolution,command:'arbitrary'}}),false);
}));

test('explicit Git review uses a closed read-only signed task and metadata receipt',()=>fixture(x=>{
  const {task_id,binding_id,binding_revision,root_id,expires_at}=x.task;
  const t={task_id,binding_id,binding_revision,root_id,expires_at,kind:'dev_git_review'};
  const report={head:x.task.source_head,review_sha256:'a'.repeat(64),changes:[{path:'src/example.ts',index_status:' ',worktree_status:'M'}]};
  assert.ok(valid('task',t));
  assert.ok(valid('task_ack',{task_id,outcome:'git_review_complete',review:report}));
  const selection={original_task_id:'task_fixture',review_sha256:report.review_sha256,path:'src/example.ts',confirm:true};
  assert.ok(valid('task',{...t,diff_selection:selection}));
  assert.equal(valid('task',{...t,diff_selection:{...selection,confirm:false}}),false);
  assert.ok(valid('task_ack',{task_id,outcome:'git_review_complete',review:report,diff:{path:selection.path,staged:'',worktree:'+new'}}));
  assert.equal(valid('task_ack',{task_id,outcome:'git_review_complete',review:report,diff:{path:selection.path,staged:'',worktree:'x'.repeat(16385)}}),false);
  assert.ok(valid('task_ack_result',{task_id,state:'git_review_complete'}));
  assert.ok(heartbeatPayload({scopes:x.scopes},'0.3.16',[],true).capabilities.includes('dev_git_review'));
  assert.ok(!heartbeatPayload({scopes:x.scopes},'0.3.16').capabilities.includes('dev_git_review'));
  for(const extra of [{command:'git commit'},{path:'/tmp/outside'},{source_head:x.task.source_head}])assert.equal(valid('task',{...t,...extra}),false);
  assert.equal(valid('task_ack',{task_id,outcome:'git_review_complete',review:{...report,changes:[{...report.changes[0],patch:'private source'}]}}),false);
  assert.equal(valid('task_ack',{task_id,outcome:'git_review_complete',review:{...report,index_sha256:'b'.repeat(64)}}),false);
}));

test('Git delivery wire requires local consent, fixed intent and immutable heads',()=>{
  const scopes=[{scope_id:'fixture-scope',label:'fixture',dev_local:true,git_delivery:true,git_origin:'owner/repo'}];
  const h=heartbeatPayload({scopes},'0.3.17',[],true,false);
  assert.ok(valid('heartbeat',h));assert.ok(h.capabilities.includes('dev_git_delivery'));assert.ok(!h.capabilities.includes('dev_apply_upgrade'));
  assert.equal(h.scopes[0].git_origin,undefined);
  const task={task_id:'task_fixture',kind:'dev_git_delivery',binding_id:'binding_fixture',binding_revision:1,root_id:'root_fixture',expires_at:Math.floor(Date.now()/1000)+420,observe_only:false,environment:'development',intent:{action:'push',head:'a'.repeat(40),remote_head:'b'.repeat(40),original_task_id:'task_fetch',confirm:true}};
  assert.ok(valid('task',task));
  for(const change of [{confirm:false},{action:'force-push'},{remote_head:'refs/heads/main'},{remote:'git@evil.test:repo'},{force:true}])assert.equal(valid('task',{...task,intent:{...task.intent,...change}}),false);
  assert.ok(valid('task_ack',{task_id:task.task_id,outcome:'git_delivery_complete',git_delivery:{action:'push',phase:'pushed',source_head:task.intent.head,head:task.intent.head,remote_head:task.intent.head,ahead:0,behind:0}}));
});
async function verifyGitReconciliation(phase) {
  const dir=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-git-reconcile-')),root=path.join(dir,'app'),profile=path.join(dir,'profile');
  fs.mkdirSync(root);fs.mkdirSync(profile,{mode:0o700});
  const git=args=>{const r=spawnSync('/usr/bin/git',args,{cwd:root,encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:root,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null'}});assert.equal(r.status,0);return r.stdout.trim();};
  try{
    fs.mkdirSync(path.join(root,'.peanut/upgrades'),{recursive:true});
    fs.writeFileSync(path.join(root,'.gitignore'),'.peanut/upgrades/\n');
    fs.writeFileSync(path.join(root,'.peanut/application-manifest.json'),JSON.stringify({application:{slug:'fixture-app',version:'1.0.0'},edition:{name:'multi-tenant'},template:{version:'5.1.41'}}));
    git(['init','-b','dev']);git(['add','.']);git(['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','fixture']);
    const scope={...localScope(root,'fixture'),dev_local:true,git_delivery:true},record=discover([scope],[scope.scope_id])[0];
    const state={state:'active',runner_id:'runner_'+'a'.repeat(32),installation_epoch:1},id='task_'+'b'.repeat(32),bindingId='binding_'+'c'.repeat(32),head=git(['rev-parse','HEAD']);
    const staged = phase === 'staged_pending';
    const identity={kind:'dev_git_delivery',task_id:id,runner_id:state.runner_id,installation_epoch:1,root_id:record.candidate.root_id,binding_id:bindingId,binding_revision:1,source_head:head,action:staged?'commit':'push'};
    const lock=path.join(root,'.peanut/upgrades/dev-local-active.json'),op=path.join(profile,'dev-operation-'+id+'.json');
    fs.writeFileSync(lock,JSON.stringify(identity),{mode:0o600});
    const originalResult = {action:identity.action,phase,source_head:head,
      code:staged?'DEV_GIT_STAGE_FAILED':'DEV_GIT_PUSH_UNVERIFIED'};
    fs.writeFileSync(op,JSON.stringify({identity,phase,result:originalResult}),{mode:0o600});
    writeL0(profile,{runner_id:state.runner_id,installation_epoch:1,scopes:[scope],candidates:[record],bindings:{[bindingId]:{root_id:record.candidate.root_id,revision:1}},counters:{},tasks:{}});
    const opts={'--task':id,'--binding':bindingId};
    const noSend=()=>{throw Error('must not send');};
    if (staged) {
      const leftover = 'leftover.txt';
      fs.writeFileSync(path.join(root, leftover), 'synthetic staged content\n');
      git(['add', '--', leftover]);
      await assert.rejects(() => reconcileGitDelivery({...opts, '--check':true}, profile, state, noSend), /DEV_LOCAL_RECOVERY_UNVERIFIED/);
      assert.equal(git(['diff', '--cached', '--name-only']), leftover);
      assert.ok(fs.existsSync(lock));
      git(['restore', '--staged', '--', leftover]);
      fs.unlinkSync(path.join(root, leftover));
    }
    assert.equal((await reconcileGitDelivery({...opts,'--check':true},profile,state,noSend)).head,head);
    await assert.rejects(()=>reconcileGitDelivery({...opts,'--confirm-head':'0'.repeat(40)},profile,state,noSend),/DEV_LOCAL_RECOVERY_UNVERIFIED/);
    fs.writeFileSync(path.join(root,'uncommitted.txt'),'dirty');
    await assert.rejects(()=>reconcileGitDelivery({...opts,'--confirm-head':head},profile,state,noSend),/DEV_LOCAL_RECOVERY_UNVERIFIED/);
    fs.unlinkSync(path.join(root,'uncommitted.txt'));
    let request;
    await assert.rejects(()=>reconcileGitDelivery({...opts,'--confirm-head':head},profile,state,async(_s,_r,_p,req)=>{request=req;throw Error('connection failed');}),/connection failed/);
    assert.ok(fs.existsSync(lock));
    const sendReceipt = async (_s,route,p,req)=>{
      assert.equal(req,request);assert.equal(route,'task-ack');assert.equal(p.git_delivery.phase,'locally_reconciled');assert.equal(p.git_delivery.remote_head,undefined);
      assert.ok(valid('task_ack',p));return {task_id:id,state:'git_delivery_complete'};
    };
    if (!staged) {
      const concurrentFile = path.join(root, 'changed-during-ack.txt');
      await assert.rejects(() => reconcileGitDelivery({...opts,'--confirm-head':head},profile,state,async (...args) => {
        const ack = await sendReceipt(...args);
        fs.writeFileSync(concurrentFile, 'synthetic concurrent change');
        return ack;
      }), /DEV_LOCAL_RECOVERY_UNVERIFIED/);
      const check = await reconcileGitDelivery({...opts,'--check':true},profile,state,noSend);
      assert.equal(check.may_reconcile, false);
      assert.equal(check.required_head, head);
      assert.ok(fs.existsSync(lock));
      fs.unlinkSync(concurrentFile);
    }
    const result=await reconcileGitDelivery({...opts,'--confirm-head':head},profile,state,sendReceipt);
    assert.equal(result.phase,'locally_reconciled');assert.equal(fs.existsSync(lock),false);
    assert.deepEqual(JSON.parse(fs.readFileSync(op)).original_result, originalResult);
    assert.deepEqual(await reconcileGitDelivery({...opts,'--check':true},profile,state,noSend),result);
    assert.equal(git(['rev-parse','HEAD']),head);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
}
test('Git reconciliation of outcome_unknown keeps the lock until receipt',
  () => verifyGitReconciliation('outcome_unknown'));
test('Git reconciliation of staged_pending preserves the index until operator cleanup',
  () => verifyGitReconciliation('staged_pending'));

test('single binding pins root and revision even across tasks in the same poll', () => {
  const id = 'binding_' + 'a'.repeat(32);
  const grant = {id, root_id:'root-a', revision:2};
  const task = {binding_id:id, root_id:'root-a', binding_revision:2};
  const bindings = {[id]:{root_id:'root-a', revision:2}};
  assert.equal(bindingWriteAllowed(task, grant, bindings), true);
  assert.equal(bindingWriteAllowed(task, undefined, bindings), false);
  assert.equal(bindingWriteAllowed(task, grant, {}), false);
  for (const change of [{binding_id:'binding_'+'b'.repeat(32)}, {root_id:'root-b'}, {binding_revision:3}]) {
    assert.equal(bindingWriteAllowed({...task,...change}, grant, bindings), false);
  }
  bindings[id].revision++;
  assert.equal(bindingWriteAllowed(task, grant, bindings), false);
  assert.equal(bindingWriteAllowed({...task,binding_revision:3}, grant, bindings), false);
  bindings[id] = {root_id:'root-b', revision:2};
  assert.equal(bindingWriteAllowed(task, grant, bindings), false);
});

test('binding write flag requires explicit local mode and excludes global writes', () => {
  const id = 'binding_' + 'a'.repeat(32);
  for (const args of [[id], ['bad','--dev-local'], [id,'--dev-local','--dev-local-write']]) {
    const result = spawnSync(process.execPath, ['bin/peanut-runner.js','start','--dev-local-write-binding',...args], {encoding:'utf8'});
    assert.equal(result.status, 1);
    assert.match(result.stderr,/ARGUMENT_INVALID/);
  }
});

test('single binding suppresses unrelated Git and adoption grants',()=>{
  const v = {
    scopes:['a','b'].map(scope_id=>({scope_id,label:scope_id,dev_local:true,prepared_adoption:{},git_delivery:true})),
    bindings:{selected:{root_id:'root-a'}},
    candidates:[{candidate:{root_id:'root-a'},scope_id:'a'}]
  };
  const h = heartbeatPayload(v,'0.3.19',[],true,false,'selected');
  assert.equal(h.scopes[0].prepared_adoption,true);
  assert.equal(h.scopes[1].prepared_adoption,undefined);
  assert.equal(h.scopes[1].git_delivery,undefined);
  assert.equal(h.capabilities.includes('dev_apply_upgrade'),true);
  assert.equal(heartbeatPayload(v,'0.3.19',[],true,false,'missing').capabilities.includes('dev_apply_upgrade'),false);
});

test('a finite set of pins admits only exact live revisions and never widens on expiry', () => {
  const ids = ['a','b','c'];
  const pins = ids.slice(0,2).map(id => ({id,root_id:id,revision:1}));
  const bindings = Object.fromEntries(ids.map(id => [id,{root_id:id,revision:1}]));
  const v = {
    bindings,
    candidates:ids.map(id => ({candidate:{root_id:id},scope_id:id})),
    scopes:ids.map(id => ({scope_id:id,label:id,dev_local:true,git_delivery:true,prepared_adoption:{}})),
  };
  const task = id => ({binding_id:id,root_id:id,binding_revision:1});
  assert.deepEqual(ids.map(id=>bindingWriteAllowed(task(id),pins,bindings)),[true,true,false]);
  assert.equal(bindingWriteAllowed({...task('a'),root_id:'b'},pins,bindings),false);
  bindings.b.revision++;
  assert.equal(bindingWriteAllowed(task('b'),pins,bindings),false);
  assert.equal(bindingWriteAllowed(task('a'),pins,bindings),true);
  const active = heartbeatPayload(v,'0.3.22',[],true,false,['a','b']);
  assert.deepEqual(active.scopes.map(row=>!!row.prepared_adoption),[true,true,false]);
  const stale = heartbeatPayload(v,'0.3.22',[],true,false,[]);
  assert.equal(stale.capabilities.includes('dev_apply_upgrade'),false);
  assert.equal(stale.capabilities.includes('dev_git_delivery'),false);
});
