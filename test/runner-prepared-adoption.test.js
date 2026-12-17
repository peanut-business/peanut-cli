import test from 'node:test';
import assert from 'node:assert/strict';
import {valid} from '../lib/runner/wire.js';
import {heartbeatPayload} from '../lib/runner/l0-loop.js';
const task={task_id:'task_fixture',binding_id:'binding_fixture',binding_revision:1,root_id:'root_fixture',expires_at:123456,observe_only:false,environment:'development',kind:'dev_adopt_prepared',report_id:'r4_'+'a'.repeat(32),plan_sha256:'b'.repeat(64),source_head:'c'.repeat(40),change_count:1};
test('prepared adoption wire permits only fixed plan and identity',()=>{
 assert.equal(valid('prepared_adoption_task',task),true);
 for(const extra of [{backup_dir:'/private'},{database_resource:'other'},{command:'shell'},{change_count:0},{observe_only:true},{environment:'production'}])assert.equal(valid('prepared_adoption_task',{...task,...extra}),false);
});
test('prepared adoption local configuration is never sent to center',()=>{
 const v={scopes:[{scope_id:'scope_fixture',label:'fixture',dev_local:true,prepared_adoption:{backup_dir:'/secret/local',database_resource:'private'}}]};
 const a=heartbeatPayload(v,'0.3.17',[],true,false),b=heartbeatPayload(v,'0.3.17',[],true,true);
 assert.equal(a.capabilities.includes('dev_adopt_prepared'),false);
 assert.equal(b.capabilities.includes('dev_adopt_prepared'),true);
 assert.equal(b.scopes[0].prepared_adoption,true);
 assert.equal(JSON.stringify(b).includes('/secret/local'),false);
 assert.equal(JSON.stringify(b).includes('database_resource'),false);
});
