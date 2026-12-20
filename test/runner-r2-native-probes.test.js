import {chmodSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers/runner-app.js';
import {commitPush,gitStatus,upgradeFiles} from '../lib/runner/l0-git.js';

function record(app){
  app.write('.peanut/upgrades/runner-plan.json',{completed:upgradeFiles(app.root)});
}
test('no origin keeps local commit',t=>{
  const app=fixture(t);
  app.write('update','change');record(app);
  assert.match(commitPush(app.root,'commit_and_push').note,/origin/);
  assert.deepEqual(gitStatus(app.root).dirty,[]);
});
test('failed push can be retried without a second commit',t=>{
  const app=fixture(t),remote=fixture(t);
  app.git('remote','add','origin',remote.root+'/missing');
  app.write('update','change');record(app);
  const failed=commitPush(app.root,'commit_and_push');
  assert.ok(failed.error);
  remote.git('init','-q','--bare','remote.git');
  app.git('remote','set-url','origin',remote.root+'/remote.git');
  assert.deepEqual(commitPush(app.root,'push_only'),{commit:failed.commit,pushed:true,origin:true,dirty:[]});
});
test('development commit keeps generated client outputs out of source history',t=>{
  const app=fixture(t);
  app.write('server/public/admin/index.html','generated');
  app.write('server/public/index.php','source');record(app);
  assert.match(commitPush(app.root,'commit_only').note,/已排除 1 个前端构建产物/);
  assert.deepEqual(gitStatus(app.root).dirty,['server/public/admin/index.html']);
  assert.equal(app.git('show','HEAD:server/public/index.php'),'source');
});

test('commit reports remaining source files separately from excluded outputs and missing origin',t=>{
  const app=fixture(t);
  app.write('server/public/admin/index.html','generated');
  app.write('update','change');record(app);
  app.write('.git/hooks/post-commit','#!/bin/sh\necho pending > pending.txt\n');
  chmodSync(app.root+'/.git/hooks/post-commit',0o755);
  const result=commitPush(app.root,'commit_and_push');
  assert.match(result.note,/已排除 1 个前端构建产物/);
  assert.match(result.note,/仍有 1 个非构建文件未提交/);
  assert.match(result.note,/origin/);
});

test('commit excludes later edits and blocks overlapping changes or unrelated staged files',t=>{
  const app=fixture(t);
  app.write('upgrade','one');record(app);
  app.write('other','later');
  app.git('add','other');
  assert.throws(()=>commitPush(app.root,'commit_only'),/暂存/);
  app.git('restore','--staged','other');
  assert.deepEqual(commitPush(app.root,'commit_only').dirty,['other']);
  record(app);app.write('other','new');
  assert.throws(()=>commitPush(app.root,'commit_only'),/后续修改/);
});
