import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import {spawnSync} from 'node:child_process';
import {X509Certificate,sign} from 'node:crypto';
import {canonical,verifySignature,identity} from '../lib/runner/wire.js';
import {authorizeR5,mtlsEvidence,r5Digest,validR5,acceptCheckpointAck,signCheckpoint} from '../lib/runner/r5-gate.js';
import {R5Ledger,genesis,replayR5} from '../lib/runner/r5-ledger.js';

import {trustFixture,publicVector,checkpointVector} from './helpers/runner-r5-fixture.js';
const sha='a'.repeat(64);
const id='intent_'+ '1'.repeat(32),other='intent_'+ '2'.repeat(32);
function temp(){return fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(),'.local/tmp/r5-')));}
function certs(dir){
 const exec=(...args)=>{const r=spawnSync('/usr/bin/openssl',args,{cwd:dir,encoding:'utf8',timeout:12000,env:{PATH:'/usr/bin:/bin',LC_ALL:'C'}});assert.equal(r.status,0,'synthetic openssl failed '+r.stderr.slice(-200));};
 exec('req','-new','-newkey','rsa:2048','-nodes','-x509','-sha256','-days','2','-subj','/CN=Peanut R5 ephemeral test CA','-keyout','ca.key','-out','ca.crt');
 for(const name of ['server','client','other']){
  exec('req','-new','-newkey','rsa:2048','-nodes','-subj','/CN='+name,'-keyout',name+'.key','-out',name+'.csr');
  fs.writeFileSync(path.join(dir,name+'.ext'),name==='server'?'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n':'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n');
  exec('x509','-req','-in',name+'.csr','-CA','ca.crt','-CAkey','ca.key','-set_serial',name==='server'?'1':name==='client'?'2':'3','-days','1','-sha256','-extfile',name+'.ext','-out',name+'.crt');
 }
 const read=(name)=>fs.readFileSync(path.join(dir,name));
 return {ca:read('ca.crt'),server:{key:read('server.key'),cert:read('server.crt')},client:{key:read('client.key'),cert:read('client.crt')},other:{key:read('other.key'),cert:read('other.crt')}};
}
test('real mTLS peer evidence, separate offline root/online key and current approved plan are all required',async()=>{
 const dir=temp();let server;
 try{
  const pki=certs(dir);let seen=0,fixture;
  server=https.createServer({...pki.server,ca:pki.ca,requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.2'},(req,res)=>{
   const t=mtlsEvidence(req.socket,'server');seen++;
   try{const verdict=authorizeR5({...fixture,transport:t});res.writeHead(200);res.end(JSON.stringify(verdict));}
   catch(e){res.writeHead(403);res.end(e.message);}
  });
  server.on('tlsClientError',()=>{});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const audience='https://127.0.0.1:'+server.address().port;
  const fingerprint=(pem)=>new X509Certificate(pem).fingerprint256.replace(/:/g,'').toLowerCase();
  fixture=trustFixture({server_cert_sha256:fingerprint(pki.server.cert),client_cert_sha256:fingerprint(pki.client.cert)},Math.floor(Date.now()/1000),audience);
  const request=(credentials)=>new Promise((resolve,reject)=>{
   const req=https.request(audience,{method:'POST',...credentials,ca:pki.ca,rejectUnauthorized:true,agent:false,timeout:5000},res=>{
    const t=mtlsEvidence(res.socket,'client');let body='';
    res.on('data',x=>body+=x);res.on('end',()=>resolve({status:res.statusCode,body,transport:t}));
   });req.on('error',reject);req.on('timeout',()=>req.destroy(new Error('timeout')));req.end();
  });
  // Explicit absence of client credentials must fail handshake, not enter handler.
  await assert.rejects(request({}));assert.equal(seen,0);
  const wrong=await request(pki.other);assert.equal(wrong.status,403);assert.equal(wrong.body,'R5_CERTIFICATE_MISMATCH');
  const actual=await request(pki.client);assert.equal(actual.status,200);
  // Signature verification is not a durable, one-time execution admission.
  const intent=fixture.expected.intent,device=identity();
  const body={schema:'dev.source-write-checkpoint.v1',seq:2,previous_digest:sha,intent_id:intent.intent_id,intent_sha256:r5Digest(intent),state:'started',evidence_sha256:sha};
  const event={body,digest:r5Digest(body)};
  const report=signCheckpoint({state:'active',tenant_id:intent.identity.tenant_id,runner_id:intent.identity.runner_id,installation_epoch:intent.identity.installation_epoch,...device},intent,r5Digest(fixture.permit),event,audience,fixture.now);
  const message={protocol:'peanut-development/runner/r5-checkpoint-ack-v1',key_id:fixture.bundle.message.delegated_key_id,audience,identity:intent.identity,issued_at:fixture.now,expires_at:fixture.now+10,permit_sha256:r5Digest(fixture.permit),event_digest:event.digest,event_seq:body.seq,checkpoint:{seq:body.seq,digest:event.digest},state:'started',duplicate:false,start_allowed:true};
  const signedAck=m=>({message:m,signature:sign(null,Buffer.from(canonical(m)),fixture.delegated.private_key).toString('base64url')});
  const ack=signedAck(message);
  for(let i=0;i<2;i++){
   const evidence=acceptCheckpointAck(fixture.bundle,fixture.permit,report,ack,actual.transport,fixture.now);
   assert.equal(evidence.start_allowed,false,'an unconsumed signed receipt must never authorize execution');
   assert.equal(evidence.start_acknowledged,true);
  }
  assert.throws(()=>acceptCheckpointAck(fixture.bundle,fixture.permit,report,signedAck({...message,duplicate:true}),actual.transport,fixture.now),/R5_START_ACK_DENIED/);
  const duplicate=acceptCheckpointAck(fixture.bundle,fixture.permit,report,signedAck({...message,duplicate:true,start_allowed:false}),actual.transport,fixture.now);
  assert.equal(duplicate.start_allowed,false);assert.equal(duplicate.start_acknowledged,false);
  const valid={...fixture,transport:actual.transport};
  const result=authorizeR5(valid);assert.deepEqual(JSON.parse(actual.body),result);
  assert.throws(()=>authorizeR5({...valid,transport:{...actual.transport}}),/R5_MTLS_REQUIRED/);
  for(const [key,value] of [['device_active',false],['binding_active',false],['scope_active',false],['observe_only',true],['shared_or_self',true],['resource_verified',false],['local_consent',false],['native_ready',false],['native_conflicts',1],['recovery_verified',false]])assert.throws(()=>authorizeR5({...valid,expected:{...fixture.expected,[key]:value}}),/R5_LOCAL_GATE_BLOCKED/,key);
  for(const [key,value,code] of [['policy_active',false,'R5_POLICY_CHANGED'],['live_policy_revision',4,'R5_POLICY_CHANGED'],['challenge_unused',false,'R5_CHALLENGE_INVALID'],['challenge','6'.repeat(64),'R5_CHALLENGE_INVALID'],['approved_intent_sha256','9'.repeat(64),'R5_APPROVAL_MISMATCH'],['l0_key_id',fixture.bundle.message.delegated_key_id,'R5_KEY_SEPARATION'],['l0_key_id',null,'R5_KEY_SEPARATION']])assert.throws(()=>authorizeR5({...valid,expected:{...fixture.expected,[key]:value}}),new RegExp(code),key);
  assert.throws(()=>authorizeR5({...valid,now:fixture.now+21}),/R5_PERMIT_EXPIRED/);
  assert.throws(()=>authorizeR5({...valid,permit:{...fixture.permit,signature:'A'.repeat(86)}}),/R5_PERMIT_SIGNATURE/);
  assert.throws(()=>authorizeR5({...valid,bundle:{...fixture.bundle,signature:'A'.repeat(86)}}),/R5_ROOT_SIGNATURE/);
  const changed=structuredClone(fixture.expected);changed.intent.plan_file_sha256='b'.repeat(64);
  assert.throws(()=>authorizeR5({...valid,expected:changed}),/R5_INTENT_MISMATCH/);
  assert.equal(validR5('intent',{...fixture.expected.intent,command:'not allowed'}),false);
  assert.equal(validR5('intent',{...fixture.expected.intent,action:'module_upgrade'}),false);
  // The approval result is only an identity/digest evidence object.
  assert.equal(Object.hasOwn(result,'apply_authorized'),false);
 }finally{
  if(server){await new Promise(resolve=>server.close(resolve));}
  fs.rmSync(dir,{recursive:true,force:true});
 }
});
test('durable checkpoint append, stale anchor, retry/overlap refusal, unknown freeze, recovery transition and rollback detection',()=>{
 const dir=temp(),ledger=new R5Ledger(dir),data={intent_id:id,intent_sha256:sha,evidence_sha256:'b'.repeat(64)};
 try{
  const a=ledger.append(genesis,{...data,state:'admitted'}),h={seq:a.body.seq,digest:a.digest};
  assert.throws(()=>ledger.append(genesis,{...data,state:'started'}),/R5_CHECKPOINT_RECONCILE_REQUIRED/);
  const b=new R5Ledger(dir).append(h,{...data,state:'started'}),h2={seq:b.body.seq,digest:b.digest};
  assert.throws(()=>ledger.append(h2,{...data,state:'started'}),/R5_TRANSITION_DENIED/);
  assert.throws(()=>ledger.append(h2,{...data,intent_id:other,state:'admitted'}),/R5_OVERLAP_BLOCKED/);
  assert.equal(ledger.inspect(h2).records.get(id).state,'started');
  const c=ledger.append(h2,{...data,state:'outcome_unknown'}),h3={seq:c.body.seq,digest:c.digest};
  assert.throws(()=>ledger.append(h3,{...data,state:'started'}),/R5_TRANSITION_DENIED/);
  assert.throws(()=>ledger.append(h3,{...data,intent_id:other,state:'admitted'}),/R5_OVERLAP_BLOCKED/);
  const d=ledger.append(h3,{...data,state:'recovery_started'}),h4={seq:d.body.seq,digest:d.digest};
  const e=ledger.append(h4,{...data,state:'source_recovered'}),h5={seq:e.body.seq,digest:e.digest};
  assert.equal(ledger.inspect(h5).active,null);
  assert.throws(()=>ledger.append(h5,{...data,state:'admitted'}),/R5_TRANSITION_DENIED/);
  assert.throws(()=>replayR5([a,b,c,d],h5),/R5_CHECKPOINT_ROLLBACK/);
  assert.throws(()=>replayR5([a,{...b,digest:'f'.repeat(64)}],genesis),/R5_CHAIN_INVALID/);
  fs.mkdirSync(path.join(dir,'.append-lock'),{mode:0o700});
  assert.throws(()=>ledger.append(h5,{...data,intent_id:other,state:'admitted'}),/R5_LEDGER_FROZEN/);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('public cross-language vectors reproduce exact bytes and contain no private keys',()=>{
 const v=JSON.parse(fs.readFileSync(new URL('./fixtures/runner-r5-public-vector.json',import.meta.url),'utf8'));
 assert.equal(canonical(v),canonical(publicVector()));assert.equal(replayR5(v.events,v.head).active,null);
 assert.equal(JSON.stringify(v).includes('private_key'),false);
});

test('signed checkpoint vector binds exact device, intent, permit and event',()=>{
 const v=checkpointVector(),file=JSON.parse(fs.readFileSync(new URL('./fixtures/runner-r5-checkpoint-vector.json',import.meta.url),'utf8'));
 assert.equal(canonical(v),canonical(file));
 for(const report of v.eventReports){
  assert.equal(validR5('checkpoint_report',report),true);
  assert.equal(verifySignature(report,v.device_public_key),true);
  assert.equal(report.message.permit_sha256,v.permit_sha256);
  const wrong=structuredClone(report);wrong.message.event.body.intent_sha256='0'.repeat(64);
  assert.equal(verifySignature(wrong,v.device_public_key),false);
  wrong.message.command='apply';assert.equal(validR5('checkpoint_report',wrong),false);
 }
});
test('lost acknowledgment returns original unacknowledged checkpoint suffix, never a new start',()=>{
 const dir=temp(),ledger=new R5Ledger(dir),data={intent_id:id,intent_sha256:sha,evidence_sha256:'b'.repeat(64)};
 try{
  const a=ledger.append(genesis,{...data,state:'admitted'}),h={seq:a.body.seq,digest:a.digest};
  const b=ledger.append(h,{...data,state:'started'}),h2={seq:b.body.seq,digest:b.digest};
  assert.deepEqual(ledger.pending(h).events,[b]);assert.deepEqual(ledger.pending(h2).events,[]);
  assert.throws(()=>ledger.append(h,{...data,state:'started'}),/R5_CHECKPOINT_RECONCILE_REQUIRED/);
  assert.throws(()=>ledger.pending({seq:1,digest:'f'.repeat(64)}),/R5_CHECKPOINT_ROLLBACK/);
  fs.mkdirSync(path.join(dir,'.append-lock'),{mode:0o700});
  assert.equal(ledger.pending(h).frozen,true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
