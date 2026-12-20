import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,plan,commands} from './helpers/runner-app.js';
import {runTask} from '../lib/runner/r4.js';
import {valid} from '../lib/runner/wire.js';
test('readback and preview are valid receipts with no raw plan contents',async t=>{
  const app=fixture(t),{run}=commands(app);
  for(const kind of ['dev_check','dev_plan']){
    const result=await runTask(app.root,{...plan,kind},undefined,run);
    assert.equal(result.latest,'1.1.0');
    assert.equal(result.version,'1.0.0');
    assert.ok(valid('task_ack',{task_id:'task_1',outcome:'completed',result}));
    assert.equal(result.plan_path,undefined);
  }
});
test('native conflict stops preview',async t=>{
  const app=fixture(t),{run}=commands(app);
  const result=await runTask(app.root,plan,undefined,(root,program,args)=>args.includes('--plan')?
    {status:'blocked',plan:{actions:[{path:'server/composer.json',reason:'dependency_conflict',conflict:true}]}}:run(root,program,args));
  assert.ok(result.error);
  assert.match(result.conflicts[0],/composer.json/);
});
test('a replaced plan gives actionable feedback',async t=>{
  const app=fixture(t),{run}=commands(app);
  await runTask(app.root,plan,undefined,run);
  await assert.rejects(runTask(app.root,{kind:'dev_apply',plan_id:'old'},undefined,run),
    {userFacing:true,message:'请重新预演'});
});
