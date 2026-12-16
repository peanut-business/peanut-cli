import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {localScope,discover,collect} from '../lib/runner/l0.js';
import {readL0,writeL0,allocate,proof} from '../lib/runner/l0-state.js';
import {valid,identity,makeRequest,verifySignature} from '../lib/runner/wire.js';
function fixture(){
 const root=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-r2-test-'));
 const app=path.join(root,'project'),outside=path.join(root,'outside'),dir=path.join(root,'state','r2');
 fs.mkdirSync(app);fs.mkdirSync(outside);fs.mkdirSync(path.join(app,'.peanut'));fs.mkdirSync(path.join(app,'web'));fs.mkdirSync(path.join(app,'server'));
 fs.writeFileSync(path.join(app,'.peanut/application-manifest.json'),JSON.stringify({application:{slug:'fixture-app',version:'1.0.0'},edition:{name:'multi-tenant'},template:{version:'5.1.28'}}));
 fs.writeFileSync(path.join(app,'modules.lock'),JSON.stringify({modules:[{key:'peanut.file',version:'1.0.52',source:{type:'canonical-contents',sha256:'a'.repeat(64)},manifest_sha256:'b'.repeat(64)}]}));
 fs.writeFileSync(path.join(app,'web/pnpm-lock.yaml'),'lockfileVersion: 9\n');
 fs.writeFileSync(path.join(app,'server/composer.json'),JSON.stringify({require:{'peanut-admin/core':'^5.1'}}));
 fs.writeFileSync(path.join(app,'server/composer.lock'),JSON.stringify({packages:[{name:'peanut-admin/core',version:'v5.1.4'}]}));
 fs.writeFileSync(path.join(outside,'private-fixture'),'SYNTHETIC_NOT_REAL_SECRET');
 return {root,app,outside,dir,done(){fs.rmSync(root,{recursive:true,force:true})}};
}
test('scope discovery and objective groups; no remote path, comparison, or false runtime claim',()=>{
 const f=fixture();try{
  const scope=localScope(f.app,'fixture root'),rows=discover([scope],[scope.scope_id]);assert.equal(rows.length,1);assert.equal(rows[0].candidate.slug,'fixture-app');assert.ok(!Object.hasOwn(rows[0].candidate,'root'));
  const facts=collect(rows[0],[scope]);assert.equal(facts.manifest.scaffold_version,'5.1.28');assert.equal(facts.module_lock.entries[0].payload_sha256,'a'.repeat(64));
  assert.equal(facts.frontend_locks.entries.find(e=>e.client==='web').state,'observed');assert.equal(facts.composer.core_locked,'v5.1.4');assert.equal(facts.services.state,'unknown');
  assert.ok(valid('facts',facts));assert.ok(!Object.hasOwn(facts,'comparison'));assert.throws(()=>discover([scope],['unapproved']));
 }finally{f.done()}
});
test('symlink escape ignored and candidate identity replacement rejected',()=>{
 const f=fixture();try{
  const scope=localScope(f.root,'approved directory');
  fs.symlinkSync(f.outside,path.join(f.app,'unsafe-link'));
  fs.unlinkSync(path.join(f.app,'web/pnpm-lock.yaml'));fs.symlinkSync(path.join(f.outside,'private-fixture'),path.join(f.app,'web/pnpm-lock.yaml'));
  const rows=discover([scope],[scope.scope_id]);const row=rows.find(x=>x.candidate.slug==='fixture-app');assert.ok(row);
  const facts=collect(row,[scope]);assert.equal(facts.frontend_locks.entries.find(e=>e.client==='web').state,'unknown');assert.ok(!JSON.stringify(facts).includes('SYNTHETIC_NOT_REAL_SECRET'));
  assert.throws(()=>collect(row,[]));
  fs.renameSync(f.app,path.join(f.root,'old-app'));fs.mkdirSync(f.app);
  assert.throws(()=>collect(row,[scope]),/ROOT_IDENTITY_CHANGED/);
 }finally{f.done()}
});
test('persistent allocation at start, restart and rebind are distinct, rollback proof uses actual local counter',()=>{
 const f=fixture();try{
  const st={runner_id:'fixture-runner',installation_epoch:1},v=readL0(f.dir,st);
  assert.equal(allocate(f.dir,v,'fixture-binding',1),1);
  const restored=readL0(f.dir,st);assert.equal(allocate(f.dir,restored,'fixture-binding',1),2);
  assert.equal(proof(restored,{challenge_id:'fixture-challenge',binding_id:'fixture-binding',binding_revision:1,minimum_allocated_highwater:9}).allocated_highwater,2);
  assert.equal(allocate(f.dir,restored,'fixture-binding',2),1);
  assert.equal(fs.statSync(path.join(f.dir,'l0.json')).mode&0o777,0o600);
  assert.throws(()=>readL0(f.dir,{runner_id:'other-runner',installation_epoch:1}));
 }finally{f.done()}
});
test('R2 wire allows only frozen read-only operations',()=>{
 const st={...identity(),origin:'https://fixture.example.test',tenant_id:'1',runner_id:'fixture-runner',installation_epoch:1};
 for(const [route,payload] of [['poll',{limit:5}],['task-ack',{task_id:'fixture-task',outcome:'accepted'}],['observations',{schema:'dev.observation.v1',observation_id:'obs-fixture',binding_id:'fixture-binding',binding_revision:1,capture_seq:1,observed_at:Math.floor(Date.now()/1000),task_id:'fixture-task',facts:{services:{state:'unknown',reason:'UNVERIFIED'}}}]]){
  assert.ok(verifySignature(makeRequest(st,route,payload),st.public_key));
 }
 assert.throws(()=>makeRequest(st,'shell',{command:'untrusted'}));assert.throws(()=>makeRequest(st,'task-ack',{task_id:'fixture-task',outcome:'accepted',command:'untrusted'}));
});
test('optional native dirty count is carried by a signed observation',()=>{
 const st={...identity(),origin:'https://fixture.example.test',tenant_id:'1',runner_id:'fixture-runner',installation_epoch:1};
 const git={state:'observed',head:null,branch:'dev',dirty:true,dirty_file_count:3,ahead:null,behind:null,upstream_checked_at:null,repository_state:'independent'};
 const payload={schema:'dev.observation.v1',observation_id:'obs-fixture-count',binding_id:'fixture-binding',binding_revision:1,capture_seq:1,observed_at:Math.floor(Date.now()/1000),task_id:null,facts:{git}};
 const request=makeRequest(st,'observations',payload);
 assert.equal(request.message.payload.facts.git.dirty_file_count,3);
 assert.ok(verifySignature(request,st.public_key));
 git.dirty_file_count=-1;assert.throws(()=>makeRequest(st,'observations',payload),/SCHEMA_INVALID/);
 delete git.dirty_file_count;assert.ok(verifySignature(makeRequest(st,'observations',payload),st.public_key));
});
