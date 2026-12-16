import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,sign} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {sealDevRecovery,devSourceApply,devSourceRecover,devSourceOutcome,reconcileUnstarted} from '../lib/runner/r4.js';
import {compact,readL0,writeL0} from '../lib/runner/l0-state.js';
import {assertDevApplyReceipt} from '../lib/runner/dev-local-policy.js';
import {cycle} from '../lib/runner/l0-loop.js';
import {localScope,discover} from '../lib/runner/l0.js';
import {canonical,identity,keyId,valid} from '../lib/runner/wire.js';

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
test('unstarted settlement cannot be an arbitrary state override and uses a closed signed proof',async()=>{
  await assert.rejects(reconcileUnstarted({},'/not-a-profile',{state:'active'}),/DEV_LOCAL_TASK_DENIED/);
  const task_id='task_'+'a'.repeat(32),execution_id='exec_'+'b'.repeat(32),plan_sha256='c'.repeat(64);
  const proof={kind:'native_authorization_not_started',source_head:'d'.repeat(40),report_id:'r4_'+'e'.repeat(32),proof_sha256:'f'.repeat(64)};
  const ack={task_id,execution_id,plan_sha256,outcome:'dev_source_complete',phase:'blocked_no_change',recovery_available:false,runtime_verified:false,reconciliation:proof};
  assert.ok(valid('task_ack',ack));
  assert.ok(!valid('task_ack',{...ack,reconciliation:{...proof,kind:'operator_override'}}));
  assert.ok(!valid('task_ack',{...ack,reconciliation:{...proof,proof_sha256:'invalid'}}));
  assert.ok(!valid('task_ack',{...ack,reconciliation:{...proof,raw_path:'/private/secret'}}));
  const parent=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-settle-deny-'));
  const dir=path.join(parent,'profile');fs.mkdirSync(dir,{mode:0o700});
  try{
    const state={state:'active',runner_id:'fixture',installation_epoch:1},binding_id='binding_'+'a'.repeat(32),task={task_id,execution_id,plan_sha256,binding_id,kind:'dev_apply_upgrade'};
    const opts={'--task':task_id,'--execution-id':execution_id,'--binding':binding_id,'--confirm-plan-sha256':plan_sha256};
    const file=path.join(dir,'dev-operation-'+task_id+'.json');
    for(const changed of [{phase:'source_partial'},{execution_receipt:{}},{seal:{}},{finished_at:null},{task:{...task,execution_id:'exec_'+'a'.repeat(32)}}]){
      fs.writeFileSync(file,JSON.stringify({task,phase:'outcome_unknown',started_at:100,finished_at:101,seal:null,...changed}),{mode:0o600});
      const before=fs.readFileSync(file);await assert.rejects(reconcileUnstarted(opts,dir,state),/DEV_LOCAL_RECOVERY_UNVERIFIED/);assert.deepEqual(fs.readFileSync(file),before);
    }
  }finally{fs.rmSync(parent,{recursive:true,force:true});}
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

// Exercise the real loop and signed wire contract without contacting a center.
function loopFixture(t){
  const root=fs.realpathSync(fs.mkdtempSync('/tmp/peanut-dev-loop-'));
  const dir=path.join(root,'profile'),app=path.join(root,'app');
  fs.mkdirSync(dir,{mode:0o700});fs.mkdirSync(app);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const center=identity(),state={...identity(),state:'active',origin:'https://fixture.example.test',
    tenant_id:'1',runner_id:'fixture',installation_epoch:1,center_public_key:center.public_key};
  const logs=[],acks=[];
  let tasks=[],failAck=false;
  t.mock.method(process.stderr,'write',chunk=>{logs.push(String(chunk));return true;});
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
    const {message:q}=JSON.parse(options.body);
    let payload;
    if(q.path.endsWith('/poll'))payload={tasks,counter_challenges:[]};
    else{
      assert.ok(q.path.endsWith('/task-ack'));
      assert.ok(valid('task_ack',q.payload));acks.push(q);
      if(failAck&&q.payload.outcome==='dev_source_complete'&&q.payload.task_id===tasks.at(-1).task_id){
        failAck=false;throw Error('synthetic transport interruption');
      }
      payload={task_id:q.payload.task_id,state:q.payload.outcome};
    }
    const m={protocol:q.protocol,direction:'response',audience:q.audience,method:q.method,path:q.path,
      tenant_id:q.tenant_id,runner_id:q.runner_id,installation_epoch:q.installation_epoch,request_id:q.request_id,
      key_id:keyId(center.public_key),issued_at:q.issued_at,request_nonce:q.nonce,request_sha256:sha(canonical(q)),http_status:200,payload};
    return new Response(canonical({message:m,signature:sign(null,Buffer.from(canonical(m)),center.private_key).toString('base64url')}),{status:200});
  });
  const base={kind:'dev_preflight',binding_id:'binding_fixture',binding_revision:1,root_id:'root_fixture',
    observe_only:false,environment:'development',channel:'stable',ref:'v5.1.43',source_head:'a'.repeat(40),
    expires_at:Math.floor(Date.now()/1000)+420};
  return {app,dir,state,base,logs,acks,setTasks:value=>{tasks=value;},interruptLastAck:()=>{failAck=true;},
    run:()=>cycle(state,dir,'0.3.14',{heartbeatDue:false,devLocal:true,devLocalWrite:false})};
}
test('loop ordinary failures log only fixed codes and preserve signed ack mapping',async t=>{
  const f=loopFixture(t);
  fs.mkdirSync(path.join(f.app,'.peanut'));
  fs.writeFileSync(path.join(f.app,'.peanut/application-manifest.json'),JSON.stringify({application:{slug:'fixture-app',version:'1.0.0'},edition:{name:'multi-tenant'},template:{version:'5.1.41'}}));
  const scope=localScope(f.app,'fixture'),record=discover([scope],[scope.scope_id])[0];
  const v=readL0(f.dir,f.state);v.scopes=[scope];v.candidates=[record];
  v.bindings[f.base.binding_id]={revision:1,root_id:record.candidate.root_id};writeL0(f.dir,v);
  const known={...f.base,root_id:record.candidate.root_id,task_id:'task_known'};
  f.setTasks([known]);await f.run();
  assert.deepEqual(f.acks.at(-1).payload,{task_id:known.task_id,outcome:'failed',reason:'UNAUTHORIZED'});
  assert.deepEqual(JSON.parse(f.logs[0]),{task_id:known.task_id,kind:known.kind,code:'DEV_LOCAL_SCOPE_REQUIRED',mappedReason:'UNAUTHORIZED'});
  const original=fs.lstatSync;
  t.mock.method(fs,'lstatSync',(file,...args)=>{
    if(file===f.app)throw Error('synthetic sensitive text /Users/secret/path/file.json');
    return original(file,...args);
  });
  const unknown={...known,task_id:'task_unknown'};
  f.setTasks([unknown]);await f.run();
  assert.deepEqual(f.acks.at(-1).payload,{task_id:unknown.task_id,outcome:'failed',reason:'UNREADABLE'});
  assert.deepEqual(JSON.parse(f.logs[1]),{task_id:unknown.task_id,kind:unknown.kind,code:'UNKNOWN',mappedReason:'UNREADABLE'});
  assert.equal(f.logs.length,2);assert.ok(f.logs.every(line=>line.split('\n').length===2));
  assert.doesNotMatch(f.logs.join(''),/secret|sensitive|file\.json/);
  const saved=readL0(f.dir,f.state);assert.equal(saved.tasks[known.task_id].done,true);assert.equal(saved.tasks[unknown.task_id].done,true);
  const count=f.acks.length;f.setTasks([known,unknown]);await f.run();assert.equal(f.acks.length,count);assert.equal(f.logs.length,2);
});
test('loop apply and recover exceptions preserve durable fallback receipts and replay without re-execution',async t=>{
  const f=loopFixture(t);
  const apply={...f.base,task_id:'task_'+'a'.repeat(32),kind:'dev_apply_upgrade',original_task_id:'task_preflight',
    report_id:'r4_fixture',plan_sha256:'b'.repeat(64),execution_id:'exec_'+'c'.repeat(32)};
  const recover={...apply,task_id:'task_'+'d'.repeat(32),kind:'dev_recover_upgrade',original_task_id:apply.task_id};
  const operation=task=>path.join(f.dir,'dev-operation-'+task.task_id+'.json');
  const identityFields={runner_id:f.state.runner_id,installation_epoch:f.state.installation_epoch};
  const original={identity:identityFields,task:apply,phase:'source_partial',seal:{file_count:1}};
  const attempt={identity:identityFields,task:recover,phase:'recovery_started'};
  fs.writeFileSync(operation(apply),JSON.stringify(original),{mode:0o600});
  fs.writeFileSync(operation(recover),JSON.stringify(attempt),{mode:0o600});
  f.setTasks([apply,recover]);f.interruptLastAck();
  await assert.rejects(f.run(),/synthetic transport interruption/);
  const expected=(task,phase,recovery_available)=>({task_id:task.task_id,outcome:'dev_source_complete',phase,
    plan_sha256:task.plan_sha256,execution_id:task.execution_id,recovery_available,runtime_verified:false});
  const first=readL0(f.dir,f.state);
  assert.deepEqual(first.tasks[apply.task_id].payload,expected(apply,'source_partial',true));
  assert.deepEqual(first.tasks[recover.task_id].payload,expected(recover,'outcome_unknown',false));
  assert.equal(first.tasks[apply.task_id].done,true);assert.equal(first.tasks[recover.task_id].done,false);
  assert.deepEqual(f.logs.map(line=>JSON.parse(line)),[apply,recover].map(task=>({task_id:task.task_id,kind:task.kind,code:'DEV_LOCAL_TASK_DENIED',mappedReason:'MUTATION_FALLBACK'})));
  const failedAck=f.acks.at(-1),count=f.acks.length;
  await f.run();
  assert.equal(f.acks.length,count+1);
  assert.equal(f.acks.at(-1).request_id,failedAck.request_id);assert.deepEqual(f.acks.at(-1).payload,failedAck.payload);
  const replayed=readL0(f.dir,f.state);
  assert.equal(replayed.tasks[recover.task_id].done,true);
  assert.deepEqual(replayed.tasks[recover.task_id].payload,first.tasks[recover.task_id].payload);
  assert.equal(f.logs.length,2);
  assert.deepEqual(JSON.parse(fs.readFileSync(operation(apply),'utf8')),original);
  assert.deepEqual(JSON.parse(fs.readFileSync(operation(recover),'utf8')),attempt);
});
