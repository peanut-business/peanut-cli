import test from 'node:test';
import assert from 'node:assert/strict';
import {valid} from '../lib/runner/wire.js';
import {heartbeatPayload} from '../lib/runner/l0-loop.js';
import {recordPreparedVerification,resumePreparedServices,verifyPreparedRecoveryPlan} from '../lib/runner/r4.js';
const task={task_id:'task_fixture',binding_id:'binding_fixture',binding_revision:1,root_id:'root_fixture',expires_at:123456,observe_only:false,environment:'development',kind:'dev_adopt_prepared',report_id:'r4_'+'a'.repeat(32),plan_sha256:'b'.repeat(64),source_head:'c'.repeat(40),change_count:1};
test('prepared adoption wire permits only fixed plan and identity',()=>{
 assert.equal(valid('prepared_adoption_task',task),true);
 for(const extra of [{backup_dir:'/private'},{database_resource:'other'},{command:'shell'},{change_count:0},{observe_only:true},{environment:'production'}])assert.equal(valid('prepared_adoption_task',{...task,...extra}),false);
});
test('prepared adoption local configuration is never sent to center',()=>{
 const v={scopes:[{scope_id:'scope_fixture',label:'fixture',dev_local:true,prepared_adoption:{backup_dir:'/secret/local',database_resource:'private'}}]};
 const a=heartbeatPayload(v,'0.3.17',[],true,false),b=heartbeatPayload(v,'0.3.17',[],true,true);
 assert.equal(a.capabilities.includes('dev_adopt_prepared'),false);
 assert.equal(b.capabilities.includes('dev_adopt_prepared'),true);
 assert.equal(b.scopes[0].prepared_adoption,true);
 assert.equal(JSON.stringify(b).includes('/secret/local'),false);
 assert.equal(JSON.stringify(b).includes('database_resource'),false);
});

test('an interruption after locked verification can resume only the proven installation',()=>{
 const op={task,entered:true,native_verified:false,backup:{source_head:task.source_head,receipt_sha256:'e'.repeat(64)}};
 const result={status:'adopted',development_plan_sha256:task.plan_sha256,change_count:1,verified_plan_sha256:'d'.repeat(64)};
 for(const change of [{status:'failed'},{change_count:0},{development_plan_sha256:'c'.repeat(64)},{verified_plan_sha256:null}]) {
  assert.throws(()=>recordPreparedVerification(op,{...result,...change}),/DEV_LOCAL_PLAN_MISMATCH/);
  assert.equal(op.native_verified,false);
 }
 recordPreparedVerification(op,result);
 const saved=JSON.parse(JSON.stringify(op));
 const current={change_count:0,development_plan_sha256:result.verified_plan_sha256};
 assert.equal(verifyPreparedRecoveryPlan(saved,current),result.verified_plan_sha256);
 assert.throws(()=>verifyPreparedRecoveryPlan(saved,{...current,change_count:1}),/DEV_LOCAL_RECOVERY_UNVERIFIED/);
});
test('prepared recovery must match the verified native plan, not merely zero pending changes',()=>{
 const verified='d'.repeat(64),native={development_plan_sha256:verified,change_count:0};
 const op={task,entered:true,native_verified:true,native_verified_plan_sha256:verified,
  backup:{source_head:task.source_head,receipt_sha256:'e'.repeat(64)}};
 assert.equal(verifyPreparedRecoveryPlan(op,native),verified);
 for(const changed of [{...native,development_plan_sha256:'f'.repeat(64)},{...native,change_count:1}])
  assert.throws(()=>verifyPreparedRecoveryPlan(op,changed),/DEV_LOCAL_RECOVERY_UNVERIFIED/);
 for(const changed of [{...op,native_verified_plan_sha256:undefined},{...op,entered:false},
  {...op,backup:{...op.backup,source_head:'f'.repeat(40)}},{...op,backup:undefined}])
  assert.throws(()=>verifyPreparedRecoveryPlan(changed,native),/DEV_LOCAL_RECOVERY_UNVERIFIED/);
 const unentered={task,entered:false,native_verified:false};
 assert.equal(verifyPreparedRecoveryPlan(unentered,{development_plan_sha256:task.plan_sha256,change_count:task.change_count}),task.plan_sha256);
 assert.throws(()=>verifyPreparedRecoveryPlan({...unentered,entered:true},{development_plan_sha256:task.plan_sha256,change_count:task.change_count}),/DEV_LOCAL_RECOVERY_UNVERIFIED/);
});

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {verifyDevelopmentBackup} from '../lib/runner/development-backup.js';
test('service resumption excludes uncertain writes, expired grants and terminal receipts',async()=>{
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'peanut-resume-')));
 const active={...task,task_id:'task_'+'a'.repeat(32),expires_at:Math.floor(Date.now()/1000)+300};
 const file=path.join(dir,'dev-operation-'+active.task_id+'.json');
 try{
  const pending={task:active,original_services:[{}],entered:true,native_verified:true};
  for(const op of [{...pending,native_verified:false},{...pending,result:{phase:'maintenance_required'}},
    {...pending,reconciliation:{}},{...pending,task:{...active,binding_revision:2}}]){
   fs.writeFileSync(file,JSON.stringify(op),{mode:0o600});
   await resumePreparedServices(active,dir,{},true);
   assert.deepEqual(JSON.parse(fs.readFileSync(file)),op);
  }
  fs.writeFileSync(file,JSON.stringify(pending));
  await resumePreparedServices(active,dir,{},false);
  await resumePreparedServices({...active,expires_at:1},dir,{},true);
  await assert.rejects(resumePreparedServices(active,dir,{},true));
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('recovery refuses modified, missing or linked backup artifacts',()=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'peanut-backup-test-')));
 const dir=path.join(root,'paired-fixture');fs.mkdirSync(dir,{mode:0o700});
 const sha=x=>createHash('sha256').update(x).digest('hex');
 const artifacts={};
 try{
  for(const n of ['database.sql','instance-files.tar.gz','source.tar.gz']){
   fs.writeFileSync(path.join(dir,n),n,{mode:0o600});
   artifacts[n]={bytes:Buffer.byteLength(n),mode:0o600,sha256:sha(n)};
  }
  const receipt=JSON.stringify({status:'snapshot_verified',source_head:'a'.repeat(40),database:{tables:1,resource_id:'fixture'},artifacts});
  fs.writeFileSync(path.join(dir,'receipt.json'),receipt,{mode:0o600});
  const backup={output:dir,receipt_sha256:sha(receipt),source_head:'a'.repeat(40),tables:1,artifacts};
  assert.equal(verifyDevelopmentBackup(backup,root,'fixture').status,'snapshot_verified');
  assert.throws(()=>verifyDevelopmentBackup(backup,root,'other'),/DEVELOPMENT_BACKUP_FAILED/);
  const db=path.join(dir,'database.sql');
  fs.writeFileSync(db,'tampered');assert.throws(()=>verifyDevelopmentBackup(backup,root,'fixture'),/DEVELOPMENT_BACKUP_FAILED/);
  fs.unlinkSync(db);assert.throws(()=>verifyDevelopmentBackup(backup,root,'fixture'));
  fs.symlinkSync(path.join(dir,'source.tar.gz'),db);
  assert.throws(()=>verifyDevelopmentBackup(backup,root,'fixture'),/DEVELOPMENT_BACKUP_FAILED/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
