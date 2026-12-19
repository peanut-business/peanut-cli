import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {selectPsmServices,psmRestart,psmMaintenance,psmRestoreOriginal} from '../lib/runner/psm.js';

const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
async function fixture(fn){
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'peanut-psm-')));
  const root=path.join(dir,'app'),shared=path.join(dir,'shared'),other=path.join(dir,'other');
  for(const d of [path.join(root,'server'),path.join(root,'web'),shared,other])fs.mkdirSync(d,{recursive:true});
  const service=(n,cwd,port,args=[])=>({id:uuid(n),workingDirectory:cwd,port,arguments:args});
  const php=service(1,path.join(root,'server'),5020);
  const web=service(2,path.join(root,'web'),5173);
  const collab=service(3,shared,5022,['--env-file='+path.join(root,'server/private/collaboration/service/runtime.env')]);
  const unrelated=service(4,other,5023);
  const registry={resources:{local_listeners:[
    {environment:'local-development',role:'backend',working_directory:'server',port:5020},
    {environment:'local-development',role:'admin',working_directory:'web',port:5173}
  ]}};
  const env={id:uuid(10),services:[php,web,collab,unrelated]},project={id:uuid(11),environments:[env]},workspace={projects:[project]};
  const states=new Map([[php.id,'running'],[web.id,'running'],[collab.id,'exited'],[unrelated.id,'running']]);
  const actions=[];
  const probe=s=>states.get(s.serviceID)==='running'?'matched':'absent';
  const call=async(name,args)=>{
    if(name==='workspace_list')return workspace;
    assert.equal(args.projectID,project.id);assert.equal(args.environmentID,env.id);
    if(name==='service_status')return {status:{id:args.serviceID,projectID:project.id,environmentID:env.id,state:states.get(args.serviceID)}};
    assert.notEqual(args.serviceID,unrelated.id);
    actions.push([name,args.serviceID]);
    states.set(args.serviceID,name==='service_stop'?'exited':'running');return {};
  };
  try{await fn({root,registry,workspace,env,project,php,web,collab,unrelated,states,actions,call,probe});}
  finally{fs.rmSync(dir,{recursive:true,force:true});}
}
test('PSM matches registered app and exact linked collaboration, not unrelated roots',()=>fixture(async f=>{
  assert.deepEqual(selectPsmServices(f.root,f.registry,f.workspace).map(x=>x.role),['backend','admin','collaboration']);
  f.env.services[0].port=5021;
  assert.throws(()=>selectPsmServices(f.root,f.registry,f.workspace),/PSM_TARGET_UNVERIFIED/);
}));
test('PSM rejects another environment sharing the app source',()=>fixture(async f=>{
  f.project.environments.push({id:uuid(12),services:[{...f.php,id:uuid(5),port:5026}]});
  assert.throws(()=>selectPsmServices(f.root,f.registry,f.workspace),/PSM_TARGET_AMBIGUOUS/);
}));
test('PSM graceful restart only touches originally running app services in dependency order',()=>fixture(async f=>{
  const stages=[];
  const result=await psmRestart(f.call,f.root,f.registry,{probe:f.probe,wait:async()=>{},onStage:(stage,rows)=>stages.push([stage,rows])});
  assert.equal(result.status,'restarted');
  assert.deepEqual(f.actions,[['service_stop',f.web.id],['service_stop',f.php.id],['service_start',f.php.id],['service_start',f.web.id]]);
  assert.equal(f.states.get(f.collab.id),'exited');assert.equal(f.states.get(f.unrelated.id),'running');
  assert.equal(stages[1][0],'stopped');assert.ok(stages[1][1].every(r=>r.state==='exited'&&r.listener==='absent'));
}));
test('PSM failed stop restores the original running set and does not claim success',()=>fixture(async f=>{
  const call=async(name,args)=>{
    if(name==='service_stop'&&args.serviceID===f.php.id)throw Error('fixture refusal');
    return f.call(name,args);
  };
  const result=await psmRestart(call,f.root,f.registry,{probe:f.probe,wait:async()=>{}});
  assert.equal(result.status,'restored_after_failure');
  assert.equal(f.states.get(f.php.id),'running');assert.equal(f.states.get(f.web.id),'running');
}));
test('PSM mismatched listener refuses any service mutation',()=>fixture(async f=>{
  await assert.rejects(psmRestart(f.call,f.root,f.registry,{probe:()=> 'unknown',wait:async()=>{}}),/PSM_STATUS_UNVERIFIED/);
  assert.deepEqual(f.actions,[]);
}));
test('native maintenance only invokes the original operation after all services stop',()=>fixture(async f=>{
  const result=await psmMaintenance(f.call,f.root,f.registry,async()=>{
    assert.ok([f.php,f.web,f.collab].every(x=>f.states.get(x.id)==='exited'));
    return 'native-verified';
  },{probe:f.probe,wait:async()=>{}});
  assert.equal(result.status,'restarted');assert.equal(result.value,'native-verified');
}));
test('native maintenance failure keeps the original target stopped for recovery',()=>fixture(async f=>{
  const result=await psmMaintenance(f.call,f.root,f.registry,async()=>{throw Error('native failure');},{probe:f.probe,wait:async()=>{}});
  assert.equal(result.status,'maintenance_required');
  assert.ok([f.php,f.web,f.collab].every(x=>f.states.get(x.id)==='exited'));
  assert.equal(f.states.get(f.unrelated.id),'running');
  assert.ok(f.actions.every(x=>x[0]==='service_stop'));
}));
test('recovery starts only the originally running set after a verified native operation',()=>fixture(async f=>{
  let before;
  const result=await psmMaintenance(f.call,f.root,f.registry,async()=>{throw Error('fixture failure');},{
    probe:f.probe,wait:async()=>{},onStage:(phase,publicRows,localRows)=>{if(phase==='prepared')before=localRows;}
  });
  assert.equal(result.status,'maintenance_required');
  const count=f.actions.length;
  const ready=await psmRestoreOriginal(f.call,f.root,f.registry,before,{probe:f.probe,checkOnly:true});
  assert.equal(ready.status,'restore_ready');assert.equal(f.actions.length,count);
  const restored=await psmRestoreOriginal(f.call,f.root,f.registry,before,{probe:f.probe,wait:async()=>{}});
  assert.equal(restored.status,'restored');
  assert.deepEqual(f.actions.slice(count),[['service_start',f.php.id],['service_start',f.web.id]]);
  assert.equal(f.states.get(f.collab.id),'exited');assert.equal(f.states.get(f.unrelated.id),'running');
  await psmRestoreOriginal(f.call,f.root,f.registry,before,{probe:f.probe,wait:async()=>{}});
  assert.equal(f.actions.length,count+2);
}));
test('recovery refuses changed PSM targets and originally stopped service now running',()=>fixture(async f=>{
  let before;
  await psmMaintenance(f.call,f.root,f.registry,async()=>{throw Error('fixture failure');},{
    probe:f.probe,wait:async()=>{},onStage:(phase,publicRows,localRows)=>{if(phase==='prepared')before=localRows;}
  });
  const count=f.actions.length;
  f.states.set(f.collab.id,'running');
  await assert.rejects(psmRestoreOriginal(f.call,f.root,f.registry,before,{probe:f.probe,wait:async()=>{}}),/PSM_TARGET_CHANGED/);
  f.states.set(f.collab.id,'exited');f.php.arguments=['changed'];
  await assert.rejects(psmRestoreOriginal(f.call,f.root,f.registry,before,{probe:f.probe,wait:async()=>{}}),/PSM_TARGET_CHANGED/);
  assert.equal(f.actions.length,count);
}));

test('central web services require the registered UUID, directory and port',()=>fixture(f=>{
  f.registry.resources.local_listeners = [
    {environment:'central-web-development',id:'api',database:'db',working_directory:'server',port:5020,service_manager_service_id:f.php.id},
    {environment:'central-web-development',api:'api',port:5173,service_manager_service_id:f.web.id}
  ];
  const select = () => selectPsmServices(f.root,f.registry,f.workspace);
  assert.throws(select,/PSM_TARGET_AMBIGUOUS/);
  f.env.services = [f.php,f.web,f.unrelated];
  assert.equal(select()[0].serviceID,f.php.id);
  f.registry.resources.local_listeners[1].service_manager_service_id=f.unrelated.id;
  assert.throws(select,/PSM_TARGET_UNVERIFIED/);
}));
