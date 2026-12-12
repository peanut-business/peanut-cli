import {readFileSync} from 'node:fs';
import {createHash,sign} from 'node:crypto';
import {TLSSocket} from 'node:tls';
import {validateSemver,compareSemver} from '../protocol.js';
import {canonical,validWithDefinitions,keyId,verifySignature,origin,fail} from './wire.js';

const defs=JSON.parse(readFileSync(new URL('./contracts/r5/schema.json',import.meta.url),'utf8')).definitions;
export const validR5=(name,value)=>validWithDefinitions(defs,name,value);
export const r5Digest=value=>createHash('sha256').update(canonical(value)).digest('hex');
const shaBytes=bytes=>createHash('sha256').update(bytes).digest('hex');
const equal=(a,b)=>canonical(a)===canonical(b);
const safeInt=x=>Number.isSafeInteger(x)&&x>0;
const assert=(condition,code)=>{if(!condition)fail(code);};
const verifiedTransports=new WeakSet();

/** Derive evidence from the negotiated socket, not request headers or claims.
 * This is an adapter primitive; no R5 network route is registered yet.
 */
export function mtlsEvidence(socket,role){
  assert(socket instanceof TLSSocket&&socket.encrypted&&socket.authorized,'R5_MTLS_REQUIRED');
  assert(['client','server'].includes(role),'R5_MTLS_REQUIRED');
  const local=socket.getCertificate()?.raw,peer=socket.getPeerCertificate()?.raw;
  assert(Buffer.isBuffer(local)&&Buffer.isBuffer(peer)&&local.length>0&&peer.length>0,'R5_MTLS_REQUIRED');
  const evidence=Object.freeze({role,server_cert_sha256:shaBytes(role==='client'?peer:local),client_cert_sha256:shaBytes(role==='client'?local:peer)});
  verifiedTransports.add(evidence);
  return evidence;
}

/** Local/native identity and approval must be obtained independently of the
 * received ticket. This validator deliberately does not dispatch any command.
 * A production adapter must provide authoritative context and consume its
 * fresh challenge atomically with the durable admission record.
 */
export function authorizeR5({bundle,permit,expected,transport,now=Math.floor(Date.now()/1000)}){
  assert(safeInt(now)&&validR5('bundle',bundle)&&validR5('permit',permit)&&validR5('intent',expected?.intent),'R5_SCHEMA_INVALID');
  assert(verifiedTransports.has(transport),'R5_MTLS_REQUIRED');
  const b=bundle.message,p=permit.message,i=p.intent;
  assert(expected.device_active===true&&expected.binding_active===true&&expected.scope_active===true&&expected.observe_only===false&&expected.shared_or_self===false&&expected.resource_verified===true&&expected.local_consent===true&&expected.native_ready===true&&expected.native_conflicts===0&&expected.recovery_verified===true,'R5_LOCAL_GATE_BLOCKED');
  assert(i.identity.application_slug!=='peanut-application-delivery-center','R5_CONTROL_PLANE_DENIED');
  const from=validateSemver(i.from_version),target=validateSemver(i.target.version);
  const relation=compareSemver(target,from);
  assert(relation>=0&&target.split('.')[0]===from.split('.')[0],'R5_VERSION_RANGE_DENIED');
  assert(i.from_commit!==i.target.source_commit&&i.from_tree!==i.target.source_tree,'R5_NO_SOURCE_CHANGE');
  assert(relation!==0||i.target.channel==='development','R5_EQUAL_VERSION_DENIED');
  // Same physical root is an authority input; aliases do not grant a new write right.
  assert(equal(i,expected.intent)&&equal(i.identity,b.identity),'R5_INTENT_MISMATCH');
  assert(b.audience===origin(expected.audience)&&p.audience===b.audience,'R5_ORIGIN_MISMATCH');
  assert(typeof expected.l0_key_id==='string'&&/^[a-f0-9]{64}$/.test(expected.l0_key_id),'R5_KEY_SEPARATION');
  assert(b.key_id===keyId(expected.root_public_key)&&b.delegated_key_id===keyId(b.delegated_public_key)&&b.delegated_key_id!==b.key_id&&b.delegated_key_id!==expected.l0_key_id&&b.key_id!==expected.l0_key_id,'R5_KEY_SEPARATION');
  assert(verifySignature(bundle,expected.root_public_key),'R5_ROOT_SIGNATURE');
  assert(b.policy_revision===expected.live_policy_revision&&p.policy_revision===b.policy_revision&&expected.policy_active===true&&expected.live_bundle_sha256===r5Digest(bundle)&&p.bundle_sha256===expected.live_bundle_sha256,'R5_POLICY_CHANGED');
  assert(b.issued_at<=now&&now<b.expires_at&&b.expires_at-b.issued_at<=30*86400,'R5_TRUST_EXPIRED');
  assert(b.server_cert_sha256!==b.client_cert_sha256&&transport.server_cert_sha256===b.server_cert_sha256&&transport.client_cert_sha256===b.client_cert_sha256,'R5_CERTIFICATE_MISMATCH');
  assert(p.key_id===b.delegated_key_id&&verifySignature(permit,b.delegated_public_key),'R5_PERMIT_SIGNATURE');
  assert(p.issued_at>=b.issued_at&&p.issued_at<=now&&p.expires_at<=b.expires_at&&now<p.expires_at&&p.expires_at-p.issued_at<=30,'R5_PERMIT_EXPIRED');
  assert(p.challenge===expected.challenge&&expected.challenge_unused===true,'R5_CHALLENGE_INVALID');
  const digest=r5Digest(i);
  assert(p.approval_sha256===digest&&expected.approved_intent_sha256===digest,'R5_APPROVAL_MISMATCH');
  // Deliberately no apply authorization flag or invocation. This is validated
  // evidence for an admission transition, not permission to run a shell.
  return Object.freeze({intent_id:i.intent_id,intent_sha256:digest,policy_revision:b.policy_revision,permit_sha256:r5Digest(permit),bundle_sha256:r5Digest(bundle)});
}

