import {fail} from './wire.js';

const grantPattern=/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const codePattern=/^[A-Za-z0-9_-]{24,128}$/;

/** Local input convenience only. No change to the signed enrollment contract. */
export function pairingInput(raw,explicitGrant){
  if(typeof raw!=='string'||raw.length>256)fail('PAIRING_INPUT_INVALID');
  const input=raw.trim();
  let grant_id=explicitGrant,pairing_code=input;
  if(explicitGrant===undefined){
    const parts=input.split(':');
    if(parts.length!==2)fail('PAIRING_TICKET_INVALID');
    [grant_id,pairing_code]=parts;
  }
  if(typeof grant_id!=='string'||!grantPattern.test(grant_id)||!codePattern.test(pairing_code))fail('PAIRING_INPUT_INVALID');
  return {grant_id,pairing_code};
}
