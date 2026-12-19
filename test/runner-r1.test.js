import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sign, X509Certificate} from 'node:crypto';
import {rootCertificates} from 'node:tls';
import {centerTransport} from '../lib/runner/wire.js';

test('custom trust is limited to the paired HTTPS test origin', async () => {
  const origin = 'https://center.test';
  const pem = new X509Certificate(rootCertificates[0]).toString();
  const state = {origin, center_ca: {origin, pem}};
  assert.equal(centerTransport({origin}), fetch);
  for (const value of ['http://center.test', 'https://center.test.example.org']) {
    assert.throws(() => centerTransport({origin:value, center_ca:{origin:value,pem}}), /CENTER_/);
  }
  assert.throws(() => centerTransport({...state, origin:'https://other.test'}), /CENTER_CA_INVALID/);
  for (const invalid of ['invalid', pem + '\n' + pem]) {
    assert.throws(() => centerTransport({origin, center_ca:{origin,pem:invalid}}), /CENTER_CA_INVALID/);
  }
  const send = centerTransport(state);
  for (const url of ['https://other.test', 'https://center.test:8443', 'https://user@center.test']) {
    await assert.rejects(send(url, {}), /CENTER_CA_INVALID/);
  }
});
import {sha256} from '../lib/protocol.js';
import {canonical,parseWire,verifySignature,acceptResponse,makeRequest,identity,valid,origin,keyId} from '../lib/runner/wire.js';
import {ensureDir,save,load,pending,publicState} from '../lib/runner/state.js';
const v=JSON.parse(fs.readFileSync(new URL('../lib/runner/contracts/v1/vectors.json',import.meta.url)));
test('actual wire uses frozen cross-language fixtures',()=>{
  for(const x of v.raw_cases){if(x.expected)assert.doesNotThrow(()=>parseWire(Buffer.from(x.raw)));else assert.throws(()=>parseWire(Buffer.from(x.raw)));}
  for(const x of v.schema_cases)assert.equal(valid(x.definition,x.value),x.expected,x.name);
  for(const x of v.response_cases){if(x.expected)assert.doesNotThrow(()=>acceptResponse(x.request,x.response,x.actual_status??(x.request.message.path.endsWith('/enroll')?201:200),v.public_keys.center,v.now),x.name);else assert.throws(()=>acceptResponse(x.request,x.response,x.actual_status??200,v.public_keys.center,v.now),x.name);}
});
test('native generated request signed, fixed route, no remote task capabilities',()=>{
  const keys=identity(),st={...keys,origin:'https://fixture.example.test',tenant_id:'1',runner_id:'fixture',installation_epoch:1};
  const w=makeRequest(st,'heartbeat',{runner_version:'0.3.9',cli_version:'0.3.9',capabilities:[],counter_proofs:[],scopes:[]});
  assert.ok(verifySignature(w,keys.public_key));assert.equal(w.message.path,'/runner-api/v1/heartbeat');
  assert.ok(verifySignature(makeRequest(st,'poll',{limit:1}),keys.public_key));assert.throws(()=>makeRequest(st,'shell',{command:'not permitted'}));assert.throws(()=>origin('http://fixture.example.test'));
  assert.throws(()=>origin('https://fixture.example.test/elsewhere'));
  assert.equal(canonical(parseWire(Buffer.from(canonical(w)))),canonical(w));
});
test('protected local pending state preserves retry identity, no secret in projection',()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'peanut-runner-r1-fixture-'))),dir=path.join(root,'runner','synthetic');
  try{ensureDir(dir);const st=pending(null,'https://fixture.example.test','1','fixture-grant','fixture');
    save(dir,st);const again=pending(load(dir),st.origin,'1','fixture-grant','fixture');
    assert.equal(again.request_id,st.request_id);assert.equal(again.public_key,st.public_key);
    assert.equal(fs.statSync(path.join(dir,'identity.json')).mode&0o777,0o600);
    assert.ok(!Object.hasOwn(publicState(again),'private_key'));assert.throws(()=>pending(again,st.origin,'1','another-grant','fixture'));
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('signed poll and terminal receipt bind the independent execution id',()=>{
  const device=identity(),center=identity(),st={...device,origin:'https://fixture.example.test',tenant_id:'1',runner_id:'fixture',installation_epoch:1};
  const now=v.now,q=makeRequest(st,'poll',{limit:1},'a'.repeat(32),now),m=q.message;
  const task={task_id:'task_'+'1'.repeat(32),kind:'dev_apply_upgrade',binding_id:'binding_fixture',binding_revision:1,root_id:'root_fixture',expires_at:now+420,observe_only:false,environment:'development',channel:'stable',source_head:'b'.repeat(40),ref:'v5.1.43',original_task_id:'task_preflight',report_id:'r4_fixture',plan_sha256:'c'.repeat(64),execution_id:'exec_'+'d'.repeat(32)};
  const response={message:{protocol:m.protocol,direction:'response',audience:m.audience,method:m.method,path:m.path,tenant_id:m.tenant_id,runner_id:m.runner_id,installation_epoch:m.installation_epoch,key_id:keyId(center.public_key),issued_at:now,request_id:m.request_id,request_nonce:m.nonce,request_sha256:sha256(canonical(m)),http_status:200,payload:{tasks:[task],counter_challenges:[]}}};
  response.signature=sign(null,Buffer.from(canonical(response.message)),center.private_key).toString('base64url');
  assert.equal(acceptResponse(q,response,200,center.public_key,now).tasks[0].execution_id,task.execution_id);
  const ack=makeRequest(st,'task-ack',{task_id:task.task_id,outcome:'dev_source_complete',phase:'source_verified',plan_sha256:task.plan_sha256,execution_id:task.execution_id,recovery_available:true,runtime_verified:false},'e'.repeat(32),now);
  assert.equal(verifySignature(ack,device.public_key),true);
  const tampered=structuredClone(response);tampered.message.payload.tasks[0].execution_id='exec_'+'f'.repeat(32);
  assert.throws(()=>acceptResponse(q,tampered,200,center.public_key,now),/RESPONSE_SIGNATURE_INVALID/);
  const changed=structuredClone(ack);changed.message.payload.execution_id='exec_'+'f'.repeat(32);
  assert.equal(verifySignature(changed,device.public_key),false);
});
