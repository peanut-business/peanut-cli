import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers/runner-app.js';
import {register} from '../lib/runner/l0.js';
import {writeL0} from '../lib/runner/l0-state.js';
import {cycle} from '../lib/runner/l0-loop.js';
import {valid} from '../lib/runner/wire.js';

test('running agent rereads registrations before dispatch and never accepts a path from center',async t=>{
  const {root}=fixture(t),dir=root+'/.local/runner',state={runner_id:'runner_1'},scopes=[];
  register(scopes,root);
  const task={task_id:'task_1',scope_id:scopes[0].scope_id,kind:'dev_check'};
  assert.ok(valid('task',task));assert.ok(!valid('task',{...task,root:'/'}));
  writeL0(dir,{...state,scopes});
  const transport=async(_,route,data)=>{
    assert.ok(valid(route.replace('-','_'),data));
    if(route==='heartbeat')assert.equal(data.scopes[0].version,'1.0.0');
    if(route==='poll'){
      writeL0(dir,{...state,scopes:[]});
      return {tasks:[task]};
    }
    if(route==='task-ack')assert.equal(data.result.error,'APPLICATION_NOT_REGISTERED');
  };
  await cycle(state,dir,'1.0.0',{transport,execute:()=>assert.fail()});
});

test('heartbeat and another check proceed while checks run, writes block polling',async t=>{
  const {drain}=await import('../lib/runner/l0-loop.js');
  const first=fixture(t),second=fixture(t),dir=first.root+'/.local/runner',state={runner_id:'runner_1'},scopes=[];
  register(scopes,first.root,'first');register(scopes,second.root,'second');
  writeL0(dir,{...state,scopes});
  const gates=[],polls=[];let beats=0;
  const transport=async(_,route,data)=>{
    assert.ok(valid(route.replace('-','_'),data));
    if(route==='heartbeat')beats++;
    if(route==='poll'){
      polls.push(data);
      return {tasks:[{task_id:'task_'+polls.length,scope_id:scopes[(polls.length-1)%2].scope_id,kind:polls.length<=2?'dev_check':'dev_plan'}]};
    }
  };
  const tick=()=>cycle(state,dir,'1.0.0',{transport,execute:()=>new Promise(r=>gates.push(()=>r({})))});
  await tick();await tick();
  assert.equal(gates.length,2);assert.deepEqual(polls[1].active_checks,['task_1']);
  gates.splice(0).forEach(f=>f());await drain();
  await tick();await tick();
  assert.equal(beats,4);assert.equal(polls.length,3);
  gates.pop()();await drain();
});

test('five distinct readers leave heartbeat available and suppress another poll',async t=>{
  const {drain}=await import('../lib/runner/l0-loop.js');
  const scopes=[],gates=[],state={runner_id:'runner_1'};
  for(let i=0;i<5;i++)register(scopes,fixture(t).root,'app'+i);
  const dir=scopes[0].root+'/.local/runner';
  writeL0(dir,{...state,scopes});
  let beats=0,polls=0;
  const transport=async(_,route,data)=>{
    if(route==='heartbeat'){beats++;assert.ok(valid('heartbeat',data));}
    if(route==='poll'){polls++;return {tasks:scopes.map(({scope_id},i)=>({task_id:'task_'+i,scope_id,kind:'dev_check'}))};}
  };
  const tick=()=>cycle(state,dir,'0.3.29+abc123',{transport,execute:()=>new Promise(r=>gates.push(r))});
  await tick();await tick();
  assert.deepEqual([gates.length,beats,polls],[5,2,1]);
  gates.forEach(resolve=>resolve({}));await drain();
});
