import {randomUUID} from 'node:crypto';
import {recoveredPlanDigest,inspectSavedNativePlan} from '../upgrade-project.js';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {projectPath} from '../protocol.js';
import {environmentInvocation} from '../project-environment.js';
import {githubErrorHint} from '../release-source.js';
import {application} from './l0.js';
import {gitStatus,upgradeFiles,commitPush,restoreModuleChanges} from './l0-git.js';
import {fail} from './wire.js';

const cli=fileURLToPath(new URL('../../bin/peanut.js',import.meta.url));
const read=(root,name)=>JSON.parse(fs.readFileSync(projectPath(root,name),'utf8'));
const prepare=fileURLToPath(new URL('./prepare-modules.php',import.meta.url));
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

const developmentProbe = `require "server/vendor/autoload.php";
$app = new think\\App(getcwd() . "/server");
$app->initialize();
if ($app->config->get("peanut.environment") !== "development" || !$app->isDebug()) exit(78);`;

function checkDevelopment(root,run){
  run(root,'php',['-r',developmentProbe]);
}

export function upgradeFailure(stderr){
  // Forward only the native identifier, never arbitrary CLI diagnostics.
  const code=stderr?.match(/PEANUT_UPGRADE_NATIVE_FAILED: [\w-]+: ([A-Z][A-Z0-9_]{4,95})\b/)?.[1];
  if(!code)return null;
  const hint={
    SCAFFOLD_EXECUTION_REPLAY:'该执行已结束或已使用，请重新预演并使用新的执行编号',
    SCAFFOLD_EXECUTION_UNSETTLED:'仍有未完成的升级，请先核对上次任务和恢复记录',
    SCAFFOLD_EXECUTION_PREDECESSOR_NOT_RECOVERED:'请先核对上一轮代码恢复结果',
    SCAFFOLD_EXECUTION_DIRTY:'请先处理未提交的改动，再重新预演',
    SCAFFOLD_EXECUTION_HEAD_CHANGED:'当前提交已变化，请重新核对并预演',
    SCAFFOLD_EXECUTION_GIT_REQUIRED:'请检查本机 Git 仓库及分支状态',
    SCAFFOLD_EXECUTION_RECOVERY_EDITED:'恢复范围内有后续修改，请先保留并核对差异',
  }[code]??'请核对工作区和升级记录，处理后重新预演';
  return code+'，'+hint;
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
  const migrating=args.includes('--confirm-development-plan');
  const timeout=migrating?0:args.includes('--check')||args.includes('updates')?240000:1800000;
  const result=spawnSync(executable,argv,{cwd,env,timeout,encoding:'utf8',maxBuffer:128*1024*1024});
  if(result.error?.code==='ETIMEDOUT')fail('RUNNER_COMMAND_TIMEOUT');
  if(result.error)throw result.error;
  if(program==='php'&&args[1]===developmentProbe){
    if(result.status===78)throw new Error('开发升级要求 server/.env 设置 APP_ENV=development、APP_DEBUG=true，请修正后重新预演');
    if(result.status!==0)throw new Error('无法读取开发环境，请检查 PHP 和 server/vendor 依赖');
    return;
  }
  if(program==='php'&&args[0]===prepare&&result.status!==0){
    const reason=result.stderr?.match(/\b(?:MODULE|PLUGIN|PEANUT)_[A-Z0-9_]+\b/)?.[0]??'MODULE_DEPENDENCY_PREPARE_FAILED';
    if(reason==='MODULE_DEVELOPMENT_PREPARATION_UNAVAILABLE')fail('当前脚手架尚不支持开发依赖准备，请先采用兼容版本');
    throw new Error(reason+'，请检查 Composer、pnpm 和受影响端构建。'+versionGaps(root));
  }
  let data;
  if(program==='peanut'){
    try{data=JSON.parse(result.stdout);}catch{if(result.status===0)fail('NATIVE_RESULT_INVALID');}
  }
  if(result.status!==0 && !(args.includes('--plan')&&data?.status==='blocked')){
    const detail=program==='peanut'&&args[0]==='upgrade'&&upgradeFailure(result.stderr);
    if(detail)throw new Error('peanut upgrade '+args[1]+' 失败 '+detail);
    const code=data?.code??data?.error??data?.status??result.stderr?.match(/\b[A-Z][A-Z0-9_]{5,}\b/)?.[0];
    if(code==='MODULE_RELEASE_PREPARATION_REQUIRED')throw new Error(code+'，需补齐模块依赖。'+versionGaps(root));
    const githubHint=program==='peanut' && githubErrorHint(code);
    if(githubHint)throw new Error(githubHint);
    const hint=program==='pnpm'?'请核对 Node、packageManager、网络和依赖约束':program==='composer'?'请核对 PHP、扩展及包版本要求':'请查看本机原生命令输出';
    throw new Error(program+' '+args.slice(0,2).join(' ')+' 失败 '+(code??result.status??result.signal)+'，'+hint);
  }
  return data;
}

