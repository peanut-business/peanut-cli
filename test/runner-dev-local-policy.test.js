import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fixture,apply} from './helpers/runner-app.js';
import {runTask} from '../lib/runner/r4.js';
import {register,remove,application} from '../lib/runner/l0.js';

test('registration reads manifest, rejects path escape and permits removal',t=>{
  const app=fixture(t),scopes=[];
  register(scopes,app.root);assert.equal(scopes[0].label,'sample');
  register(scopes,app.root,'renamed');assert.equal(scopes.length,1);
  remove(scopes,'renamed');assert.equal(scopes.length,0);
  fs.renameSync(app.root+'/.peanut',app.root+'/moved');
  fs.symlinkSync('moved',app.root+'/.peanut');
  assert.throws(()=>application(app.root),/SYMLINK/);
});

test('dirty worktree blocks write with list',async t=>{
  const app=fixture(t);
  app.write('.peanut/upgrades/runner-plan.json',{id:apply.plan_id});
  app.write('中文.txt','uncommitted');
  assert.deepEqual((await runTask(app.root,apply)).dirty,['中文.txt']);
});
