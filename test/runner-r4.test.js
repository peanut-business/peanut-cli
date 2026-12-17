import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,sign} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {auditRoot,auditCore,assertUnchanged,checkIgnored,safeRelative,devSourceBlocker} from '../lib/runner/r4.js';
import {identity,canonical,verifySignature,valid,keyId} from '../lib/runner/wire.js';
import {validR4,r4Request,acceptR4} from '../lib/runner/r4-wire.js';
const sha=b=>createHash('sha256').update(b).digest('hex');
test('source preflight exposes only bounded recovery blocker codes without protected paths',()=>{
 const before={manifest:{files:[]}};
 assert.equal(devSourceBlocker({actions:[{path:'app/a.php'}]},before),null);
 assert.equal(devSourceBlocker({identity:{application_config:{'server/config/local/peanut.php':{present:true}}},actions:[]},before),'protected_recovery_required');
 assert.equal(devSourceBlocker({actions:[{path:'.env'}]},before),'recovery_path_denied');
 assert.equal(devSourceBlocker({actions:[{path:'app/a.php',conflict:true}]},before),'plan_mismatch');
});
function fixture(f){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(),'.local/tmp/r4-test-')));
 try {return f(root);}finally{fs.rmSync(root,{recursive:true,force:true});}
}
function put(root,rel,data){const p=path.join(root,rel);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,data,{mode:0o644});}
function setup(root){
 const files=['app/a.txt','app/b.txt','app/c.txt','.env','app/linked.txt'].map(rel=>({path:rel,classification:'managed',baseline_sha256:sha('original'),baseline_mode:0o644,baseline_path:'.peanut/scaffold-baseline/5.1.28/files/'+rel}));
 files.push({path:'app/own.txt',classification:'app-owned'});
 for(const f of files){if(f.baseline_path)put(root,f.baseline_path,'original');}
 put(root,'app/a.txt','original');put(root,'app/b.txt','changed');put(root,'.env','fixture-private');put(root,'app/own.txt','own');fs.symlinkSync('a.txt',path.join(root,'app/linked.txt'));
 put(root,'.peanut/application-manifest.json',JSON.stringify({template:{version:'5.1.28'},files}));
 put(root,'modules.lock',JSON.stringify({modules:[{key:'peanut.identity',version:'1.0.0',trust:{compatibility:{modules:[{key:'peanut.identity',version:'1.0.0',dependencies:[]}]}}}]}));
 return auditRoot(root);
}
test('bounded drift separates app-owned, changed, missing and forbidden inputs; same manifest and lock do not prove unchanged contents',()=>fixture(root=>{
 const a=setup(root);assert.equal(a.host.inventory_total,6);assert.equal(a.host.app_owned,1);assert.equal(a.host.matched,1);assert.equal(a.host.modified,1);assert.equal(a.host.missing,1);assert.equal(a.host.unknown,2);
 assert.ok(!a.host.rows.some(x=>x.path==='.env'));assert.equal(a.host.truncated,true);
 assert.equal(a.modules[0].dependency_state,'observed');
 put(root,'app/a.txt','changed later');const b=auditRoot(root);assert.equal(a.manifest_sha256,b.manifest_sha256);assert.equal(a.module_lock_sha256,b.module_lock_sha256);
 assert.throws(()=>assertUnchanged(a,b),/R4_INPUT_CHANGED/);
 for(const p of ['../escape','/absolute','.env','server/config/local/database.php','keys/a.pem','.ssh/config','a/credentials.json'])assert.equal(safeRelative(p),false,p);
 assert.equal(safeRelative('app/.env.example'),true);
}));
test('ignored plan directory required, tracked paths rejected',()=>fixture(root=>{
 const git=(...args)=>{const r=spawnSync('/usr/bin/git',['-C',root,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);};
 git('init','-q');put(root,'.gitignore','/.peanut/upgrades/\n');put(root,'.peanut/upgrades/plan.json','{}');
 assert.doesNotThrow(()=>checkIgnored(root));git('add','-f','.peanut/upgrades/plan.json');assert.throws(()=>checkIgnored(root),/R4_PLAN_DIR_NOT_IGNORED/);
 git('rm','--cached','-f','.peanut/upgrades/plan.json');put(root,'.gitignore','');assert.throws(()=>checkIgnored(root),/R4_PLAN_DIR_NOT_IGNORED/);
}));
test('separate signed report cannot be an R0 request or carry remote commands',()=>fixture(root=>{
 const a=setup(root),keys=identity(),center=identity(),st={...keys,state:'active',origin:'https://fixture.example.test',tenant_id:'1',runner_id:'fixture',installation_epoch:1},now=1700000000;
 const payload={schema:'dev.preflight.r4',report_id:'r4_fixture',binding_id:'binding_'+ 'a'.repeat(32),binding_revision:1,observed_at:now,manifest_sha256:a.manifest_sha256,module_lock_sha256:a.module_lock_sha256,host:a.host,modules:a.modules,native:{status:'not_run',reason:'none',target:null,plan_sha256:null,plan_file_sha256:null,automatic:0,preserved:0,conflicts:0,actions:[],actions_truncated:false}};
 assert.ok(validR4('r4_evidence',payload));const w=r4Request(st,payload,payload.report_id,now);
 assert.ok(verifySignature(w,keys.public_key));assert.equal(valid('request',w),false);
 assert.throws(()=>r4Request(st,{...payload,command:'apply'}));
 const q=w.message,m={protocol:q.protocol,direction:'response',audience:q.audience,method:q.method,path:q.path,tenant_id:q.tenant_id,runner_id:q.runner_id,installation_epoch:q.installation_epoch,request_id:q.request_id,key_id:keyId(center.public_key),issued_at:now,request_nonce:q.nonce,request_sha256:sha(canonical(q)),http_status:200,payload:{report_id:payload.report_id,stored:true}};
 const response={message:m,signature:sign(null,Buffer.from(canonical(m)),center.private_key).toString('base64url')};
 assert.equal(acceptR4(w,response,200,center.public_key,now).stored,true);
 assert.throws(()=>acceptR4(w,response,200,keys.public_key,now));
 assert.throws(()=>acceptR4(w,{...response,message:{...m,payload:{report_id:'r4_other',stored:true}}},200,center.public_key,now));
}));

test('ambiguous owner is explicit blocked evidence; remaining rows stay valid',()=>fixture(root=>{
 const a=setup(root),m=JSON.parse(fs.readFileSync(path.join(root,'.peanut/application-manifest.json'),'utf8'));
 m.files.push({path:'app/a.txt',classification:'app-owned'});
 put(root,'.peanut/application-manifest.json',JSON.stringify(m));
 const b=auditRoot(root);assert.equal(b.host.inventory_total,7);assert.equal(b.host.inventory_conflict_count,1);
 assert.deepEqual(b.host.inventory_conflicts,[{path:'app/a.txt',record_count:2,classifications:['app-owned','managed']}]);
 assert.equal(b.host.unknown,4);assert.equal(b.host.matched,0);assert.equal(b.host.app_owned,1);
 assert.ok(!b.host.rows.some(x=>x.path==='app/a.txt'));assert.equal(validR4('r4_host',b.host),true);
 assert.throws(()=>assertUnchanged(a,b),/R4_INPUT_CHANGED/);
}));
test('Core package metadata stays within admitted paths, does not expose local path specifications',()=>fixture(root=>{
 const app=path.join(root,'app'),core=path.join(root,'web-core'),external=path.join(root,'unadmitted');
 put(app,'release-versions.json',JSON.stringify({core_php:{resolved_version:'v5.1.4'},core_web:{packages:{'@peanut-admin/client':{version:'5.1.3'},'@peanut-admin/vue':{version:'5.1.3'}}}}));
 put(app,'server/composer.json',JSON.stringify({require:{'peanut-admin/core':'^5.1'}}));
 const locked={name:'peanut-admin/core',version:'v5.1.4',source:{reference:'abc'}};
 put(app,'server/composer.lock',JSON.stringify({packages:[locked]}));put(app,'server/vendor/composer/installed.json',JSON.stringify({packages:[locked]}));
 put(app,'server/vendor/peanut-admin/core/composer.json',JSON.stringify({name:'peanut-admin/core'}));
 put(app,'web/package.json',JSON.stringify({dependencies:{'@peanut-admin/client':'file:../../web-core/packages/client','@peanut-admin/vue':'5.1.3'}}));
 put(core,'packages/client/package.json',JSON.stringify({name:'@peanut-admin/client',version:'5.1.3'}));
 put(external,'package.json',JSON.stringify({name:'@peanut-admin/vue',version:'99.0.0'}));
 fs.mkdirSync(path.join(app,'web/node_modules/@peanut-admin'),{recursive:true});
 fs.symlinkSync(path.join(core,'packages/client'),path.join(app,'web/node_modules/@peanut-admin/client'));
 fs.symlinkSync(external,path.join(app,'web/node_modules/@peanut-admin/vue'));
 const rows=auditCore(app,{'peanut-core-web':[core]});
 assert.equal(rows.length,3);assert.ok(rows.every(x=>validR4('r4_core_fact',x)));
 assert.equal(rows[0].origin,'installed_package');assert.equal(rows[0].reference_match,true);
 assert.equal(rows[1].origin,'authorized_local_path');assert.equal(rows[1].declared_kind,'local_reference');assert.equal(rows[1].declared_constraint,null);
 assert.equal(rows[2].origin,'unknown');assert.equal(rows[2].observed_version,null);
 assert.ok(!JSON.stringify(rows).includes(root));assert.ok(!JSON.stringify(rows).includes('99.0.0'));
}));

test('instance summaries are limited to current binding, revision bytes and safe counters',async()=>{
 const {readInstanceEvidence}=await import('../lib/runner/r4.js');
 const {Readable}=await import('node:stream');
 const delta={matched:1,override:0,modified:0,missing:0,obsolete:0,unknown:0};
 const item={instance_id:'inst_'+'1'.repeat(32),edition:'multi-tenant',observed_at:99,components:[],files:delta,tables:delta,seeds:delta,preflight:'not_run',plan_sha256:null,receipt:null};
 const header={binding_id:'binding',manifest_sha256:sha('template'),module_lock_sha256:sha('lock')};
 const read=(data)=>readInstanceEvidence(Readable.from([Buffer.from(JSON.stringify(data))]),{...header,observed_at:100});
 const input={...header,instances:[item]};
 assert.deepEqual(await read(input),[item]);
 const adoption={status:'unchanged',change_count:0,plan_sha256:sha('adoption'),reason:'none'};
 const prepared={...item,development_adoption:adoption};
 assert.deepEqual(await read({...input,instances:[prepared]}),[prepared]);
 for(const patch of [{status:'review_required'},{plan_sha256:null},{path:'private'},{status:'blocked',reason:'local_maintenance_required'}])
   await assert.rejects(read({...input,instances:[{...item,development_adoption:{...adoption,...patch}}]}),/R4_INSTANCE_INPUT_INVALID/);
 for(const patch of [{binding_id:'other'},{manifest_sha256:sha('old')},{module_lock_sha256:null},{instances:[]},{instances:[item,item]},{instances:[{...item,observed_at:101}]},{instances:[{...item,secret:'forbidden'}]},{instances:[{...item,tables:{...delta,matched:-1}}]}])
  await assert.rejects(read({...input,...patch}),/R4_INSTANCE_INPUT_INVALID/);
 await assert.rejects(read('x'.repeat(524289)),/R4_INSTANCE_INPUT_TOO_LARGE/);
});

test('a workspace observation only reuses a fresh rechecked plan for the same archive',async()=>{
 const {instancePlan}=await import('../lib/runner/r4.js');
 const item=()=>({observed_at:110,edition:'multi-tenant',components:[{key:'scaffold',target:'5.2.0',artifact_sha256:sha('new')}],preflight:'not_run',plan_sha256:null});
 const native={status:'ready',plan_sha256:sha('plan'),target:{edition:'multi-tenant',version:'5.2.0',archive_sha256:sha('new')}};
 const saved={report:{report_id:'original',observed_at:100,native}};
 const check=async()=>({report_id:'original',native_status:'ready',fresh_local_inputs:true});
 const fresh=item();await instancePlan(fresh,saved,check,110);
 assert.equal(fresh.observed_at,100);assert.equal(fresh.plan_sha256,native.plan_sha256);assert.equal(fresh.preflight,'ready');
 const stale=item();await instancePlan(stale,saved,assert.fail,701);
 assert.equal(stale.preflight,'unknown');assert.equal(stale.plan_sha256,null);
 const changed=item();changed.components[0].artifact_sha256=sha('other');
 await instancePlan(changed,saved,assert.fail,110);assert.equal(changed.preflight,'unknown');
 const absent=item();await instancePlan(absent,null,assert.fail,110);assert.equal(absent.preflight,'not_run');
 await assert.rejects(instancePlan(item(),saved,async()=>({...await check(),report_id:'changed'}),110),/R4_INPUT_CHANGED/);
});
