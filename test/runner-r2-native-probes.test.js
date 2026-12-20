import {chmodSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers/runner-app.js';
import {commitPush,gitStatus,upgradeFiles,restoreModuleChanges} from '../lib/runner/l0-git.js';

function record(app){
  const completed=upgradeFiles(app.root);
  app.write('.peanut/upgrades/runner-plan.json',{completed,actions:completed.files.map(([file])=>file)});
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

test('app scope isolates parent changes and refuses unrelated staged files',t=>{
  const parent=fixture(t),root=parent.root+'/app';
  parent.write('app/.gitignore','/.peanut/upgrades/\n');
  parent.write('app/file','old');
  parent.git('add','app');parent.git('commit','-qm','app');
  parent.write('outside','pending');
  parent.write('app/file','new');
  assert.deepEqual(gitStatus(root).dirty,['file']);
  const completed=upgradeFiles(root);
  parent.write('app/.peanut/upgrades/runner-plan.json',{completed});
  parent.git('add','outside');
  assert.throws(()=>commitPush(root,'commit_only'),/暂存/);
  parent.git('restore','--staged','outside');
  commitPush(root,'commit_only');
  assert.equal(parent.git('show','--pretty=','--name-only','HEAD').trim(),'app/file');
  assert.deepEqual(gitStatus(parent.root).dirty,['outside']);
  parent.write('app/server/app/modules/peanut/demo/new.php','new');
  restoreModuleChanges(root,[{key:'peanut.demo'}],false);
  assert.deepEqual(gitStatus(parent.root).dirty,['outside']);
  parent.write('app/notes.txt','parallel');
  parent.write('app/.peanut/upgrades/runner-plan.json',{id:'plan',completed:upgradeFiles(root)});
  assert.throws(()=>commitPush(root,'commit_only'),/人工核对.*notes.txt/);
  parent.write('app/.peanut/upgrades/runner-plan.json',{completed:{...upgradeFiles(root),files:[['../outside','deleted']]}});
  assert.throws(()=>commitPush(root,'commit_only'),/人工核对/);
});
test('only the generated manifest baseline for the selected release may be new',t=>{
  const app=fixture(t),baseline='.peanut/scaffold-baseline/1.1.0/files/.dockerignore';
  app.write('.gitignore','/.peanut/upgrades/\n/server/public/admin/\n');app.write('server/public/admin/index.html','ignored');
  app.write('.peanut/application-manifest.json',{template:{version:'1.1.0'},files:[{baseline_path:baseline}]});
  app.write(baseline,'generated');
  const recordPlan=()=>app.write('.peanut/upgrades/runner-plan.json',{plan:'plan.json',latest:'1.1.0',completed:upgradeFiles(app.root)});
  recordPlan();
  assert.deepEqual(commitPush(app.root,'commit_only').dirty,[]);
  app.write(baseline+'.notes','wip');
  recordPlan();
  assert.throws(()=>commitPush(app.root,'commit_only'),/人工核对/);
});
