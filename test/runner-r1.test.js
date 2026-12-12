import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {canonical,parseWire,verifySignature,acceptResponse,makeRequest,identity,valid,origin} from '../lib/runner/wire.js';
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
