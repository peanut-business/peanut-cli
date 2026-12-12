import {sign,createPrivateKey,createPublicKey} from 'node:crypto';
import {canonical,identity,keyId} from '../../lib/runner/wire.js';
import {r5Digest,signCheckpoint} from '../../lib/runner/r5-gate.js';
import {genesis} from '../../lib/runner/r5-ledger.js';
const sha='a'.repeat(64);
const id='intent_'+ '1'.repeat(32),other='intent_'+ '2'.repeat(32);
const mockNow=1796970000;
const fixtureIdentity={tenant_id:'1',runner_id:'runner_'+ '1'.repeat(32),installation_epoch:1,binding_id:'binding_'+ '2'.repeat(32),binding_revision:1,product_id:'00000000-0000-4000-8000-000000000001',root_id:'root_'+ '3'.repeat(48),scope_id:'scope_'+ '4'.repeat(48),application_slug:'r5-synthetic-test-app',edition:'multi-tenant'};
const makeIntent=()=>({schema:'dev.scaffold-source-intent.v1',intent_id:id,identity:{...fixtureIdentity},action:'scaffold_source_apply',environment:'development',from_version:'5.1.28',from_commit:'1'.repeat(40),from_tree:'2'.repeat(40),target:{repository:'peanut-business/peanut-admin-code',channel:'stable',version:'5.1.29',source_commit:'3'.repeat(40),source_tree:'4'.repeat(40),archive_sha256:sha,metadata_sha256:sha},manifest_sha256:sha,module_lock_sha256:sha,pre_state_sha256:sha,plan_sha256:sha,plan_file_sha256:sha,engine_binding_sha256:sha,php_sha256:sha,tooling_sha256:sha});
const signed=(message,key)=>({message,signature:sign(null,Buffer.from(canonical(message)),key.private_key).toString('base64url')});
export function trustFixture(transport,now=mockNow,audience='https://fixture.example.test',keys=[identity(),identity(),identity()]){
 const [root,delegated,l0]=keys,intent=makeIntent();
 const bundle=signed({protocol:'peanut-development/runner/r5-trust-v1',key_id:keyId(root.public_key),audience,identity:intent.identity,policy_revision:3,issued_at:now-20,expires_at:now+3600,server_cert_sha256:transport.server_cert_sha256,client_cert_sha256:transport.client_cert_sha256,delegated_public_key:delegated.public_key,delegated_key_id:keyId(delegated.public_key),allowed_action:'scaffold_source_apply'},root);
 const permit=signed({protocol:'peanut-development/runner/r5-permit-v1',key_id:keyId(delegated.public_key),audience,bundle_sha256:r5Digest(bundle),policy_revision:3,intent,approval_sha256:r5Digest(intent),challenge:'5'.repeat(64),issued_at:now,expires_at:now+20},delegated);
 const expected={intent,audience,root_public_key:root.public_key,l0_key_id:keyId(l0.public_key),live_policy_revision:3,live_bundle_sha256:r5Digest(bundle),policy_active:true,challenge:permit.message.challenge,challenge_unused:true,approved_intent_sha256:r5Digest(intent),device_active:true,binding_active:true,scope_active:true,observe_only:false,shared_or_self:false,resource_verified:true,local_consent:true,native_ready:true,native_conflicts:0,recovery_verified:true};
 return {bundle,permit,expected,now,root,delegated};
}
// Deterministic synthetic public vectors are solely for cross-language tests.
// The three fixed test seeds never serve as real credentials or runtime pins.
function synthetic(byte){
 const key=createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),Buffer.alloc(32,byte)]),format:'der',type:'pkcs8'});
 return {private_key:key,public_key:createPublicKey(key).export({format:'der',type:'spki'}).subarray(-32).toString('base64url')};
}
export function publicVector(){
 const transport={authenticated:true,server_cert_sha256:'c'.repeat(64),client_cert_sha256:'d'.repeat(64)};
 const f=trustFixture(transport,mockNow,'https://fixture.example.test',[synthetic(1),synthetic(2),synthetic(3)]);
 const events=[];let head=genesis;
 for(const state of ['admitted','started','outcome_unknown','recovery_started','source_recovered']){
  const body={schema:'dev.source-write-checkpoint.v1',seq:head.seq+1,previous_digest:head.digest,intent_id:id,intent_sha256:r5Digest(f.expected.intent),state,evidence_sha256:'b'.repeat(64)};
  const event={body,digest:r5Digest(body)};events.push(event);head={seq:body.seq,digest:event.digest};
 }
 return {bundle:f.bundle,permit:f.permit,expected:f.expected,now:f.now,transport,events,head};
}

// Deterministic public test evidence; not real device enrollment material.
export function checkpointVector(){
 const v=publicVector(),key=synthetic(3),i=v.expected.intent;
 const state={state:'active',tenant_id:i.identity.tenant_id,runner_id:i.identity.runner_id,installation_epoch:i.identity.installation_epoch,...key};
 const permit_sha256=r5Digest(v.permit);
 const eventReports=v.events.map(event=>signCheckpoint(state,i,permit_sha256,event,v.expected.audience,v.now));
 return {intent:i,device_public_key:key.public_key,permit_sha256,eventReports,now:v.now};
}
