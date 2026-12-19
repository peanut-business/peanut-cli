import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { Readable } from 'node:stream';
import { X509Certificate } from 'node:crypto';
import { sha256 } from '../protocol.js';

export const PROTOCOL='peanut-development/runner/v1';
const api=JSON.parse(readFileSync(new URL('./contracts/v1/api-contract.json',import.meta.url),'utf8'));
const defs=JSON.parse(readFileSync(new URL('./contracts/v1/runner.schema.json',import.meta.url),'utf8')).definitions;
const MAX=api.wire.max_bytes, WINDOW=api.wire.clock_window_seconds;
export const fail=code=>{throw new Error(code);};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
export function canonical(v,depth=0) {
  if(depth>64)fail('SCHEMA_INVALID');
  if(v===null||typeof v==='boolean')return JSON.stringify(v);
  if(typeof v==='number'){if(!Number.isSafeInteger(v))fail('SCHEMA_INVALID');return JSON.stringify(v);}
  if(typeof v==='string'){
    for(let i=0;i<v.length;i++){const a=v.charCodeAt(i);if(a>=0xd800&&a<=0xdbff){const b=v.charCodeAt(++i);if(!(b>=0xdc00&&b<=0xdfff))fail('SCHEMA_INVALID');}else if(a>=0xdc00&&a<=0xdfff)fail('SCHEMA_INVALID');}
    return JSON.stringify(v);
  }
  if(Array.isArray(v))return '['+v.map(x=>canonical(x,depth+1)).join(',')+']';
  if(!object(v))fail('SCHEMA_INVALID');
  return '{'+Object.keys(v).sort().map(k=>{if(!/^[A-Za-z_][A-Za-z0-9_]*$(?![\s\S])/.test(k))fail('SCHEMA_INVALID');return JSON.stringify(k)+':'+canonical(v[k],depth+1);}).join(',')+'}';
}
export function parseWire(bytes) {
  if(bytes.length>MAX)fail('SCHEMA_INVALID');
  const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes), parsed=JSON.parse(raw);
  if(canonical(parsed)!==raw)fail('SCHEMA_INVALID');
  return parsed;
}
// Only the closed schema vocabulary used by the versioned R0 contract.
const keywords=new Set(['$ref','type','const','enum','oneOf','anyOf','properties','required','additionalProperties','minProperties','items','minItems','maxItems','minLength','maxLength','pattern','minimum','maximum']);
function match(v,r,definitions=defs){
  if(!r||Object.keys(r).some(k=>!keywords.has(k)))fail('CONTRACT_UNSUPPORTED');
  if(r.$ref)return match(v,definitions[r.$ref.slice(14)],definitions);
  if(r.oneOf&&r.oneOf.filter(x=>match(v,x,definitions)).length!==1)return false;
  if(r.anyOf&&!r.anyOf.some(x=>match(v,x,definitions)))return false;
  if(Object.hasOwn(r,'const')&&canonical(v)!==canonical(r.const))return false;
  if(r.enum&&!r.enum.some(x=>canonical(v)===canonical(x)))return false;
  if(r.type&&!(r.type==='object'?object(v):r.type==='array'?Array.isArray(v):r.type==='null'?v===null:r.type==='integer'?Number.isSafeInteger(v):typeof v===r.type))return false;
  if(typeof v==='string'&&([...v].length<(r.minLength??0)||[...v].length>(r.maxLength??Infinity)||r.pattern&&!new RegExp(r.pattern,'u').test(v)))return false;
  if(typeof v==='number'&&(v<(r.minimum??-Infinity)||v>(r.maximum??Infinity)))return false;
  if(Array.isArray(v)&&(v.length<(r.minItems??0)||v.length>(r.maxItems??Infinity)||r.items&&!v.every(x=>match(x,r.items,definitions))))return false;
  if(object(v)){
    if(Object.keys(v).length<(r.minProperties??0)||r.required?.some(k=>!Object.hasOwn(v,k)))return false;
    for(const k of Object.keys(v)){if(r.properties&&Object.hasOwn(r.properties,k)){if(!match(v[k],r.properties[k],definitions))return false;}else if(r.additionalProperties===false)return false;}
  }
  return true;
}
export function valid(name,v){return match(v,defs[name]);}
export function validWithDefinitions(definitions,name,v){return match(v,definitions[name],definitions);}
export function publicBytes(s){
  if(typeof s!=='string'||!/^[A-Za-z0-9_-]+$(?![\s\S])/.test(s))fail('KEY_INVALID');
  const b=Buffer.from(s,'base64url');if(b.length!==32||b.toString('base64url')!==s)fail('KEY_INVALID');return b;
}
export function keyId(s){return sha256(publicBytes(s));}
export function identity(){
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  return {public_key:publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64url'),private_key:privateKey.export({format:'pem',type:'pkcs8'})};
}
export function origin(value){
  const u=new URL(value);
  if(u.protocol!=='https:'||u.username||u.password||u.pathname!=='/'||u.search||u.hash||!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(u.origin))fail('CENTER_ORIGIN_INVALID');
  return u.origin;
}
export function makeRequest(state,route,payload,request_id=randomBytes(16).toString('hex'),now=Math.floor(Date.now()/1000)){
  const r=api.device.find(x=>x.path==='/runner-api/v1/'+route);
  if(!r||r.step>2||!valid(r.request,payload))fail('SCHEMA_INVALID');
  const message={protocol:PROTOCOL,direction:'request',audience:origin(state.origin),method:'POST',path:r.path,tenant_id:state.tenant_id,runner_id:state.runner_id??null,installation_epoch:state.installation_epoch??0,key_id:keyId(state.public_key),issued_at:now,request_id,nonce:randomBytes(16).toString('hex'),payload};
  const w={message,signature:sign(null,Buffer.from(canonical(message)),state.private_key).toString('base64url')};
  if(!valid('request',w))fail('SCHEMA_INVALID');return w;
}
export function verifySignature(w,pub){
  try{const key=publicBytes(pub),sig=Buffer.from(w.signature,'base64url');
    if(w.message.key_id!==sha256(key)||sig.length!==64||sig.toString('base64url')!==w.signature)return false;
    const spki=Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),key]);
    return verify(null,Buffer.from(canonical(w.message)),createPublicKey({key:spki,type:'spki',format:'der'}),sig);
  }catch{return false;}
}
export function acceptResponse(request,w,status,pinned,now=Math.floor(Date.now()/1000)){
  if(!valid('response',w))fail('RESPONSE_INVALID');
  const m=w.message,q=request.message,r=api.device.find(x=>x.path===q.path);
  for(const k of ['protocol','audience','method','path','tenant_id','runner_id','installation_epoch','request_id'])if(m[k]!==q[k])fail('RESPONSE_BINDING_INVALID');
  if(m.request_nonce!==q.nonce||m.request_sha256!==sha256(canonical(q))||m.http_status!==status||Math.abs(now-m.issued_at)>WINDOW)fail('RESPONSE_BINDING_INVALID');
  // Enrollment bootstraps the pin ONLY over the transport's validated HTTPS origin.
  const pub=pinned??(q.path.endsWith('/enroll')&&status===201?m.payload.center_public_key:null);
  if(!pub||!verifySignature(w,pub))fail('RESPONSE_SIGNATURE_INVALID');
  if(status>=400){if(!valid('error',m.payload))fail('RESPONSE_INVALID');fail(m.payload.code);}
  if(status!==r.success_status||!valid(r.response,m.payload))fail('RESPONSE_INVALID');
  return m.payload;
}
// The local trust anchor is scoped to one paired origin. Never pass it to
// package managers, remote Git, or the process-wide TLS trust store.
export function centerTransport(state) {
  if (!state.center_ca) return fetch;
  const {origin: pairedOrigin, pem} = state.center_ca;
  if (pairedOrigin !== state.origin || origin(pairedOrigin) !== pairedOrigin ||
      !new URL(pairedOrigin).hostname.endsWith('.test') || typeof pem !== 'string') fail('CENTER_CA_INVALID');
  let cert;
  try { cert = new X509Certificate(pem); }
  catch { fail('CENTER_CA_INVALID'); }
  if (!cert.ca || !cert.verify(cert.publicKey) || cert.toString().trim() !== pem.trim()) fail('CENTER_CA_INVALID');
  return (url, init) => new Promise((resolve, reject) => {
    const destination = new URL(url);
    if (destination.origin !== pairedOrigin || destination.username || destination.password) fail('CENTER_CA_INVALID');
    const req = request(url, {
      method: init.method, headers: init.headers, signal: init.signal,
      ca: pem, rejectUnauthorized: true, agent: false
    }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.destroy();
        reject(new Error('CENTER_REDIRECT_DENIED'));
        return;
      }
      resolve({status: response.statusCode, body: Readable.toWeb(response)});
    });
    req.on('error', reject);
    req.end(init.body);
  });
}

export async function send(state,route,payload,requestId,fetcher=centerTransport(state)){
  const w=makeRequest(state,route,payload,requestId);
  // Fetch follows platform TLS validation; redirects and arbitrary endpoints forbidden.
  const response=await fetcher(state.origin+w.message.path,{method:'POST',redirect:'error',headers:{'content-type':'application/json','accept':'application/json'},body:canonical(w),signal:AbortSignal.timeout(15000)});
  const reader=response.body?.getReader();if(!reader)fail('RESPONSE_INVALID');
  const chunks=[];let size=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX){await reader.cancel();fail('RESPONSE_INVALID');}chunks.push(Buffer.from(value));}}finally{reader.releaseLock();}
  // Auth failures must fail closed even when the server cannot authenticate/sign a rejection.
  let body;try{body=parseWire(Buffer.concat(chunks));}catch{fail(response.status===401||response.status===403?'DEVICE_AUTH_DENIED':'RESPONSE_INVALID');}
  if((response.status===401||response.status===403)&&(!body?.message||!body?.signature))fail('DEVICE_AUTH_DENIED');
  return acceptResponse(w,body,response.status,state.center_public_key);
}
