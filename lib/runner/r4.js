import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {projectPath} from '../protocol.js';
import {environmentInvocation} from '../project-environment.js';
import {githubErrorHint} from '../release-source.js';
import {application} from './l0.js';
import {gitStatus,commitPush,restoreModuleChanges} from './l0-git.js';
import {fail} from './wire.js';

const cli=fileURLToPath(new URL('../../bin/peanut.js',import.meta.url));
const read=(root,name)=>JSON.parse(fs.readFileSync(projectPath(root,name),'utf8'));
const reconcile=['module','reconcile','--release-locked','--prepared-release','--release-maintenance'];

function databaseEnv(root){
  const registry=['server/private/resources/project-resources.json','server/resources/project-resources.json','resources/project-resources.json']
    .find(file=>fs.existsSync(projectPath(root,file)));
  if(!registry)fail('DEVELOPMENT_REGISTRY_REQUIRED');
  const rows=read(root,registry).resources.databases.filter(row=>row.service_type==='mysql' &&
    (row.environments??[row.environment]).includes('development') && row.application_runtime!==false && !row.database.includes('<'));
  if(rows.length!==1)fail('DEVELOPMENT_DATABASE_SELECTION_REQUIRED');
  return {PEANUT_DATABASE_RESOURCE_ID:rows[0].stable_resource_id,PEANUT_DEPLOYMENT_TARGET:'local-development',PEANUT_DATABASE_CONSUMER:'host'};
}

export function native(root,program,args,cwd=root){
  const env={...process.env};
  delete env.PEANUT_RESOURCE_REGISTRY;
  if(args[1]==='reconcile'||args[0]==='server/database/development-backup.php')Object.assign(env,databaseEnv(root));
  let executable=process.execPath,argv=[cli,...args];
  if(program!=='peanut'){
    const tool=environmentInvocation(root,program);
    executable=tool.executable;
    argv=[...tool.args,program,...args];
  }
  const result=spawnSync(executable,argv,{cwd,env,encoding:'utf8',maxBuffer:128*1024*1024});
  if(result.error)throw result.error;
  let data;
  if(program==='peanut'){
    try{data=JSON.parse(result.stdout);}catch{if(result.status===0)fail('NATIVE_RESULT_INVALID');}
  }
  if(result.status!==0 && !(args.includes('--plan')&&data?.status==='blocked')){
    const code=data?.code??data?.error??data?.status??result.stderr?.match(/\b[A-Z][A-Z0-9_]{5,}\b/)?.[0];
    const githubHint=program==='peanut' && githubErrorHint(code);
    if(githubHint)throw new Error(githubHint);
    const hint=program==='pnpm'?'请核对 Node、packageManager、网络和依赖约束':program==='composer'?'请核对 PHP、扩展及包版本要求':'请查看本机原生命令输出';
    throw new Error(program+' '+args.slice(0,2).join(' ')+' 失败 '+(code??result.status??result.signal)+'，'+hint);
  }
  return data;
}

function modules(root){
  return read(root,'modules.lock').modules.map(({key,version})=>{
    const row={key,version};
    if(typeof key!=='string'||!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)*$/.test(key))return row;
    const relative=key.replaceAll('.','/').replaceAll('-','_');
    try{
      const manifest=read(root,`server/app/modules/${relative}/module.json`);
      const name=typeof manifest?.name==='string'?manifest.name.trim():'';
      if(manifest?.key===key&&manifest.version===version&&name&&[...name].length<=160)return {...row,name};
    }catch(error){
      if(error.code!=='ENOENT'&&!(error instanceof SyntaxError))throw error;
    }
    return row;
  });
}

