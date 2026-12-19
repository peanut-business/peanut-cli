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
