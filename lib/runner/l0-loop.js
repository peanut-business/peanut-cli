import {randomBytes} from 'node:crypto';
import {send} from './wire.js';
import {discover,collect,developmentWorkspace} from './l0.js';
import {nativeGitReview,centerGitDiff} from './l0-git.js';
import {pruneDetachedCandidates,readL0,writeL0,allocate,proof,compact,notifyRuntimeCheck} from './l0-state.js';
import {qualifyDevLocal} from './dev-local-policy.js';
import {verifiedGitUpgrade,resumeSourceServices,resumePreparedServices,r4Command,devSourceApply,devSourceRecover,devSourceOutcome,devGitDelivery,devGitDeliveryOutcome,devAdoptPrepared,devAdoptPreparedOutcome} from './r4.js';

const now=()=>Math.floor(Date.now()/1000);
const oid=()=> 'obs_'+randomBytes(16).toString('hex');
export function bindingWriteAllowed(task, grant, bindings) {
  if (Array.isArray(grant)) return grant.some(item => bindingWriteAllowed(task, item, bindings));
  if (!grant || task.binding_id !== grant.id) return false;
  const current = bindings[grant.id];
  return current?.root_id === grant.root_id && current?.revision === grant.revision &&
    task.root_id === grant.root_id && task.binding_revision === grant.revision;
}

