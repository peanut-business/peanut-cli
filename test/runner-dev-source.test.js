import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,commands,plan,apply} from './helpers/runner-app.js';
import {runTask} from '../lib/runner/r4.js';

test('eight stages use native source adoption, API before migration review and only affected clients',async t=>{
  const app=fixture(t),stages=[];
  const {calls,run}=commands(app,{updates:[{key:'peanut.demo',available_version:'1.1.0',status:'update_available'}]});
  const preview=await runTask(app.root,plan,undefined,run);
  assert.deepEqual(preview.frontend,['pc']);
  const result=await runTask(app.root,apply,r=>stages.push(r.stage),run);
  assert.equal(result.error,undefined);
  assert.deepEqual(stages,[1,2,3,4,5,6,7,8]);
  assert.equal(result.modules[0].version,'1.1.0');
  assert.match(calls.join('\n'),/apply-plan.*\ncomposer update vendor\/core --with-dependencies\npnpm install.*\npeanut module adopt.*\nphp scripts\/generate-api-contracts.php\npeanut module reconcile.*plan-only/);
  assert.equal(calls.some(c=>c.includes('backup')),false);
});

test('dependency failure exposes native recovery and reinstall instructions',async t=>{
  const app=fixture(t),{run}=commands(app,{failAt:'pnpm'});
  await runTask(app.root,plan,undefined,run);
  assert.equal((await runTask(app.root,apply,undefined,run)).stage,2);
  const result=await runTask(app.root,{...apply,kind:'dev_recover'},undefined,run);
  assert.equal(result.version,'1.0.0');assert.match(result.note,/重新安装/);
});

test('module-only rollback restores tracked lock and removes new source from worktree',async t=>{
  const app=fixture(t),{run}=commands(app,{same:true,failAt:'generate-api',updates:[{key:'peanut.demo',available_version:'1.1.0',status:'update_available'}]});
  await runTask(app.root,plan,undefined,run);
  assert.equal((await runTask(app.root,apply,undefined,run)).stage,4);
  app.write('web/src/modules/business/generated/openapi.ts','generated');
  app.write('server/app/modules/peanut/other/local.php','unrelated');
  await runTask(app.root,{...apply,kind:'dev_recover'},undefined,run);
  assert.equal(app.git('status','--porcelain','--untracked-files=all').trim(),'?? server/app/modules/peanut/other/local.php');
});
