import {chmodSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers/runner-app.js';
import {commitPush,gitStatus} from '../lib/runner/l0-git.js';

test('no origin keeps local commit',t=>{
  const app=fixture(t);
  app.write('update','change');
  assert.match(commitPush(app.root,'commit_and_push').note,/origin/);
  assert.deepEqual(gitStatus(app.root).dirty,[]);
});
test('failed push can be retried without a second commit',t=>{
  const app=fixture(t),remote=fixture(t);
  app.git('remote','add','origin',remote.root+'/missing');
  app.write('update','change');
  const failed=commitPush(app.root,'commit_and_push');
  assert.ok(failed.error);
  remote.git('init','-q','--bare','remote.git');
  app.git('remote','set-url','origin',remote.root+'/remote.git');
  assert.deepEqual(commitPush(app.root,'push_only'),{commit:failed.commit,pushed:true});
});
test('development commit keeps generated client outputs out of source history',t=>{
  const app=fixture(t);
  app.write('server/public/admin/index.html','generated');
  app.write('server/public/index.php','source');
  assert.match(commitPush(app.root,'commit_only').note,/已排除 1 个前端构建产物/);
  assert.deepEqual(gitStatus(app.root).dirty,['server/public/admin/index.html']);
  assert.equal(app.git('show','HEAD:server/public/index.php'),'source');
});

test('commit reports remaining source files separately from excluded outputs and missing origin',t=>{
  const app=fixture(t);
  app.write('server/public/admin/index.html','generated');
  app.write('update','change');
  app.write('.git/hooks/post-commit','#!/bin/sh\necho pending > pending.txt\n');
  chmodSync(app.root+'/.git/hooks/post-commit',0o755);
  const result=commitPush(app.root,'commit_and_push');
  assert.match(result.note,/已排除 1 个前端构建产物/);
  assert.match(result.note,/仍有 1 个非构建文件未提交/);
  assert.match(result.note,/origin/);
});