export function heartbeatPayload(v,version,proofs=[],devLocal=false,devLocalWrite=false,writeBinding) {
  const capabilities = ['discover','collect'];
  const selected = new Set();
  for (const id of [writeBinding].flat()) {
    const root = id && v.bindings?.[id]?.root_id;
    const scope = root && v.candidates?.find(row => row.candidate.root_id === root)?.scope_id;
    if (scope) selected.add(scope);
  }
  const scopes = v.scopes.map(scope=>{
    const row = {scope_id:scope.scope_id,label:scope.label};
    if (!devLocal || scope.dev_local!==true) return row;
    row.dev_local = true;
    const permitted = !writeBinding || selected.has(scope.scope_id);
    if (permitted && scope.git_delivery===true) row.git_delivery = true;
    if (permitted && (devLocalWrite || writeBinding) && scope.prepared_adoption) row.prepared_adoption = true;
    return row;
  });
  if (scopes.some(row=>row.dev_local)) {
    capabilities.push('dev_preflight','dev_preflight_resolve','dev_git_review','dev_git_diff');
    if (scopes.some(row=>row.git_delivery)) capabilities.push('dev_git_delivery');
    if (devLocalWrite || scopes.some(row=>row.dev_local && selected.has(row.scope_id))) {
      capabilities.push('dev_apply_upgrade','dev_recover_upgrade','dev_execution_batches');
      if (scopes.some(row=>row.prepared_adoption)) capabilities.push('dev_adopt_prepared');
    }
  }
  return {runner_version:version,cli_version:version,capabilities,counter_proofs:proofs,scopes};
}
const reason=e=>e.message==='ROOT_IDENTITY_CHANGED'||e.message==='DEV_LOCAL_SOURCE_CHANGED'?'IDENTITY_MISMATCH':e.message==='SCOPE_DENIED'||/^(?:DEV_LOCAL_|R4_TRUST_)/.test(e.message)?'UNAUTHORIZED':e.message==='DISCOVERY_LIMIT'?'BUSY':'UNREADABLE';
// Explicit locally thrown codes only. Never log native exception text or
// dynamically accepted remote error codes.
const SAFE_DIAGNOSTIC_CODES=new Set([
  'ALREADY_PAIRED','CAPTURE_SEQUENCE_EXHAUSTED','CENTER_ORIGIN_INVALID',
  'COMMAND_UNSUPPORTED','CONTRACT_UNSUPPORTED','DEVICE_AUTH_DENIED',
  'DEV_LOCAL_BINDING_MISMATCH','DEV_LOCAL_DIRTY','DEV_LOCAL_DISABLED',
  'DEV_LOCAL_ENVIRONMENT_DENIED','DEV_LOCAL_EXECUTION_AUTHORIZATION_UNKNOWN','DEV_LOCAL_EXECUTION_BATCH_REQUIRED',
  'DEV_LOCAL_EXECUTION_BATCH_UNSUPPORTED','DEV_LOCAL_GIT_UNVERIFIED','DEV_LOCAL_OBSERVE_ONLY',
  'DEV_LOCAL_OPERATION_FROZEN','DEV_LOCAL_PLAN_MISMATCH','DEV_LOCAL_PROTECTED_RECOVERY_REQUIRED',
  'DEV_LOCAL_RECOVERY_GIT_CHANGED','DEV_LOCAL_RECOVERY_INVALID','DEV_LOCAL_RECOVERY_LIMIT',
  'DEV_LOCAL_RECOVERY_PATH_DENIED','DEV_LOCAL_RECOVERY_UNATTRIBUTED','DEV_LOCAL_RECOVERY_UNVERIFIED',
  'DEV_LOCAL_RECOVERY_VERIFY_FAILED','DEV_LOCAL_REPORT_MISSING','DEV_LOCAL_RESOLUTION_INVALID',
  'DEV_LOCAL_RESOLUTION_RECEIPT_MISMATCH','DEV_LOCAL_SCOPE_REQUIRED','DEV_LOCAL_SOURCE_CHANGED',
  'DEV_LOCAL_SOURCE_VERIFY_FAILED','DEV_LOCAL_STABLE_REQUIRED','DEV_LOCAL_TARGET_DENIED',
  'DEV_LOCAL_TASK_DENIED','DEV_LOCAL_TRUST_TARGET_MISMATCH','DISCOVERY_LIMIT',
  'DEV_GIT_DIFF_REQUIRES_LOCAL_REVIEW','DEV_GIT_DIFF_UNAVAILABLE','DEV_GIT_REVIEW_CHANGED','DEV_GIT_REVIEW_UNAVAILABLE','DEV_GIT_SELECTION_INVALID',
  'INVALID','KEY_INVALID','L0_INSTALLATION_CHANGED',
  'MANIFEST_INVALID','PAIRING_INPUT_INVALID','PAIRING_TICKET_INVALID',
  'PENDING_ENROLLMENT_EXISTS','PROFILE_INVALID','R4_APP_REQUIRED',
  'R4_BINDING_REQUIRED','R4_BINDING_UNKNOWN','R4_BLOCKED_RECEIPT_REQUIRED',
  'R4_EDITION_MISMATCH','R4_FILE_UNREADABLE','R4_FIXED_INPUT_CHANGED',
  'R4_FIXED_INPUT_INVALID','R4_FIXED_INPUT_REQUIRED','R4_GIT_UNAVAILABLE',
  'R4_INPUT_CHANGED','R4_INSTANCE_INPUT_INVALID','R4_INSTANCE_INPUT_REQUIRED',
  'R4_INSTANCE_INPUT_TOO_LARGE','R4_INVENTORY_INVALID','R4_MODULE_LOCK_INVALID',
  'R4_NATIVE_PLAN_INVALID','R4_NATIVE_RESOLUTION_FAILED','R4_PATH_DENIED',
  'R4_PHP_INVALID','R4_PHP_REQUIRED','R4_PLAN_DIR_NOT_IGNORED',
  'R4_RECEIPT_MISSING','R4_REPORT_INVALID','R4_RESOLUTION_INVALID',
  'R4_RESOLUTION_REQUIRED','R4_SELF_PLAN_DENIED','R4_STATE_UNSAFE',
  'R4_TRUST_REQUIRED','R5_ACK_EXPIRED','R5_ACK_MISMATCH',
  'R5_ACK_SIGNATURE','R5_APPROVAL_MISMATCH','R5_CERTIFICATE_MISMATCH',
  'R5_CHAIN_INVALID','R5_CHALLENGE_INVALID','R5_CHECKPOINT_RECONCILE_REQUIRED',
  'R5_CHECKPOINT_REQUIRED','R5_CHECKPOINT_ROLLBACK','R5_CHECKPOINT_SIGNATURE',
  'R5_CONTROL_PLANE_DENIED','R5_DEVICE_REVOKED','R5_EQUAL_VERSION_DENIED',
  'R5_INTENT_MISMATCH','R5_KEY_SEPARATION','R5_LEDGER_FROZEN',
  'R5_LEDGER_INVALID','R5_LEDGER_LIMIT','R5_LEDGER_UNSAFE',
  'R5_LOCAL_GATE_BLOCKED','R5_MTLS_REQUIRED','R5_NATIVE_EVIDENCE_INCOMPLETE',
  'R5_NATIVE_READY_PLAN_REQUIRED','R5_NO_SOURCE_CHANGE','R5_ORIGIN_MISMATCH',
  'R5_OVERLAP_BLOCKED','R5_PERMIT_EXPIRED','R5_PERMIT_SIGNATURE',
  'R5_POLICY_CHANGED','R5_ROOT_SIGNATURE','R5_SCHEMA_INVALID',
  'R5_START_ACK_DENIED','R5_TRANSITION_DENIED','R5_TRUST_EXPIRED',
  'R5_VERSION_RANGE_DENIED','RESPONSE_BINDING_INVALID','RESPONSE_INVALID',
  'RESPONSE_SIGNATURE_INVALID','ROOT_IDENTITY_CHANGED','SCHEMA_INVALID',
  'SCOPE_DENIED','SCOPE_INVALID','STATE_DIRECTORY_UNSAFE',
  'STATE_FILE_UNSAFE','STATE_INVALID','UNREADABLE',
  'UNSUPPORTED',
]);
function diagnosticCode(e){
  return typeof e?.message==='string'&&SAFE_DIAGNOSTIC_CODES.has(e.message)?e.message:'UNKNOWN';
}
function logTaskFailure(task,code,mappedReason){
  // Task identifiers and kinds have already passed signed wire validation.
  // Diagnostics must not interrupt durable receipt handling.
  try{process.stderr.write(JSON.stringify({task_id:task.task_id,kind:task.kind,code,mappedReason})+'\n');}catch{}
}
const mutation=t=>['dev_apply_upgrade','dev_recover_upgrade','dev_git_delivery','dev_adopt_prepared'].includes(t.kind);
const mutationOutcome=(task,dir,state)=>task.kind==='dev_git_delivery'?devGitDeliveryOutcome(task,dir,state):task.kind==='dev_adopt_prepared'?devAdoptPreparedOutcome(task,dir,state):devSourceOutcome(task,dir,state);
const rejected=e=>['BINDING_QUARANTINED','BINDING_REVISION_MISMATCH','TASK_EXPIRED','TASK_MISMATCH','SCOPE_DENIED','CAPTURE_CONFLICT','CAPTURE_ROLLBACK','NOT_FOUND'].includes(e.message);
export function preflightInvocation(task,prior){
  const opts={'--binding':task.binding_id,'--expected-stable-ref':task.ref};
  const r=task.resolution;
  if(!r)return {command:'preflight',opts};
  if(!prior?.done||prior.payload?.task_id!==r.original_task_id||prior.payload?.outcome!=='preflight_complete'||prior.payload?.report_id!==r.report_id)throw Error('DEV_LOCAL_RESOLUTION_RECEIPT_MISMATCH');
  const paths=a=>{
    if(!Array.isArray(a)||a.some(p=>typeof p!=='string'||p.includes(',')||p==='-'))throw Error('DEV_LOCAL_RESOLUTION_INVALID');
    return a.length?a.join(','):'-';
  };
  const all=[...r.preserve_paths,...r.replace_paths];
  if(!all.length||new Set(all).size!==all.length)throw Error('DEV_LOCAL_RESOLUTION_INVALID');
  return {command:'resolve-preflight',opts:{...opts,'--expected-report-id':r.report_id,'--confirm-plan-sha256':r.plan_sha256,
    '--preserve-paths':paths(r.preserve_paths),'--replace-paths':paths(r.replace_paths)}};
}
function mutationReceipt(task,prior,result){
  if(task.kind==='dev_git_delivery')return {...prior,kind:'ack',payload:{task_id:task.task_id,outcome:'git_delivery_complete',git_delivery:result}};
  if(task.kind==='dev_adopt_prepared')return {...prior,kind:'ack',payload:{task_id:task.task_id,outcome:'dev_adoption_complete',adoption:result}};
  return {...prior,kind:'ack',payload:{task_id:task.task_id,outcome:'dev_source_complete',phase:result.phase,
    plan_sha256:task.plan_sha256,...(task.execution_id!==undefined?{execution_id:task.execution_id}:{}),recovery_available:result.recovery_available===true,runtime_verified:false}};
}
async function finish(state,task,record,dir,v){
  if(record.kind==='observation'){
    await send(state,'observations',record.payload,record.request_id);
  }else await send(state,'task-ack',record.payload,record.request_id);
  record.done=true;
  if(record.payload?.diff)delete record.payload.diff;
  writeL0(dir,v);
  if(record.kind==='observation')notifyRuntimeCheck(dir,record.payload.observation_id);
}
async function handle(state,task,dir,v,devLocal=false,devLocalWrite=false,grant){
  if(task.expires_at<now())return;
  const previous=v.tasks[task.task_id];
  if(previous){
    // Replay the same durable terminal intent; don't re-collect a completed task.
    if(previous.kind==='mutation_pending')return;
    if(!previous.done){
      const record=previous;
      if(record!==previous){v.tasks[task.task_id]=record;writeL0(dir,v);}
      await finish(state,task,record,dir,v);
    }
    return;
  }
  const accepted={task_id:task.task_id,outcome:'accepted'};
  await send(state,'task-ack',accepted);
  if(mutation(task)){
    const prior={kind:'mutation_pending',task,mutation:true,request_id:randomBytes(16).toString('hex'),expires_at:task.expires_at,done:false};
    v.tasks[task.task_id]=prior;writeL0(dir,v);
    let result;
    try{
      const execute=task.kind==='dev_git_delivery'?devGitDelivery:task.kind==='dev_apply_upgrade'?devSourceApply:task.kind==='dev_adopt_prepared'?devAdoptPrepared:devSourceRecover;
      const permitted = grant ? bindingWriteAllowed(task,grant,v.bindings)
        : task.kind==='dev_git_delivery'||devLocalWrite;
      result=await execute(task,dir,state,{enabled:devLocal && permitted,managed:!!grant});
    }catch(e){logTaskFailure(task,diagnosticCode(e),'MUTATION_FALLBACK');result=mutationOutcome(task,dir,state);}
    if(result.pendingRestore)return;
    const record=mutationReceipt(task,prior,result);
    v.tasks[task.task_id]=record;writeL0(dir,v);
    await finish(state,task,record,dir,v);
    return;
  }
  // A crash after claiming a native preflight leaves a durable failed intent,
  // not a reason to run the same native operation twice. No source apply exists.
  if(task.kind==='dev_preflight'){
    v.tasks[task.task_id]={kind:'ack',preflight:true,task,payload:{task_id:task.task_id,outcome:'failed',reason:'TIMEOUT'},request_id:randomBytes(16).toString('hex'),expires_at:task.expires_at,done:false};
    writeL0(dir,v);
  }
  let record;
  try{
    if(task.kind==='discover'){
      const rows=discover(v.scopes,task.scope_ids);
      for(const row of rows){
        const index=v.candidates.findIndex(x=>x.candidate.root_id===row.candidate.root_id);
        if(index>=0)v.candidates[index]=row;else v.candidates.push(row);
      }
      if(v.candidates.length>1024)throw Error('DISCOVERY_LIMIT');
      record={kind:'ack',payload:{task_id:task.task_id,outcome:'discovery_complete',candidates:rows.map(r=>r.candidate)}};
    }else if(task.kind==='refresh'){
      const row=v.candidates.find(x=>x.candidate.root_id===task.root_id);
      if(!row)throw Error('SCOPE_DENIED');
      const prior=v.bindings[task.binding_id];
      if(prior&&(task.binding_revision<prior.revision||task.binding_revision===prior.revision&&prior.root_id!==task.root_id))throw Error('ROOT_IDENTITY_CHANGED');
      // Local root grant is the authority; a rebind still needs a candidate
      // previously discovered under a currently permitted local root.
      v.bindings[task.binding_id]={revision:task.binding_revision,root_id:task.root_id};
      if(prior&&prior.root_id!==task.root_id)pruneDetachedCandidates(v);
      const capture_seq=allocate(dir,v,task.binding_id,task.binding_revision);
      const observed_at=now(),facts=collect(row,v.scopes);
      record={kind:'observation',payload:{schema:'dev.observation.v1',observation_id:oid(),binding_id:task.binding_id,binding_revision:task.binding_revision,capture_seq,observed_at,task_id:task.task_id,facts}};
    }else if(task.kind==='dev_git_review'){
      if(!devLocal)throw Error('DEV_LOCAL_DISABLED');
      const binding=v.bindings[task.binding_id],row=v.candidates.find(x=>x.candidate.root_id===task.root_id);
      if(!binding||!row||binding.revision!==task.binding_revision||binding.root_id!==task.root_id)throw Error('DEV_LOCAL_BINDING_MISMATCH');
      const {root}=developmentWorkspace(row,v.scopes);
      const verifyUpgrade = head => verifiedGitUpgrade(task,dir,state,v,head);
      if(task.diff_selection){
        const selection=task.diff_selection,prior=v.tasks[selection.original_task_id];
        const review=prior?.payload?.review;
        if(!prior?.done||prior.rejected||prior.git_review_binding!==task.binding_id||prior.git_review_revision!==task.binding_revision||
          prior.payload.outcome!=='git_review_complete'||review?.review_sha256!==selection.review_sha256||
          !review.changes.some(c=>c.path===selection.path))throw Error('DEV_GIT_REVIEW_CHANGED');
        record={kind:'ack',git_review_binding:task.binding_id,git_review_revision:task.binding_revision,
          payload:{task_id:task.task_id,outcome:'git_review_complete',review,diff:centerGitDiff(root,selection,verifyUpgrade)}};
      }else{
      const review=nativeGitReview(root,verifyUpgrade);
      // Explicit review exports relative names and status only. Never send
      // patches, content hashes, index hashes, absolute paths or credentials.
      record={kind:'ack',git_review_binding:task.binding_id,git_review_revision:task.binding_revision,payload:{task_id:task.task_id,outcome:'git_review_complete',review:{
        head:review.head,review_sha256:review.review_sha256,changes:review.changes.map(({path,index_status,worktree_status})=>({path,index_status,worktree_status}))}}};
      }
    }else if(task.kind==='dev_preflight'){
      const binding=v.bindings[task.binding_id],row=v.candidates.find(x=>x.candidate.root_id===task.root_id);
      const qualify=()=>qualifyDevLocal({enabled:devLocal,task,binding,record:row,scopes:v.scopes});
      qualify();
      const invocation=preflightInvocation(task,v.tasks[task.resolution?.original_task_id]);
      const result=await r4Command(invocation.command,invocation.opts,dir,state);
      qualify();
      if(!result.stored||typeof result.report_id!=='string')throw Error('DEV_LOCAL_REPORT_MISSING');
      record={kind:'ack',payload:{task_id:task.task_id,outcome:'preflight_complete',report_id:result.report_id}};
    }else throw Error('UNSUPPORTED');
  }catch(e){
    const backupFailure = task.kind === 'dev_preflight' &&
      ['BACKUP_EVENT_DENIED','BACKUP_CHECK_FAILED'].includes(e.message);
    const mapped = backupFailure ? e.message : reason(e);
    logTaskFailure(task,diagnosticCode(e),mapped);
    record={kind:'ack',payload:{task_id:task.task_id,outcome:'failed',reason:mapped}};
  }
  record.request_id=randomBytes(16).toString('hex');record.expires_at=task.expires_at;record.done=false;
  if(task.kind==='dev_preflight'){record.preflight=true;record.task=task;}
  v.tasks[task.task_id]=record;writeL0(dir,v);
  await finish(state,task,record,dir,v);
}
export async function cycle(state,dir,version,{heartbeatDue=true,devLocal=false,devLocalWrite=false,grant}={}){
  const v=readL0(dir,state);if(compact(v,now()))writeL0(dir,v);
  // Keep an empty allowlist restricted if every pinned revision went stale.
  const writeBinding = grant && [grant].flat().filter(item => {
    const current = v.bindings[item.id];
    return current && current.root_id === item.root_id && current.revision === item.revision;
  }).map(item => item.id);
  if(heartbeatDue)await send(state,'heartbeat',heartbeatPayload(v,version,[],devLocal,devLocalWrite,writeBinding));
  // A write receipt must be retried even if its lease is no longer returned
  // by poll, and even when local write opt-in has since been turned off.
  for(const [id,old] of Object.entries(v.tasks)){
    if((!old.mutation&&!old.preflight)||old.done)continue;
    if(old.kind==='mutation_pending' && ['dev_apply_upgrade','dev_recover_upgrade'].includes(old.task.kind)){
      try {
        const allowed=devLocal && (devLocalWrite || bindingWriteAllowed(old.task,grant,v.bindings));
        if(!await resumeSourceServices(old.task,dir,state,allowed))continue;
      } catch(error) {
        logTaskFailure(old.task,diagnosticCode(error),'RESTORE_PENDING');
        continue;
      }
    }
    if(old.kind==='mutation_pending' && old.task.kind==='dev_adopt_prepared'){
      try{
        await resumePreparedServices(old.task,dir,state,devLocal && bindingWriteAllowed(old.task,grant,v.bindings));
      }catch(error){
        logTaskFailure(old.task,diagnosticCode(error),'RESTORE_PENDING');
      }
    }
    const record=old.kind==='mutation_pending'?mutationReceipt(old.task,old,mutationOutcome(old.task,dir,state)):old;
    v.tasks[id]=record;writeL0(dir,v);
    try{await finish(state,old.task,record,dir,v);}catch(e){
      if(!rejected(e))throw e;
      record.done=true;record.rejected=e.message;writeL0(dir,v);
    }
  }
  const work=await send(state,'poll',{limit:5});
  if(work.counter_challenges.length){
    const proofs=work.counter_challenges.filter(x=>x.expires_at>=now()).map(x=>proof(v,x));
    if(proofs.length){
      // Proof must precede work when challenge indicates a reset; the center
      // may quarantine. Re-poll instead of executing potentially invalid tasks.
      const rollback=proofs.some(p=>p.allocated_highwater<work.counter_challenges.find(c=>c.challenge_id===p.challenge_id).minimum_allocated_highwater);
      await send(state,'heartbeat',heartbeatPayload(v,version,proofs,devLocal,devLocalWrite,writeBinding));
      if(rollback)return;
    }
  }
  for(const task of work.tasks){try{await handle(state,task,dir,v,devLocal,devLocalWrite,grant);}catch(e){
    // Verified binding/task-specific denials never stop unrelated work.
    if(rejected(e)){
      const previous=v.tasks[task.task_id];
      if(previous){previous.done=true;previous.rejected=e.message;writeL0(dir,v);}
      continue;
    }
    // Transport/global identity failure must stop the batch; retry durable intent.
    throw e;
  }}
}
