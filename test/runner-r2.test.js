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
