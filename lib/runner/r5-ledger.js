import fs from 'node:fs';
import path from 'node:path';
import {canonical,parseWire,fail} from './wire.js';
import {validR5,r5Digest} from './r5-gate.js';

export const genesis=Object.freeze({seq:0,digest:'0'.repeat(64)});
const terminal=new Set(['source_verified','source_recovered','blocked_no_change','cancelled']);
const transitions={
  admitted:new Set(['started','blocked_no_change','cancelled']),
  started:new Set(['source_verified','outcome_unknown']),
  outcome_unknown:new Set(['recovery_started']),
  recovery_started:new Set(['source_recovered','outcome_unknown']),
};
const assert=(x,code)=>{if(!x)fail(code);};
const equal=(a,b)=>canonical(a)===canonical(b);

/** Strict append-only state machine. Replay is an inspection, never reapply.
 * Recovery_started requires independent future approval and native journal
 * proof at the adapter; this reducer alone grants no recovery authority.
 */
export function replayR5(events,anchor=genesis){
  assert(validR5('checkpoint',anchor)&&Array.isArray(events)&&events.length<=10000,'R5_LEDGER_INVALID');
  let head=genesis,active=null;const records=new Map();
  if(anchor.seq===0)assert(equal(anchor,genesis),'R5_CHECKPOINT_ROLLBACK');
  for(const event of events){
    assert(validR5('event',event),'R5_LEDGER_INVALID');
    const x=event.body;
    assert(x.seq===head.seq+1&&x.previous_digest===head.digest&&event.digest===r5Digest(x),'R5_CHAIN_INVALID');
    const old=records.get(x.intent_id);
    if(!old){
      assert(x.state==='admitted'&&active===null,'R5_OVERLAP_BLOCKED');
      active=x.intent_id;
    }else{
      assert(active===x.intent_id&&x.intent_sha256===old.intent_sha256&&transitions[old.state]?.has(x.state),'R5_TRANSITION_DENIED');
      // Recovered source or verified source is terminal; a separate adapter
      // must prove exact native receipt and live source state before appending.
      if(terminal.has(x.state))active=null;
    }
    records.set(x.intent_id,x);
    head={seq:x.seq,digest:event.digest};
    if(head.seq===anchor.seq)assert(equal(anchor,head),'R5_CHECKPOINT_ROLLBACK');
  }
  assert(head.seq>=anchor.seq,'R5_CHECKPOINT_ROLLBACK');
  return {head,active,records};
}
function syncDir(dir){const fd=fs.openSync(dir,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function protectedDir(dir){
  const st=fs.lstatSync(dir);
  assert(st.isDirectory()&&!st.isSymbolicLink()&&fs.realpathSync(dir)===dir&&(st.mode&0o077)===0&&(!process.getuid||st.uid===process.getuid()),'R5_LEDGER_UNSAFE');
}
function eventName(n){return String(n).padStart(12,'0')+'.json';}
function readEvents(dir){
  protectedDir(dir);
  const files=fs.readdirSync(dir).filter(x=>x!=='.append-lock').sort();
  assert(files.length<=10000,'R5_LEDGER_LIMIT');
  return files.map((name,index)=>{
    assert(name===eventName(index+1),'R5_CHAIN_INVALID');
    const p=path.join(dir,name),st=fs.lstatSync(p);
    assert(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1&&(st.mode&0o077)===0&&(!process.getuid||st.uid===process.getuid())&&st.size<=8192,'R5_LEDGER_UNSAFE');
    const fd=fs.openSync(p,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
    try{const a=fs.fstatSync(fd);assert(a.ino===st.ino&&a.dev===st.dev&&a.size===st.size,'R5_LEDGER_UNSAFE');return parseWire(fs.readFileSync(fd));}finally{fs.closeSync(fd);}
  });
}

/** Explicitly created, per-physical-root private ledger. No stale-lock
 * deletion or process killing. An interrupted append freezes the ledger
 * until the original native journal and external anchor are reconciled.
 */
export class R5Ledger {
  constructor(dir){protectedDir(dir);this.dir=dir;}
  inspect(anchor){return replayR5(readEvents(this.dir),anchor);}
  /** Return only the original, unacknowledged suffix after verifying the
   * independent center anchor. Never append/restart or discard on reconnect.
   */
  pending(anchor){
    assert(validR5('checkpoint',anchor),'R5_CHECKPOINT_REQUIRED');
    const events=readEvents(this.dir),view=replayR5(events,anchor);
    return {head:view.head,active:view.active,events:events.slice(anchor.seq),
      frozen:fs.existsSync(path.join(this.dir,'.append-lock'))};
  }
  append(anchor,{intent_id,intent_sha256,state,evidence_sha256}){
    assert(validR5('checkpoint',anchor),'R5_CHECKPOINT_REQUIRED');
    const guard=path.join(this.dir,'.append-lock');
    try{fs.mkdirSync(guard,{mode:0o700});}catch(e){if(e.code==='EEXIST')fail('R5_LEDGER_FROZEN');throw e;}
    let committed=false,opened=false;
    try{
      syncDir(this.dir);
      const events=readEvents(this.dir),view=replayR5(events,anchor);
      assert(equal(view.head,anchor),'R5_CHECKPOINT_RECONCILE_REQUIRED');
      // Actual adapter must compare the latest mutually acknowledged checkpoint
      // to this head. Unacknowledged local events may be replayed, not overwritten.
      const body={schema:'dev.source-write-checkpoint.v1',seq:view.head.seq+1,previous_digest:view.head.digest,intent_id,intent_sha256,state,evidence_sha256};
      const event={body,digest:r5Digest(body)};
      replayR5([...events,event],anchor);
      const file=path.join(this.dir,eventName(body.seq)),fd=fs.openSync(file,'wx',0o600);opened=true;
      try{fs.writeFileSync(fd,canonical(event));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
      syncDir(this.dir);committed=true;return event;
    }finally{
      // No partial event is overwritten or removed. Keep the durable lock on
      // ambiguous I/O failures, including a failed fsync after a file write.
      if(committed||!opened){fs.rmdirSync(guard);syncDir(this.dir);}
    }
  }
}
