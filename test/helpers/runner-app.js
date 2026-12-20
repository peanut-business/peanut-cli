import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

export function fixture(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'runner-app-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'});
  const write=(rel,value)=>{
    fs.mkdirSync(path.dirname(path.join(root,rel)),{recursive:true});
    fs.writeFileSync(path.join(root,rel),typeof value==='string'?value:JSON.stringify(value));
  };
  const version=v=>write('.peanut/application-manifest.json',{application:{slug:'sample'},template:{version:v}});
  version('1.0.0');
  write('modules.lock',{modules:[{key:'peanut.demo',version:'1.0.0'}]});
  write('.gitignore','/.peanut/upgrades/\n');
  git('init','-q','-b','dev');
  git('config','user.email','test@example.test');
  git('config','user.name','Test');
  git('config','commit.gpgsign','false');
  git('add','-A');git('commit','-qm','initial');
  return {root,git,write,version};
}

export const plan={task_id:'task_plan',kind:'dev_plan'};
export const apply={task_id:'task_apply',kind:'dev_apply',plan_id:plan.task_id};
export function commands(app,{pending=[],updates=[],failAt='',same=false}={}){
  const calls=[];
  const run=(root,program,args)=>{
    const cmd=[program,...args].join(' ');
    calls.push(cmd);
    if(failAt&&cmd.includes(failAt))throw new Error('fixture failure');
    if(args[1]==='--check')return {status:same?'up_to_date':'available',target_version:same?'1.0.0':'1.1.0'};
    if(args[1]==='updates')return {modules:updates};
    if(args[1]==='--plan'){
      const plan={protocol:'peanut.scaffold-upgrade-plan.v2',candidate:'scaffold-'+'a'.repeat(24),plan_sha256:'sha256:'+'a'.repeat(64),status:'ready',
        actions:[],composer_dependencies_changed:['vendor/core'],frontend_dependencies_changed:['pc']};
      const file='.peanut/upgrades/plans/'+plan.candidate+'.json';
      app.write(file,plan);
      return {status:'ready',plan_path:file,plan};
    }
    if(args[1]==='--apply-plan'){app.version('1.1.0');return {status:'verified'};}
    if(args[1]==='--recover-plan'){app.version('1.0.0');return {status:'recovered'};}
    if(args[1]==='adopt'){
      app.write('modules.lock',{modules:[{key:args[2],version:args[4]}]});
      app.write('server/app/modules/peanut/demo/new.php','new');
      return {status:'development-adopted'};
    }
    if(args[1]==='compile')return {status:'compiled'};
    if(args.includes('--plan-only'))return {pending_migrations:pending,development_plan_sha256:'native',change_count:updates.length};
    if(args[0]==='server/database/development-backup.php')fs.writeFileSync(path.join(args[1],'database.sql'),'sql');
    if(args.includes('--confirm-development-plan'))return {status:'adopted'};
  };
  return {calls,run};
}
