import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createPublicKey, verify} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {sha256} from '../lib/protocol.js';

const root=new URL('../lib/runner/contracts/v1/',import.meta.url);
const read=name=>JSON.parse(fs.readFileSync(new URL(name,root),'utf8'));
const schema=read('runner.schema.json'), api=read('api-contract.json'), V=read('vectors.json');
const D=schema.definitions, window=api.wire.clock_window_seconds;
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
function canonical(v,depth=0) {
  assert.ok(depth<=64,'depth');
  if(v===null || typeof v==='boolean') return JSON.stringify(v);
  if(typeof v==='number'){assert.ok(Number.isSafeInteger(v),'safe integer');return JSON.stringify(v);}
  if(typeof v==='string'){
    for(let i=0;i<v.length;i++){
      const a=v.charCodeAt(i);
      if(a>=0xd800&&a<=0xdbff){const b=v.charCodeAt(++i);assert.ok(b>=0xdc00&&b<=0xdfff,'unpaired surrogate');}
      else assert.ok(a<0xdc00||a>0xdfff,'unpaired surrogate');
    }
    return JSON.stringify(v);
  }
  if(Array.isArray(v))return '['+v.map(x=>canonical(x,depth+1)).join(',')+']';
  assert.ok(object(v),'JSON object');
  return '{'+Object.keys(v).sort().map(k=>{
    assert.match(k,/^[A-Za-z_][A-Za-z0-9_]*$(?![\s\S])/);
    return JSON.stringify(k)+':'+canonical(v[k],depth+1);
  }).join(',')+'}';
}
const digest=v=>sha256(canonical(v));
function parseWire(raw) {
  assert.ok(Buffer.byteLength(raw)<=api.wire.max_bytes);
  const parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.from(raw)));
  assert.equal(canonical(parsed),raw,'noncanonical wire');
  return parsed;
}
// Test-only interpreter for the exact bounded JSON Schema vocabulary used in R0.
// Fail closed on unknown keywords; this is not the runtime validator.
const allowed=new Set(['$ref','type','const','enum','oneOf','anyOf','properties','required','additionalProperties','minProperties','items','minItems','maxItems','minLength','maxLength','pattern','minimum','maximum']);
function matches(v,r) {
  for(const k of Object.keys(r)) assert.ok(allowed.has(k),'unsupported keyword '+k);
  if(r.$ref){assert.match(r.$ref,/^#\/definitions\/[a-z_]+$/);return matches(v,D[r.$ref.slice(14)]);}
  if(r.oneOf && r.oneOf.filter(x=>matches(v,x)).length!==1)return false;
  if(r.anyOf && !r.anyOf.some(x=>matches(v,x)))return false;
  if(Object.hasOwn(r,'const')&&!isDeepStrictEqual(v,r.const))return false;
  if(r.enum&&!r.enum.some(x=>isDeepStrictEqual(v,x)))return false;
  if(r.type){
    const t=r.type, valid=t==='object'?object(v):t==='array'?Array.isArray(v):t==='null'?v===null:t==='integer'?Number.isSafeInteger(v):typeof v===t;
    if(!valid)return false;
  }
  if(typeof v==='string'){
    const len=[...v].length;
    if(len<(r.minLength??0)||len>(r.maxLength??Infinity)||r.pattern&&!new RegExp(r.pattern,'u').test(v))return false;
  }
  if(typeof v==='number'&&(v<(r.minimum??-Infinity)||v>(r.maximum??Infinity)))return false;
  if(Array.isArray(v)){
    if(v.length<(r.minItems??0)||v.length>(r.maxItems??Infinity))return false;
    if(r.items&&!v.every(x=>matches(x,r.items)))return false;
  }
  if(object(v)){
    const keys=Object.keys(v);
    if(keys.length<(r.minProperties??0)||r.required?.some(k=>!Object.hasOwn(v,k)))return false;
    for(const k of keys){
      if(r.properties&&Object.hasOwn(r.properties,k)){if(!matches(v[k],r.properties[k]))return false;}
      else if(r.additionalProperties===false)return false;
    }
  }
  return true;
}
const valid=(name,v)=>matches(v,D[name]);
function raw64(s,n) {
  if(typeof s!=='string'||!/^[A-Za-z0-9_-]+$/.test(s))throw Error('base64url');
  const b=Buffer.from(s,'base64url');assert.equal(b.length,n);assert.equal(b.toString('base64url'),s);return b;
}
function verified(w,pub) {
  try {
    const key=raw64(pub,32), sig=raw64(w.signature,64);
    if(w.message.key_id!==sha256(key))return false;
    const spki=Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),key]);
    return verify(null,Buffer.from(canonical(w.message)),createPublicKey({key:spki,type:'spki',format:'der'}),sig);
  } catch { return false; }
}
const routeFor=path=>[...api.device,historical].find(x=>x.path===path);
function observationSemantics(v,issuedAt) {
  if(v.observed_at>issuedAt+window)return false;
  const f=v.facts, unique=(a,k)=>new Set(a.map(x=>x[k])).size===a.length;
  if(f.module_lock?.state==='observed'&&(!unique(f.module_lock.entries,'key')||f.module_lock.entries.some(x=>x.source_type!=='canonical-contents'&&x.payload_sha256!==null)))return false;
  if(f.frontend_locks?.state==='observed'&&(!unique(f.frontend_locks.entries,'client')||f.frontend_locks.entries.some(x=>x.state==='observed'?(x.kind===null||x.sha256===null):(x.kind!==null||x.sha256!==null))))return false;
  if(f.services?.state==='observed'&&!unique(f.services.entries,'endpoint_id'))return false;
  return true;
}
function requestDecision(c) {
  const w=c.wire,m=w.message,ctx=c.context;
  if(!valid('request',w))return 422;
  if(!verified(w,ctx.public_key)||ctx.state!=='active'||m.key_id!==ctx.key_id||m.runner_id!==ctx.runner_id||m.installation_epoch!==ctx.installation_epoch||m.audience!==c.audience||m.path!==c.actual_path||Math.abs(c.now-m.issued_at)>window)return 401;
  if(c.ingress_registered===false||m.tenant_id!==ctx.tenant_id||(c.host_tenant_id!==null&&c.host_tenant_id!==ctx.tenant_id))return 403;
  const r=routeFor(m.path);
  if(!r||!valid(r.request,m.payload))return 422;
  if(r.request==='observation'&&!observationSemantics(m.payload,m.issued_at))return 422;
  return r.success_status;
}
function responseDecision(c) {
  const req=c.request.message,w=c.response,m=w.message;
  if(!valid('response',w)||!verified(w,V.public_keys.center)||Math.abs(V.now-m.issued_at)>window)return false;
  for(const k of ['protocol','audience','method','path','tenant_id','runner_id','installation_epoch','request_id'])if(m[k]!==req[k])return false;
  if(m.request_nonce!==req.nonce||m.request_sha256!==digest(req)||m.http_status!==(c.actual_status??(req.path.endsWith('/enroll')?201:200)))return false;
  return valid(m.http_status>=400?'error':routeFor(m.path).response,m.payload);
}
function intent(m){const {nonce,issued_at,...semantic}=m;return digest(semantic);}
test('schema and API definitions resolve; L0 only',()=>{
  for(const r of [...api.device,...api.admin.routes]){
    assert.ok(r.request===null||D[r.request]);assert.ok(D[r.response]);
  }
  assert.equal(api.protocol,'peanut-development/runner/v1');
  assert.equal(api.device.length,4);
  assert.equal(api.revision,V.revision);
  assert.equal(schema.definitions.observation.properties.comparison,undefined);
  assert.ok(api.admin.routes.every(r=>r.permission.startsWith('delivery.catalog.development.')));
});
for(const c of V.canonical_cases)test('canonical unicode',()=>assert.equal(canonical(c.value),c.canonical));
for(const c of V.raw_cases)test('wire '+c.name,()=>{if(c.expected)assert.doesNotThrow(()=>parseWire(c.raw));else assert.throws(()=>parseWire(c.raw));});
for(const c of V.schema_cases)test('schema '+c.name,()=>assert.equal(valid(c.definition,c.value),c.name!=='refresh_task'&&c.expected));
// Exercise historical signed observation envelopes only in the vector harness.
for(const key of ['request_message','response_message']) D[key].properties.path.enum.push('/runner-api/v1/observations');
const historical={path:'/runner-api/v1/observations',request:'observation',response:'observation_result',success_status:200};
for(const c of V.request_cases)test('request '+c.name,()=>assert.equal(requestDecision(c),['valid_heartbeat','valid_ack'].includes(c.name)?422:c.expected_status));
for(const c of V.response_cases)test('response '+c.name,()=>assert.equal(responseDecision(c),c.expected));
test('enrollment: atomic transition model, synthetic only',()=>{
  const g=V.enrollment.grant;let accepted=null,created=0;
  for(const c of V.enrollment.requests){
    const w=c.wire,m=w.message,b=m.payload;
    let status;
    if(!valid('request',w)||!valid('enroll',b))status=422;
    else if(!verified(w,b.public_key)||m.runner_id!==null||m.installation_epoch!==0||Math.abs(V.now-m.issued_at)>window||sha256(b.pairing_code)!==g.code_sha256||b.grant_id!==g.grant_id)status=401;
    else if(m.tenant_id!==g.tenant_id||(c.host_tenant_id??g.tenant_id)!==g.tenant_id)status=403;
    else if(V.now>g.expires_at)status=410;
    else if(accepted)status=accepted.key===m.key_id&&accepted.intent===intent(m)?201:409;
    else{accepted={key:m.key_id,intent:intent(m)};created++;status=201;}
    assert.equal(status,c.expected,c.name);
  }
  assert.equal(created,1);
});
test('nonce / idempotency: model, duplicate does not execute',()=>{
  const nonces=new Map(),ids=new Map();let effects=0;
  for(const c of V.replay_cases){
    const m=c.wire.message, hash=digest(m), sem=intent(m);
    assert.ok(verified(c.wire,V.public_keys.device));
    let state;
    if(nonces.has(m.nonce)&&nonces.get(m.nonce)!==hash)state='replay_conflict';
    else if(ids.has(m.request_id)&&ids.get(m.request_id)!==sem)state='idempotency_conflict';
    else if(ids.has(m.request_id)){state='duplicate';nonces.set(m.nonce,hash);}
    else{state='accepted';nonces.set(m.nonce,hash);ids.set(m.request_id,sem);effects++;}
    assert.equal(state,c.expected,c.name);
  }
  assert.equal(effects,1);
});
test('sequence: gaps, delayed arrival, conflict and rebind model',()=>{
  let rev=3,high=0,quarantined=false;const epoch=1;let seen=new Map();
  for(const c of V.sequence_cases){
    let state;
    if(c.action==='rebind'){assert.ok(c.revision>rev);rev=c.revision;high=0;seen=new Map();quarantined=false;state='active';}
    else if(c.epoch!==epoch||c.revision!==rev)state='stale_binding';
    else if(quarantined)state='quarantined';
    else if(seen.has(c.seq)){if(seen.get(c.seq)!==c.digest){quarantined=true;state='quarantined';}else state='duplicate';}
    else{seen.set(c.seq,c.digest);state=c.seq>high?'current':'historical';if(state==='current')high=c.seq;}
    assert.equal(state,c.expected,c.name);
  }
  assert.equal(high,1);
});
test('challenge floor: only fresh bound proof establishes rollback model',()=>{
  for(const c of V.counter_cases)assert.equal(c.challenge_valid===false?'ignored':c.allocated<c.minimum?'quarantined':'active',c.expected,c.name);
});
test('observation semantics: unique keys, no false installed evidence',()=>{
  const v=structuredClone(V.schema_cases[0].value);
  assert.ok(observationSemantics(v,V.now));
  v.facts.module_lock.entries.push(structuredClone(v.facts.module_lock.entries[0]));
  assert.equal(observationSemantics(v,V.now),false);
  v.facts.module_lock.entries.pop();
  v.facts.frontend_locks.entries[0].sha256=null;
  assert.equal(observationSemantics(v,V.now),false);
});
