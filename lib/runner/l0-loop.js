import {send} from './wire.js';
import {readL0} from './l0-state.js';
import {application} from './l0.js';
import {runTask} from './r4.js';

export function heartbeatPayload(local,version){
  const scopes=local.scopes.map(({scope_id,label,root})=>{
    try{return {scope_id,label,...application(root)};}
    catch{return {scope_id,label,unavailable:true};}
  });
  return {runner_version:version,cli_version:version,scopes,
    capabilities:['dev_check','dev_plan','dev_apply','dev_recover','dev_commit_push']};
}

// Retry a lost receipt before polling again. The center assigns each task once.
let pending;
export async function cycle(state,dir,version,{heartbeatDue=true,transport=send,execute=runTask}={}){
  const post=(route,payload)=>transport(state,route,payload);
  if(heartbeatDue)await post('heartbeat',heartbeatPayload(readL0(dir,state),version));
  if(pending){
    try{await post('task-ack',pending);}
    catch(e){if(!['TASK_MISMATCH','SCHEMA_INVALID'].includes(e.message))throw e;}
    pending=null;
  }
  const work=await post('poll',{limit:1});
  for(const task of work.tasks){
    const scope=readL0(dir,state).scopes.find(row=>row.scope_id===task.scope_id);
    const ack=(outcome,result)=>({task_id:task.task_id,outcome,result});
    let result;
    try{
      if(!scope)throw new Error('APPLICATION_NOT_REGISTERED');
      result=await execute(scope.root,task,data=>post('task-ack',ack('running',data)));
    }catch(error){
      result={error:/^[A-Z][A-Z0-9_]+$/.test(error.message)?error.message:'本地操作失败，请核对登记目录、应用清单和 Git 状态'};
    }
    pending=ack(result.error?'dev_failed':'completed',result);
    await post('task-ack',pending);
    pending=null;
  }
}
