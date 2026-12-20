import {send} from './wire.js';
import {readL0} from './l0-state.js';
import {application} from './l0.js';
import {Worker} from 'node:worker_threads';

export function heartbeatPayload(local,version){
  const scopes=local.scopes.map(({scope_id,label,root})=>{
    try{return {scope_id,label,...application(root)};}
    catch{return {scope_id,label,unavailable:true};}
  });
  return {runner_version:version,cli_version:version,scopes,
    capabilities:['dev_check','dev_plan','dev_apply','dev_recover','dev_commit_push']};
}

// Blocking native commands run off the device's heartbeat and control loop.
function runWorker(root,task,progress){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./task-worker.js',import.meta.url),{workerData:{root,task}});
    // Only a read-only probe may be terminated. Mutations keep exclusivity until exit.
    const timer=task.kind==='dev_check'?setTimeout(async()=>{
      await worker.terminate();
    },10*60_000):null;
    worker.on('message',message=>{
      if(message.result)resolve(message.result);
      else progress(message.progress).catch(()=>progress(message.progress)).then(()=>worker.postMessage(true),()=>worker.postMessage(false));
    });
    worker.once('error',reject);
    worker.once('exit',code=>{clearTimeout(timer);reject(new Error(timer&&code===1?'RUNNER_CHECK_TIMEOUT':'RUNNER_WORKER_EXITED'));});
  });
}

const active=new Map(),pending=new Map();
export async function drain(){
  await Promise.all([...active.values()].map(item=>item.done));
}

export async function cycle(state,dir,version,{heartbeatDue=true,transport=send,execute=runWorker}={}){
  const post=(route,payload)=>transport(state,route,payload);
  if(heartbeatDue)await post('heartbeat',heartbeatPayload(readL0(dir,state),version));
  for(const [id,receipt] of pending){
    try{await post('task-ack',receipt);}
    catch(e){if(!['TASK_MISMATCH','SCHEMA_INVALID'].includes(e.message))throw e;}
    pending.delete(id);
  }
  if(active.size>=5||[...active.values()].some(item=>item.task.kind!=='dev_check'))return;
  const running=[...active.keys()];
  const work=await post('poll',{limit:5-running.length,...(running.length?{active_checks:running}:{})});
  for(const task of work.tasks){
    if(active.size>=5||[...active.values()].some(({task:t})=>t.scope_id===task.scope_id||t.kind!=='dev_check'||task.kind!=='dev_check'))break;
    const scope=readL0(dir,state).scopes.find(row=>row.scope_id===task.scope_id);
    const ack=(outcome,result)=>({task_id:task.task_id,outcome,result});
    const item={task};
    active.set(task.task_id,item);
    item.done=(async()=>{
      let result;
      try{
        if(!scope)throw new Error('APPLICATION_NOT_REGISTERED');
        result=await execute(scope.root,task,data=>post('task-ack',ack('running',data)));
      }catch(error){
        result={error:/^[A-Z][A-Z0-9_]+$/.test(error.message)||error.userFacing?error.message:'本地操作失败，请核对登记目录、应用清单和 Git 状态'};
      }
      const receipt=ack(result.error?'dev_failed':'completed',result);
      try{await post('task-ack',receipt);}
      catch{pending.set(task.task_id,receipt);}
      finally{active.delete(task.task_id);}
    })();
  }
}
