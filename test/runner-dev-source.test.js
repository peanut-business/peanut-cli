import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {sealDevRecovery,devSourceApply,devSourceRecover,devSourceOutcome} from '../lib/runner/r4.js';
import {compact} from '../lib/runner/l0-state.js';
import {assertDevApplyReceipt} from '../lib/runner/dev-local-policy.js';

const sha=x=>createHash('sha256').update(x).digest('hex');
const sorted=x=>Array.isArray(x)?'['+x.map(sorted).join(',')+']':x!==null&&typeof x==='object'?'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+sorted(x[k])).join(',')+'}':JSON.stringify(x);
const candidate='scaffold-'+'a'.repeat(24);
const oldManifest='.peanut/application-manifest.json';
const live='app/example.txt';
const baseline='.peanut/scaffold-baseline/5.1.43/files/'+live;
const present=(p,content)=>({present:true,sha256:sha(content),mode:0o644,backup:'files/'+p});
const missing={present:false,sha256:null,mode:null,backup:null};
const plan={candidate,plan_sha256:'sha256:'+'a'.repeat(64),identity:{from:{version:'5.1.41'},to:{version:'5.1.43'}},
  actions:[{action:'replace',path:live,target_sha256:sha('target'),mode:0o644}]};
function fixture(f){
  const root=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-dev-source-'));
  const git=(...args)=>{const r=spawnSync('/usr/bin/git',args,{cwd:root,encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:root,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null'}});assert.equal(r.status,0);return r.stdout.trim();};
  const put=(p,value)=>{fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),value,{mode:0o644});};
  const files={[oldManifest]:present(oldManifest,'original manifest'),[live]:present(live,'original'),[baseline]:missing};
  const writeBackup=()=>put('.peanut/upgrades/backups/'+candidate+'/recovery.json',JSON.stringify({schema_version:2,protocol:'peanut.scaffold-recovery.v2',candidate,files,pre_tree_sha256:'sha256:'+sha(sorted(files))}));
  try{
    put('.gitignore','/.peanut/upgrades/\n');put(oldManifest,'original manifest');put(live,'original');
    git('init','-b','dev');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','fixture');
    writeBackup();const head=git('rev-parse','HEAD');
    f({root,git,put,files,writeBackup,seal:options=>sealDevRecovery(root,plan,head,options)});
  }finally{fs.rmSync(root,{recursive:true,force:true});}
}
test('native partial recovery proves exact planned file and baseline bytes',()=>fixture(x=>{
  x.put(live,'target');x.put(baseline,'target');
  const before=x.seal({partial:true});
  assert.equal(before.file_count,3);
  assert.equal(before.tree_sha256.length,64);
  assert.ok(!JSON.stringify(before).includes(live));
  x.put(live,'developer edit');
  assert.throws(()=>x.seal({partial:true}),/DEV_LOCAL_RECOVERY_UNATTRIBUTED/);
  x.put(live,'target');
  assert.deepEqual(x.seal({partial:true}),before);
  x.put(oldManifest,'unexpected manifest');
  assert.throws(()=>x.seal({partial:true}),/DEV_LOCAL_RECOVERY_UNATTRIBUTED/);
}));
test('execution recovery reads only its own nested backup and rejects mismatched identity',()=>fixture(x=>{
  const id='exec_'+'b'.repeat(32),head=x.git('rev-parse','HEAD'),next={...plan,execution_id:id};
  const rel='.peanut/upgrades/backups/'+candidate+'/'+id+'/recovery.json';
  const record={schema_version:2,protocol:'peanut.scaffold-recovery.v2',candidate,execution_id:id,files:x.files,pre_tree_sha256:'sha256:'+sha(sorted(x.files))};
  assert.throws(()=>sealDevRecovery(x.root,next,head));
  x.put(rel,JSON.stringify(record));assert.equal(sealDevRecovery(x.root,next,head,{restored:true}).file_count,3);
  x.put(rel,JSON.stringify({...record,execution_id:'exec_'+'c'.repeat(32)}));
  assert.throws(()=>sealDevRecovery(x.root,next,head),/DEV_LOCAL_RECOVERY_INVALID/);
  assert.throws(()=>sealDevRecovery(x.root,{...next,execution_id:'../invalid'},head),/DEV_LOCAL_PLAN_MISMATCH/);
}));
test('sealed outcome changes on new edits; unknown, staged and protected paths are refused',()=>fixture(x=>{
  x.put(live,'target');x.put(baseline,'target');x.put(oldManifest,'target manifest');
  const before=x.seal();
  x.put(live,'later change');
  assert.notEqual(x.seal().tree_sha256,before.tree_sha256);
  x.put('app/independent.txt','new developer file');
  assert.throws(()=>x.seal(),/DEV_LOCAL_RECOVERY_GIT_CHANGED/);
  fs.unlinkSync(path.join(x.root,'app/independent.txt'));
  x.git('add',live);assert.throws(()=>x.seal(),/DEV_LOCAL_RECOVERY_GIT_CHANGED/);
  x.git('reset','--',live);
  x.files['server/config/peanut.local.php']=missing;x.writeBackup();
  assert.throws(()=>x.seal(),/DEV_LOCAL_RECOVERY_PATH_DENIED/);
}));
test('recovery completion needs the actual native preimages, not a clean-looking journal',()=>fixture(x=>{
  x.put(live,'target');x.put(baseline,'target');
  assert.throws(()=>x.seal({restored:true}),/DEV_LOCAL_RECOVERY_VERIFY_FAILED/);
  x.put(live,'original');fs.unlinkSync(path.join(x.root,baseline));
  assert.equal(x.seal({restored:true}).file_count,3);
}));
test('apply requires original report, stable target, current binding and recent receipt',()=>{
  const state={runner_id:'fixture',installation_epoch:1};
  const task={root_id:'root_fixture',binding_id:'binding_fixture',binding_revision:1,report_id:'r4_'+'a'.repeat(32),plan_sha256:'b'.repeat(64),ref:'v5.1.43'};
  const receipt={...state,root_id:task.root_id,report:{binding_id:task.binding_id,binding_revision:1,report_id:task.report_id,observed_at:1000,native:{status:'ready',conflicts:0,plan_sha256:task.plan_sha256,target:{version:'5.1.43',channel:'stable'}}}};
  assert.doesNotThrow(()=>assertDevApplyReceipt(task,receipt,state,1000));
  for(const patch of [{report_id:'r4_'+'c'.repeat(32)},{plan_sha256:'c'.repeat(64)},{binding_revision:2},{ref:'v5.1.42'}])assert.throws(()=>assertDevApplyReceipt({...task,...patch},receipt,state,1000),/DEV_LOCAL_PLAN_MISMATCH/);
  assert.throws(()=>assertDevApplyReceipt(task,receipt,state,1601),/DEV_LOCAL_PLAN_MISMATCH/);
  assert.throws(()=>assertDevApplyReceipt(task,receipt,{...state,installation_epoch:2},1000),/DEV_LOCAL_PLAN_MISMATCH/);
  const exec={...task,execution_id:'exec_'+'a'.repeat(32)};
  assert.throws(()=>assertDevApplyReceipt(exec,receipt,state,1000),/DEV_LOCAL_EXECUTION_BATCH_UNSUPPORTED/);
  receipt.report.native.execution_batches=true;
  assert.doesNotThrow(()=>assertDevApplyReceipt(exec,receipt,state,1000));
  for(const id of ['../escape',exec.execution_id+'\n','exec_'+'A'.repeat(32)])assert.throws(()=>assertDevApplyReceipt({...exec,execution_id:id},receipt,state,1000),/DEV_LOCAL_EXECUTION_BATCH_UNSUPPORTED/);
});
test('internal native source adapters default to denied, even without a local profile',async()=>{
  await assert.rejects(devSourceApply({kind:'dev_apply_upgrade'},'/not-a-profile',{state:'active'}),/DEV_LOCAL_EXECUTION_BATCH_REQUIRED/);
  await assert.rejects(devSourceApply({kind:'dev_apply_upgrade',execution_id:'exec_'+'b'.repeat(32)},'/not-a-profile',{state:'active'}),/DEV_LOCAL_TASK_DENIED/);
  await assert.rejects(devSourceRecover({kind:'dev_recover_upgrade'},'/not-a-profile',{state:'active'}),/DEV_LOCAL_TASK_DENIED/);
});
test('restart reads durable outcomes without native re-execution and retains unsent mutations',()=>{
  const parent=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-dev-replay-'));
  const dir=path.join(parent,'profile');fs.mkdirSync(dir,{mode:0o700});
  try{
    const state={runner_id:'fixture',installation_epoch:1};
    const task={task_id:'task_'+'a'.repeat(32),kind:'dev_apply_upgrade',plan_sha256:'b'.repeat(64),execution_id:'exec_'+'d'.repeat(32)};
    const op=path.join(dir,'dev-operation-'+task.task_id+'.json');
    const save=(phase,seal)=>fs.writeFileSync(op,JSON.stringify({identity:state,task,phase,seal}),{mode:0o600});
    save('started',null);
    assert.equal(devSourceOutcome(task,dir,state).phase,'outcome_unknown');
    save('source_verified',{file_count:1});
    assert.equal(devSourceOutcome(task,dir,state).phase,'source_verified');
    assert.equal(devSourceOutcome(task,dir,state).recovery_available,true);
    assert.equal(devSourceOutcome({...task,plan_sha256:'c'.repeat(64)},dir,state).phase,'outcome_unknown');
    assert.equal(devSourceOutcome({...task,execution_id:'exec_'+'e'.repeat(32)},dir,state).phase,'outcome_unknown');
    save('source_verified',null);
    assert.equal(devSourceOutcome(task,dir,state).phase,'outcome_unknown');
    const v={tasks:{unacked:{expires_at:1,mutation:true,done:false},acked:{expires_at:1,mutation:true,done:true},read:{expires_at:1}}};
    compact(v,1000);assert.deepEqual(Object.keys(v.tasks),['unacked']);
  }finally{fs.rmSync(parent,{recursive:true,force:true});}
});
