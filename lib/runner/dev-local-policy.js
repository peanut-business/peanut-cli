import {developmentWorkspace} from './l0.js';
import {nativeGitFacts} from './l0-git.js';
import {inspectSavedNativePlan} from '../upgrade-project.js';
import {fail} from './wire.js';

const stableRef=v=>typeof v==='string'&&/^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
export const executionId=v=>typeof v==='string'&&v.length===37&&/^exec_[a-f0-9]{32}$/.test(v);

// Read-only qualification for the proposed development task consumer.
// It must be called on a verified signed task, with local L0 state and the
// protected native receipt; it does not dispatch or authorize an R5 action.
export function qualifyDevLocal({enabled=false,task,binding,record,scopes,receipt=null}){
  if(enabled!==true)fail('DEV_LOCAL_DISABLED');
  if(!task||!['dev_preflight','dev_apply_upgrade'].includes(task.kind))fail('DEV_LOCAL_TASK_DENIED');
  if(task.observe_only!==false)fail('DEV_LOCAL_OBSERVE_ONLY');
  if(task.environment!=='development')fail('DEV_LOCAL_ENVIRONMENT_DENIED');
  if(task.channel!=='stable'||!stableRef(task.ref))fail('DEV_LOCAL_STABLE_REQUIRED');
  if(!binding||!record||binding.revision!==task.binding_revision||binding.root_id!==task.root_id||
      record.candidate?.root_id!==task.root_id)fail('DEV_LOCAL_BINDING_MISMATCH');
  const {root,identity}=developmentWorkspace(record,scopes);
  const git=nativeGitFacts(root,root,{strict:true});
  if(git.dirty!==false)fail(git.dirty===true?'DEV_LOCAL_DIRTY':'DEV_LOCAL_GIT_UNVERIFIED');
  if(task.source_head!==git.head)fail('DEV_LOCAL_SOURCE_CHANGED');
  if(task.kind==='dev_apply_upgrade'){
    const native=receipt?.report?.native;
    if(!digest(task.plan_sha256)||native?.plan_sha256!==task.plan_sha256)fail('DEV_LOCAL_PLAN_MISMATCH');
    if(receipt.root_id!==task.root_id||receipt.report.binding_id!==task.binding_id||
      receipt.report.binding_revision!==task.binding_revision||native.status!=='ready'||native.conflicts!==0||
      native.target?.channel!=='stable'||'v'+native.target.version!==task.ref||
      !/^\.peanut\/upgrades\/plans\/[A-Za-z0-9_-]+\.json$/.test(receipt.plan_path??''))fail('DEV_LOCAL_PLAN_MISMATCH');
    const p=inspectSavedNativePlan(root,receipt.plan_path);
    if(p.status!=='ready'||p.major_change!==false||p.source_channel!=='stable'||
      p.plan_sha256!==task.plan_sha256||p.plan_file_sha256!==native.plan_file_sha256||
      p.archive_sha256!==native.target.archive_sha256||p.metadata_sha256!==native.target.metadata_sha256)fail('DEV_LOCAL_PLAN_MISMATCH');
  }
  // No root, native plan, filesystem paths or credentials are returned.
  return {qualified:true,application_slug:identity.slug,git_dirty:false};
}

/** Source apply is not runtime adoption. Require a fresh, exact native report
 * and a separate matching original preflight identity before invoking it. */
export function assertDevApplyReceipt(task,receipt,state,now){
  const report=receipt?.report,native=report?.native;
  if(!receipt||receipt.runner_id!==state.runner_id||receipt.installation_epoch!==state.installation_epoch||
    receipt.root_id!==task.root_id||report?.binding_id!==task.binding_id||report?.binding_revision!==task.binding_revision||
    !/^r4_[a-f0-9]{32}$/.test(task.report_id??'')||report.report_id!==task.report_id||
    !Number.isSafeInteger(report.observed_at)||report.observed_at<now-600||report.observed_at>now+300||
    native?.status!=='ready'||native.conflicts!==0||!digest(task.plan_sha256)||native.plan_sha256!==task.plan_sha256||
    native.target?.channel!=='stable'||'v'+native.target.version!==task.ref)fail('DEV_LOCAL_PLAN_MISMATCH');
  if(task.execution_id!==undefined&&(!executionId(task.execution_id)||native.execution_batches!==true))fail('DEV_LOCAL_EXECUTION_BATCH_UNSUPPORTED');
}
