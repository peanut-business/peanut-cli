import test from 'node:test';
import assert from 'node:assert/strict';
import {valid} from '../lib/runner/wire.js';
import {heartbeatPayload} from '../lib/runner/l0-loop.js';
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

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {verifyDevelopmentBackup} from '../lib/runner/development-backup.js';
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
  const receipt=JSON.stringify({status:'snapshot_verified',source_head:'a'.repeat(40),database:{tables:1},artifacts});
  fs.writeFileSync(path.join(dir,'receipt.json'),receipt,{mode:0o600});
  const backup={output:dir,receipt_sha256:sha(receipt),source_head:'a'.repeat(40),tables:1,artifacts};
  assert.equal(verifyDevelopmentBackup(backup,root).status,'snapshot_verified');
  const db=path.join(dir,'database.sql');
  fs.writeFileSync(db,'tampered');assert.throws(()=>verifyDevelopmentBackup(backup,root),/DEVELOPMENT_BACKUP_FAILED/);
  fs.unlinkSync(db);assert.throws(()=>verifyDevelopmentBackup(backup,root));
  fs.symlinkSync(path.join(dir,'source.tar.gz'),db);
  assert.throws(()=>verifyDevelopmentBackup(backup,root),/DEVELOPMENT_BACKUP_FAILED/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
