import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fixture,commands,plan,apply} from './helpers/runner-app.js';
import {runTask} from '../lib/runner/r4.js';

for(const failAt of ['','--confirm-development-plan','development-backup.php'])test('SQL only before migration '+failAt,async t=>{
  const app=fixture(t),{calls,run}=commands(app,{pending:['demo@add'],failAt});
  await runTask(app.root,plan,undefined,run);
  const result=await runTask(app.root,apply,undefined,run);
  assert.equal(calls.filter(c=>c.includes('development-backup.php')).length,1);
  if(failAt==='development-backup.php'){
    assert.equal(result.stage,6);assert.equal(calls.some(c=>c.includes('--confirm-development-plan')),false);
  }else{
    assert.equal(fs.readFileSync(result.sql,'utf8'),'sql');
    assert.ok(calls.at(-1).endsWith('--maintenance-backup '+result.sql));
    assert.equal(result.stage,failAt?7:8);
  }
});