function versionGaps(root){
  try{return dependencyGaps(root);}catch{return "依赖清单不可用，请核对 Composer 安装状态";}
}
function dependencyGaps(root){
  const installed=read(root,'server/vendor/composer/installed.json').packages;
  const versions=new Map(installed.map(p=>[p.name,p.version]));
  const gaps=[];
  for(const {key} of read(root,'.peanut/upgrades/runner-plan.json').updates){
    const file='server/app/modules/'+key.replaceAll('.','/').replaceAll('-','_')+'/composer.json';
    if(!fs.existsSync(projectPath(root,file)))continue;
    const pkg=read(root,file),actual=versions.get(pkg.name);
    if(actual!==pkg.version)gaps.push(key+' 需要 '+pkg.version+'，已安装 '+(actual??'无'));
  }
  return gaps.join('。');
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
      if(task.kind==='dev_plan')checkDevelopment(root,run);
      const target=command('upgrade','--check');
      status.latest=target.target_version;
      const updates=command('module','updates').modules.filter(row=>row.status==='update_available')
        .map(({key,available_version})=>({key,version:available_version}));
      status.updates=updates;
      if(task.kind==='dev_check')return status;
      const preview=target.status==='up_to_date'?null:command('upgrade','--plan','--ref',target.target_version);
      if(updates.length&&!preview&&run===native){
        const host=fs.readFileSync(projectPath(root,'server/app/common/module/Dependencies.php'),'utf8');
        if(!host.includes('$developmentOnly'))return {...status,error:'当前宿主不支持开发依赖准备，请先采用兼容脚手架'};
      }
      const plan=preview?.plan;
      if(preview&&!plan)fail('NATIVE_PLAN_UNAVAILABLE');
      const actions=plan?.actions??[];
      const composer=plan?.composer_dependencies_changed??[];
      const frontend=plan?.frontend_dependencies_changed??[];
      const conflicts=actions.filter(a=>a.conflict).map(a=>a.path+' · '+a.reason);
      const changes=actions.filter(a=>!a.conflict&&!['preserve','omit'].includes(a.action)).map(a=>a.action+' '+a.path);
      Object.assign(status,{changes,conflicts,composer,frontend,note:'升级期间请勿并行修改工作区。待模块锁与 API 更新后，按原生迁移计划决定是否备份'});
      if(preview?.status==='blocked'||conflicts.length)return {...status,error:'请处理源码、模块兼容性或依赖冲突后重新预演'};
      if(plan&&(!Array.isArray(plan.composer_dependencies_changed)||!Array.isArray(plan.frontend_dependencies_changed)))fail('SCAFFOLD_DEPENDENCY_PLAN_REQUIRED');
      if(target.major_change)status.note='涉及主版本或渠道切换，执行升级即确认此变更。'+status.note;
      fs.mkdirSync(path.dirname(state),{recursive:true});
      fs.writeFileSync(state,JSON.stringify({id:task.task_id,slug:current.slug,actions:actions.filter(a=>!['preserve','omit'].includes(a.action)).map(a=>a.path),plan:preview?.plan_path??null,digest:plan?.plan_sha256,updates,composer,frontend,major:target.major_change,latest:status.latest}),{mode:0o600});
      return status;
    }catch(e){return {...status,error:e.message};}
  }
  const saved=JSON.parse(fs.readFileSync(state,'utf8'));
  if(saved.id!==task.plan_id)throw Object.assign(new Error('请重新预演'),{userFacing:true});
  const {plan,updates,composer,frontend}=saved;
  if(task.kind==='dev_recover'){
    if(updates.length||!plan)restoreModuleChanges(root,updates,!plan);
    try{
      if(plan&&command('upgrade','--recover-plan',plan).status!=='recovered')fail('NATIVE_RECOVERY_FAILED');
    }catch(e){return {error:e.message};}
    delete saved.completed;delete saved.checkpoint;
    fs.writeFileSync(state,JSON.stringify(saved),{mode:0o600});
    return {...application(root),note:composer.length||frontend.length?'源码与锁文件已恢复，依赖尚待重新安装':'代码恢复完成，数据库未回滚'};
  }
  if(task.kind!=='dev_apply')fail('COMMAND_UNSUPPORTED');
  const {dirty}=gitStatus(root);
  if(task.resume){
    if(saved.slug!==current.slug||![4,5].includes(saved.stage)||!saved.checkpoint||
       JSON.stringify(upgradeFiles(root))!==JSON.stringify(saved.checkpoint))
      return {error:'升级阶段或源码与原记录不一致，请核对后再试'};
    if(plan){
      const digest=run===native?inspectSavedNativePlan(root,plan).plan_sha256:read(root,plan).plan_sha256.replace(/^sha256:/,'');
      if('sha256:'+digest!==saved.digest)fail('PLAN_BINDING_MISMATCH');
    }
    const installed=modules(root);
    if(current.version!==saved.latest||updates.some(u=>!installed.some(m=>m.key===u.key&&m.version===u.version)))
      return {error:'原升级计划与当前源码不一致，已停止续跑'};
  }else if(dirty.length)return {dirty,error:'工作区有未提交改动，请处理后重查'};
  if(saved.slug!==current.slug)fail('APPLICATION_PLAN_MISMATCH');
  const receipt={};
  const persist=()=>fs.writeFileSync(state,JSON.stringify(saved),{mode:0o600});
  const stage=async n=>{saved.stage=receipt.stage=n;delete saved.completed;delete saved.checkpoint;persist();await progress({...receipt});};
  try{
    checkDevelopment(root,run);
    if(!task.resume){
      await stage(1);
      if(plan){
        const digest=recoveredPlanDigest(root,plan);
        if(digest){
          if(saved.digest && saved.digest!==digest)fail('升级计划已变化，请重新预演');
          const id='exec_'+randomUUID().replaceAll('-','');
          const next=command('upgrade','--authorize-plan',plan,'--execution-id',id,'--confirm-plan-sha256',digest,...(saved.major?['--confirm-major-upgrade']:[]));
          if(next.status!=='authorized'||next.execution_id!==id||next.plan_sha256!==digest||!next.plan_path)fail('EXECUTION_AUTHORIZATION_MISMATCH');
          // Recovery must target this attempt even when a later stage fails.
          saved.plan=next.plan_path;
          fs.writeFileSync(state,JSON.stringify(saved),{mode:0o600});
        }
      }
      if(plan && command('upgrade','--apply-plan',saved.plan,...(saved.major?['--confirm-major-upgrade']:[])).status!=='verified')fail('NATIVE_APPLY_FAILED');
      await stage(2);
      if(!updates.length&&composer.length){
        run(root,'composer',['update',...composer,'--with-dependencies'],projectPath(root,'server'));
      }
      if(!updates.length)for(const client of frontend)run(root,'pnpm',['install','--config.engine-strict=true'],projectPath(root,client));
      await stage(3);
      for(const row of updates){
        const adopted=command('module','adopt',row.key,'--version',row.version);
        if(adopted.status!=='development-adopted')fail('MODULE_ADOPTION_FAILED');
      }
    }
    await stage(4);
    if(updates.length)run(root,'php',[prepare,...updates.map(u=>u.key)]);
    if(updates.length&&run===native&&dependencyGaps(root))fail('MODULE_RELEASE_PREPARATION_REQUIRED');
    if(!updates.length)run(root,'php',['scripts/generate-api-contracts.php']);
    if(command('module','compile').status!=='compiled')fail('MODULE_REGISTRY_NOT_COMPILED');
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
    saved.completed=upgradeFiles(root);persist();
    return {...receipt,...after,modules:installed,...gitStatus(root)};
  }catch(e){
    if([4,5].includes(receipt.stage)){saved.checkpoint=upgradeFiles(root);persist();}
    return {...receipt,error:e.message};
  }
}
