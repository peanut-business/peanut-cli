import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pairingInput} from '../lib/runner/pairing-input.js';

const grant='grant_'+ 'a'.repeat(32),code='synthetic_fixture_'+ 'b'.repeat(32);
test('one hidden ticket and previous explicit grant input are equivalent',()=>{
  assert.deepEqual(pairingInput(grant+':'+code),{grant_id:grant,pairing_code:code});
  assert.deepEqual(pairingInput(code,grant),{grant_id:grant,pairing_code:code});
  assert.deepEqual(pairingInput(' '+grant+':'+code+'\r\n'),{grant_id:grant,pairing_code:code});
});
test('malformed inputs fail without displaying input',()=>{
  for(const value of [code,grant+':short',grant+':'+code+':extra','wrong grant:'+code,'a'.repeat(257)]){
    assert.throws(()=>pairingInput(value),/PAIRING_(INPUT|TICKET)_INVALID/);
  }
  assert.throws(()=>pairingInput(code,'YOUR_GRANT_ID:invalid'),/PAIRING_INPUT_INVALID/);
});
test('invalid ticket exits before persisting a pending identity',()=>{
  const home=fs.realpathSync(fs.mkdtempSync('/tmp/pr-pairing-input-'));
  try{
    const r=spawnSync(process.execPath,['bin/peanut-runner.js','login','--origin','https://fixture.example.test','--tenant','1','--name','synthetic-only','--profile','fixture'],{input:'synthetic-invalid-ticket\n',encoding:'utf8',env:{...process.env,HOME:home},timeout:8000});
    assert.equal(r.status,1);
    assert.equal(r.stderr.trim(),'PAIRING_TICKET_INVALID');
    assert.equal(r.stdout,'');
    assert.equal(fs.existsSync(path.join(home,'.peanut','runner','fixture','identity.json')),false);
  }finally{fs.rmSync(home,{recursive:true,force:true});}
});
