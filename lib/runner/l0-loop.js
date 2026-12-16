import {randomBytes} from 'node:crypto';
import {send} from './wire.js';
import {discover,collect} from './l0.js';
import {pruneDetachedCandidates,readL0,writeL0,allocate,proof,compact} from './l0-state.js';
import {qualifyDevLocal} from './dev-local-policy.js';
import {r4Command,devSourceApply,devSourceRecover,devSourceOutcome} from './r4.js';

const now=()=>Math.floor(Date.now()/1000);
const oid=()=> 'obs_'+randomBytes(16).toString('hex');
export const heartbeatPayload=(v,version,proofs=[],devLocal=false,devLocalWrite=false)=>({runner_version:version,cli_version:version,
  capabilities:['discover','collect',...(devLocal&&v.scopes.some(s=>s.dev_local===true)?['dev_preflight','dev_preflight_resolve',...(devLocalWrite?['dev_apply_upgrade','dev_recover_upgrade','dev_execution_batches']:[])]:[])],counter_proofs:proofs,
  scopes:v.scopes.map(({scope_id,label,dev_local})=>({scope_id,label,...(devLocal&&dev_local===true?{dev_local:true}:{})}))});
const reason=e=>e.message==='ROOT_IDENTITY_CHANGED'||e.message==='DEV_LOCAL_SOURCE_CHANGED'?'IDENTITY_MISMATCH':e.message==='SCOPE_DENIED'||/^(?:DEV_LOCAL_|R4_TRUST_)/.test(e.message)?'UNAUTHORIZED':e.message==='DISCOVERY_LIMIT'?'BUSY':'UNREADABLE';
const mutation=t=>['dev_apply_upgrade','dev_recover_upgrade'].includes(t.kind);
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
  return {...prior,kind:'ack',payload:{task_id:task.task_id,outcome:'dev_source_complete',phase:result.phase,
    plan_sha256:task.plan_sha256,...(task.execution_id!==undefined?{execution_id:task.execution_id}:{}),recovery_available:result.recovery_available===true,runtime_verified:false}};
}
async function finish(state,task,record,dir,v){
  if(record.kind==='observation'){
    await send(state,'observations',record.payload,record.request_id);
  }else await send(state,'task-ack',record.payload,record.request_id);
  record.done=true;writeL0(dir,v);
}
async function handle(state,task,dir,v,devLocal=false,devLocalWrite=false){
  if(task.expires_at<now())return;
  const previous=v.tasks[task.task_id];
  if(previous){
    // Replay the same durable terminal intent; don't re-collect a completed task.
    if(!previous.done)await finish(state,task,previous,dir,v);
    return;
  }
  const accepted={task_id:task.task_id,outcome:'accepted'};
  await send(state,'task-ack',accepted);
  if(mutation(task)){
    const prior={kind:'mutation_pending',task,mutation:true,request_id:randomBytes(16).toString('hex'),expires_at:task.expires_at,done:false};
    v.tasks[task.task_id]=prior;writeL0(dir,v);
    let result;
    try{
      const execute=task.kind==='dev_apply_upgrade'?devSourceApply:devSourceRecover;
      result=await execute(task,dir,state,{enabled:devLocal&&devLocalWrite});
    }catch{result=devSourceOutcome(task,dir,state);}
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
  }catch(e){record={kind:'ack',payload:{task_id:task.task_id,outcome:'failed',reason:reason(e)}};}
  record.request_id=randomBytes(16).toString('hex');record.expires_at=task.expires_at;record.done=false;
  if(task.kind==='dev_preflight'){record.preflight=true;record.task=task;}
  v.tasks[task.task_id]=record;writeL0(dir,v);
  await finish(state,task,record,dir,v);
}
export async function cycle(state,dir,version,{heartbeatDue=true,devLocal=false,devLocalWrite=false}={}){
  const v=readL0(dir,state);if(compact(v,now()))writeL0(dir,v);
  if(heartbeatDue)await send(state,'heartbeat',heartbeatPayload(v,version,[],devLocal,devLocalWrite));
  // A write receipt must be retried even if its lease is no longer returned
  // by poll, and even when local write opt-in has since been turned off.
  for(const [id,old] of Object.entries(v.tasks)){
    if((!old.mutation&&!old.preflight)||old.done)continue;
    const record=old.kind==='mutation_pending'?mutationReceipt(old.task,old,devSourceOutcome(old.task,dir,state)):old;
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
      await send(state,'heartbeat',heartbeatPayload(v,version,proofs,devLocal,devLocalWrite));
      if(rollback)return;
    }
  }
  for(const task of work.tasks){try{await handle(state,task,dir,v,devLocal,devLocalWrite);}catch(e){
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
