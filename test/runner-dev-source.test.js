import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,commands,plan,apply} from './helpers/runner-app.js';
import {runTask,upgradeFailure} from '../lib/runner/r4.js';

test('eight stages use native source adoption, API before migration review and only affected clients',async t=>{
  const app=fixture(t),stages=[];
  const {calls,run}=commands(app,{updates:[{key:'peanut.demo',available_version:'1.1.0',status:'update_available'}]});
  const preview=await runTask(app.root,plan,undefined,run);
  assert.deepEqual(preview.frontend,['pc']);
  const result=await runTask(app.root,apply,r=>stages.push(r.stage),run);
  assert.equal(result.error,undefined);
  assert.deepEqual(stages,[1,2,3,4,5,6,7,8]);
  assert.equal(result.modules[0].version,'1.1.0');
  assert.match(calls.join('\n'),/apply-plan.*\npeanut module adopt.*\nphp .*prepare-modules.php peanut.demo\npeanut module compile\npeanut module reconcile.*plan-only/);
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
  const app=fixture(t),{run}=commands(app,{same:true,failAt:'prepare-modules.php',updates:[{key:'peanut.demo',available_version:'1.1.0',status:'update_available'}]});
  await runTask(app.root,plan,undefined,run);
  assert.equal((await runTask(app.root,apply,undefined,run)).stage,4);
  app.write('web/src/modules/business/generated/openapi.ts','generated');
  app.write('server/app/modules/peanut/other/local.php','unrelated');
  await runTask(app.root,{...apply,kind:'dev_recover'},undefined,run);
  assert.equal(app.git('status','--porcelain','--untracked-files=all').trim(),'?? server/app/modules/peanut/other/local.php');
});

test('development configuration is checked before planning and again before any apply stage',async t=>{
  const app=fixture(t),{run}=commands(app);
  const blocked=(_root,program,args)=>{
    assert.equal(program,'php');
    assert.match(args[1],/isDebug/);
    throw new Error('APP_DEBUG=true');
  };
  assert.equal((await runTask(app.root,plan,undefined,blocked)).error,'APP_DEBUG=true');
  await runTask(app.root,plan,undefined,run);
  const stages=[];
  assert.equal((await runTask(app.root,apply,r=>stages.push(r.stage),blocked)).error,'APP_DEBUG=true');
  assert.deepEqual(stages,[]);
});

test('same content after recovery uses a new execution for apply and subsequent recovery',async t=>{
  const app=fixture(t),{run,calls}=commands(app);
  await runTask(app.root,plan,undefined,run);
  const identity={candidate:'scaffold-'+'a'.repeat(24),plan_sha256:'sha256:'+'a'.repeat(64)};
  const ids=new Set();
  for(const previous of [undefined,'exec_'+'b'.repeat(32)]){
    app.write('.peanut/upgrades/ledger.ndjson',[
      {...identity,execution_id:previous,operation:'recover',status:'recovered'},
      {...identity,operation:'preflight',status:'ready'},
    ].map(row=>JSON.stringify(row)).join('\n')+'\n');
    await runTask(app.root,plan,undefined,run);
    let authorized;
    const execute=(root,program,args)=>{
      if(args[1]!=='--authorize-plan')return run(root,program,args);
      const id=args[4];
      assert.match(id,/^exec_[a-f0-9]{32}$/);
      assert.equal(args[6],identity.plan_sha256);
      ids.add(id);
      authorized=args[2].replace('.json','-'+id+'.json');
      return {status:'authorized',execution_id:id,plan_sha256:args[6],plan_path:authorized};
    };
    const result=await runTask(app.root,apply,undefined,execute);
    assert.equal(result.error,undefined);
    assert.ok(calls.includes('peanut upgrade --apply-plan '+authorized));
    await runTask(app.root,{...apply,kind:'dev_recover'},undefined,execute);
    assert.ok(calls.includes('peanut upgrade --recover-plan '+authorized));
  }
  assert.equal(ids.size,2);
});

test('native failure details show a remedy without echoing diagnostic values',()=>{
  const message=upgradeFailure('peanut: PEANUT_UPGRADE_NATIVE_FAILED: apply: SCAFFOLD_EXECUTION_REPLAY: /private/example');
  assert.match(message,/SCAFFOLD_EXECUTION_REPLAY.*重新预演/);
  assert.doesNotMatch(message,/private/);
  assert.equal(upgradeFailure('unexpected error'),null);
});

test('resume repairs dependencies on the adopted tree without replaying source steps',async t=>{
  const app=fixture(t);
  const {run,calls}=commands(app,{updates:[{key:'peanut.demo',available_version:'1.1.0',status:'update_available'}]});
  await runTask(app.root,plan,undefined,run);
  const resume={...apply,resume:true};
  assert.match((await runTask(app.root,resume,undefined,run)).error,/不一致/);
  const failed=await runTask(app.root,apply,undefined,(root,program,args)=>{
    if(args.includes('--plan-only'))throw new Error('MODULE_RELEASE_PREPARATION_REQUIRED');
    return run(root,program,args);
  });
  assert.equal(failed.stage,5);
  calls.length=0;
  const stages=[];
  const result=await runTask(app.root,resume,r=>stages.push(r.stage),run);
  assert.equal(result.error,undefined);
  assert.deepEqual(stages,[4,5,6,7,8]);
  assert.equal(calls.some(c=>/apply-plan|module adopt|generate-api-contracts/.test(c)),false);
  assert.equal(calls.filter(c=>c.includes('prepare-modules.php')).length,1);
});