/** Device signs only a bounded R5 checkpoint for the exact admitted intent.
 * This is not a transport or command dispatcher. Private key stays on device.
 */
export function signCheckpoint(state,intent,permitSha,event,audience,now=Math.floor(Date.now()/1000)){
  assert(validR5('intent',intent)&&validR5('event',event)&&/^[a-f0-9]{64}$/.test(permitSha??''),'R5_SCHEMA_INVALID');
  const id=intent.identity;
  assert(String(state.tenant_id)===id.tenant_id&&state.runner_id===id.runner_id&&state.installation_epoch===id.installation_epoch&&state.state==='active','R5_DEVICE_REVOKED');
  assert(event.body.intent_id===intent.intent_id&&event.body.intent_sha256===r5Digest(intent)&&event.digest===r5Digest(event.body),'R5_INTENT_MISMATCH');
  const message={protocol:'peanut-development/runner/r5-checkpoint-v1',key_id:keyId(state.public_key),audience:origin(audience),identity:id,issued_at:now,permit_sha256:permitSha,event};
  assert(validR5('checkpoint_message',message),'R5_SCHEMA_INVALID');
  const signed={message,signature:sign(null,Buffer.from(canonical(message)),state.private_key).toString('base64url')};
  assert(validR5('checkpoint_report',signed)&&verifySignature(signed,state.public_key),'R5_CHECKPOINT_SIGNATURE');
  return signed;
}

/** Verify a signed checkpoint receipt on the actual mutually authenticated
 * socket. A center start acknowledgment is evidence, not a consumable local
 * execution grant. Until the native adapter atomically consumes the receipt
 * against its durable authoritative checkpoint, local execution stays denied.
 * In particular replaying a valid receipt must never authorize a start. */
export function acceptCheckpointAck(bundle,permit,report,ack,transport,now=Math.floor(Date.now()/1000)){
  assert(validR5('bundle',bundle)&&validR5('permit',permit)&&validR5('checkpoint_report',report)&&validR5('checkpoint_ack',ack),'R5_SCHEMA_INVALID');
  const b=bundle.message,p=permit.message,q=report.message,m=ack.message,e=q.event;
  assert(verifiedTransports.has(transport)&&transport.role==='client'&&transport.client_cert_sha256===b.client_cert_sha256&&transport.server_cert_sha256===b.server_cert_sha256,'R5_MTLS_REQUIRED');
  assert(m.key_id===b.delegated_key_id&&verifySignature(ack,b.delegated_public_key),'R5_ACK_SIGNATURE');
  assert(m.audience===b.audience&&m.audience===q.audience&&equal(m.identity,p.intent.identity)&&equal(m.identity,q.identity)&&m.permit_sha256===r5Digest(permit)&&m.permit_sha256===q.permit_sha256&&m.event_digest===e.digest&&m.event_seq===e.body.seq,'R5_ACK_MISMATCH');
  assert(now>=m.issued_at-5&&now<m.expires_at&&m.expires_at-m.issued_at<=30&&m.expires_at<=b.expires_at,'R5_ACK_EXPIRED');
  assert(m.checkpoint.seq>=e.body.seq,'R5_CHECKPOINT_ROLLBACK');
  if(m.checkpoint.seq===e.body.seq)assert(m.checkpoint.digest===e.digest,'R5_ACK_MISMATCH');
  if(!m.duplicate)assert(m.checkpoint.seq===e.body.seq&&m.state===e.body.state,'R5_ACK_MISMATCH');
  if(m.start_allowed)assert(!m.duplicate&&e.body.state==='started'&&m.state==='started'&&now<p.expires_at&&m.expires_at<=p.expires_at,'R5_START_ACK_DENIED');
  return Object.freeze({checkpoint:m.checkpoint,state:m.state,duplicate:m.duplicate,start_acknowledged:m.start_allowed,start_allowed:false});
}