export async function runTask(root,task,progress=async()=>{},run=native){
  const current=application(root);
  const command=(...args)=>run(root,'peanut',args);
  const state=projectPath(root,'.peanut/upgrades/runner-plan.json');
  if(task.kind==='dev_commit_push')return commitPush(root,task.mode,task.message);
  if(task.kind==='dev_check'||task.kind==='dev_plan'){
    const git=gitStatus(root);
    if(git.dirty.length && task.kind==='dev_plan')return {...git,error:'工作区有未提交改动，请处理后重查'};
    const status={...current,...git,modules:modules(root)};
    try{
      const target=command('upgrade','--check');
      status.latest=target.target_version;
      const updates=command('module','updates').modules.filter(row=>row.status==='update_available')
        .map(({key,available_version})=>({key,version:available_version}));
      status.updates=updates;
      if(task.kind==='dev_check')return status;
      const preview=target.status==='up_to_date'?null:command('upgrade','--plan','--ref',target.target_version);
      const plan=preview?.plan;
      if(preview&&!plan)fail('NATIVE_PLAN_UNAVAILABLE');
      const actions=plan?.actions??[];
      const composer=plan?.composer_dependencies_changed??[];
      const frontend=plan?.frontend_dependencies_changed??[];
      const conflicts=actions.filter(a=>a.conflict).map(a=>a.path+' · '+a.reason);
      const changes=actions.filter(a=>!a.conflict&&!['preserve','omit'].includes(a.action)).map(a=>a.action+' '+a.path);
      Object.assign(status,{changes,conflicts,composer,frontend,note:'待模块锁与 API 更新后，按原生迁移计划决定是否备份'});
      if(preview?.status==='blocked'||conflicts.length)return {...status,error:'请处理源码、模块兼容性或依赖冲突后重新预演'};
      if(plan&&(!Array.isArray(plan.composer_dependencies_changed)||!Array.isArray(plan.frontend_dependencies_changed)))fail('SCAFFOLD_DEPENDENCY_PLAN_REQUIRED');
      if(target.major_change)status.note='涉及主版本或渠道切换，执行升级即确认此变更。'+status.note;
      fs.mkdirSync(path.dirname(state),{recursive:true});
      fs.writeFileSync(state,JSON.stringify({id:task.task_id,plan:preview?.plan_path??null,updates,composer,frontend,major:target.major_change,latest:status.latest}),{mode:0o600});
      return status;
    }catch(e){return {...status,error:e.message};}
  }
  const saved=JSON.parse(fs.readFileSync(state,'utf8'));
  if(saved.id!==task.plan_id)fail('请重新预演');
  const {plan,updates,composer,frontend}=saved;
  if(task.kind==='dev_recover'){
    if(updates.length||!plan)restoreModuleChanges(root,updates,!plan);
    if(plan&&command('upgrade','--recover-plan',plan).status!=='recovered')fail('NATIVE_RECOVERY_FAILED');
    return {...application(root),note:composer.length||frontend.length?'源码与锁文件已恢复，依赖尚待重新安装':'代码恢复完成，数据库未回滚'};
  }
  if(task.kind!=='dev_apply')fail('COMMAND_UNSUPPORTED');
  const {dirty}=gitStatus(root);
  if(dirty.length)return {dirty,error:'工作区有未提交改动，请处理后重查'};
  const receipt={};
  const stage=async n=>{receipt.stage=n;await progress({...receipt});};
  try{
    await stage(1);
    if(plan && command('upgrade','--apply-plan',plan,...(saved.major?['--confirm-major-upgrade']:[])).status!=='verified')fail('NATIVE_APPLY_FAILED');
    await stage(2);
    if(composer.length){
      run(root,'composer',['update',...composer,'--with-dependencies'],projectPath(root,'server'));
    }
    for(const client of frontend)run(root,'pnpm',['install','--config.engine-strict=true'],projectPath(root,client));
    await stage(3);
    for(const row of updates){
      const adopted=command('module','adopt',row.key,'--version',row.version);
      if(adopted.status!=='development-adopted')fail('MODULE_ADOPTION_FAILED');
    }
    await stage(4);
    run(root,'php',['scripts/generate-api-contracts.php']);
    await stage(5);
    const review=command(...reconcile,'--plan-only');
    if(!Array.isArray(review.pending_migrations)||!review.development_plan_sha256)fail('MIGRATION_PLAN_INVALID');
    receipt.pending=review.pending_migrations;
    await stage(6);
    if(receipt.pending.length){
      const dir=fs.mkdtempSync(path.join(path.dirname(state),'sql-'));
      run(root,'php',['server/database/development-backup.php',dir]);
      const sql=path.join(dir,'database.sql');
      const stat=fs.statSync(sql);
      if(!stat.isFile()||!stat.size)fail('SQL_BACKUP_EMPTY');
      receipt.sql=sql;
    }
    await stage(7);
    if(review.change_count||updates.length||receipt.pending.length){
      const result=command(...reconcile,'--confirm-development-plan',review.development_plan_sha256,
        ...(receipt.sql?['--maintenance-backup',receipt.sql]:[]));
      if(!['adopted','unchanged'].includes(result.status))fail('MIGRATION_FAILED');
    }
    await stage(8);
    const after=application(root),installed=modules(root);
    if(after.version!==saved.latest||updates.some(u=>!installed.some(m=>m.key===u.key&&m.version===u.version)))fail('UPGRADE_VERSION_MISMATCH');
    return {...receipt,...after,modules:installed,...gitStatus(root)};
  }catch(e){return {...receipt,error:e.message};}
}
