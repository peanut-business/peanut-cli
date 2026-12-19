import {randomBytes,sign} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {sha256} from '../protocol.js';
import {centerTransport,canonical,parseWire,verifySignature,keyId,origin,validWithDefinitions,fail} from './wire.js';

const defs=JSON.parse(readFileSync(new URL('./contracts/r4/schema.json',import.meta.url),'utf8')).definitions;
Object.assign(defs,JSON.parse(readFileSync(new URL('./contracts/r4/instances.json',import.meta.url),'utf8')));
defs.r4_evidence.properties.instances={$ref:'#/definitions/r4_instances'};
export const R4_PATH='/runner-api/v1/preflight-evidence';
export const R4_PROTOCOL='peanut-development/runner/r4';
export const validR4=(name,value)=>validWithDefinitions(defs,name,value);
export function r4Request(state,payload,requestId=payload.report_id,now=Math.floor(Date.now()/1000)){
  if(state.state!=='active'||!validR4('r4_evidence',payload))fail('SCHEMA_INVALID');
  const message={protocol:R4_PROTOCOL,direction:'request',audience:origin(state.origin),method:'POST',path:R4_PATH,tenant_id:state.tenant_id,runner_id:state.runner_id,installation_epoch:state.installation_epoch,key_id:keyId(state.public_key),issued_at:now,request_id:requestId,nonce:randomBytes(16).toString('hex'),payload};
  const w={message,signature:sign(null,Buffer.from(canonical(message)),state.private_key).toString('base64url')};
  if(!validR4('request',w))fail('SCHEMA_INVALID');return w;
}
export function acceptR4(request,w,status,pinned,now=Math.floor(Date.now()/1000)){
  if(!validR4('response',w))fail('RESPONSE_INVALID');
  const m=w.message,q=request.message;
  for(const k of ['protocol','audience','method','path','tenant_id','runner_id','installation_epoch','request_id'])if(m[k]!==q[k])fail('RESPONSE_BINDING_INVALID');
  if(m.request_nonce!==q.nonce||m.request_sha256!==sha256(canonical(q))||m.http_status!==status||Math.abs(now-m.issued_at)>300)fail('RESPONSE_BINDING_INVALID');
  if(!pinned||!verifySignature(w,pinned))fail('RESPONSE_SIGNATURE_INVALID');
  if(status>=400){if(!validR4('error',m.payload))fail('RESPONSE_INVALID');fail(m.payload.code);}
  if(status!==200||!validR4('r4_result',m.payload)||m.payload.report_id!==q.payload.report_id)fail('RESPONSE_INVALID');
  return m.payload;
}
export async function sendR4(state,payload,fetcher=centerTransport(state)){
  const w=r4Request(state,payload),r=await fetcher(state.origin+R4_PATH,{method:'POST',redirect:'error',headers:{'content-type':'application/json','accept':'application/json'},body:canonical(w),signal:AbortSignal.timeout(15000)});
  const reader=r.body?.getReader();if(!reader)fail('RESPONSE_INVALID');
  let n=0;const chunks=[];
  try{for(;;){const x=await reader.read();if(x.done)break;n+=x.value.length;if(n>1048576){await reader.cancel();fail('RESPONSE_INVALID');}chunks.push(Buffer.from(x.value));}}finally{reader.releaseLock();}
  let value;try{value=parseWire(Buffer.concat(chunks));}catch{fail('RESPONSE_INVALID');}
  if((r.status===401||r.status===403)&&!value?.signature)fail('DEVICE_AUTH_DENIED');
  return acceptR4(w,value,r.status,state.center_public_key);
}
