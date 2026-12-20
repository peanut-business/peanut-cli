import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const fail=message=>{throw Object.assign(new Error(message),{userFacing:true});};
const built=file=>/^server\/public\/(admin|platform|pc|mobile)\//.test(file);
function stamp(root,file){
  const stat=fs.lstatSync(path.join(root,file),{bigint:true,throwIfNoEntry:false});
  return stat?[stat.ino,stat.ctimeNs,stat.size,stat.mode].join(':'):'deleted';
}
export function upgradeFiles(root){
  const {dirty}=gitStatus(root);
  return {head:git(root,'rev-parse','HEAD').trim(),files:dirty.filter(f=>!built(f)).map(f=>[f,stamp(root,f)])};
}

function git(root,...args) {
  return execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],
    timeout:300000,env:{...process.env,GIT_TERMINAL_PROMPT:'0'},maxBuffer:16*1024*1024});
}

function scope(root){
  const gitRoot=git(root,'rev-parse','--show-toplevel').trim();
  const relative=path.relative(gitRoot,root);
  if(fs.realpathSync(root)!==root || (relative!=='' && relative!=='app'))fail('APPLICATION_GIT_ROOT_REQUIRED');
  return {gitRoot,appPrefix:relative?relative+'/':''};
}

export function gitStatus(root,untracked) {
  const {gitRoot,appPrefix}=scope(root);
  const rows=git(gitRoot,'status','--porcelain','-z','--no-renames','--untracked-files=all','--',appPrefix||'.').split('\0').filter(Boolean);
  const dirty=rows.map(row=>{
    if(!row.slice(3).startsWith(appPrefix))fail('APPLICATION_GIT_ROOT_REQUIRED');
    const file=row.slice(3+appPrefix.length);
    if(row.startsWith('?? '))untracked?.add(file);
    return file;
  });
  return {dirty,origin:git(root,'remote').split('\n').includes('origin')};
}

export function commitPush(root,mode,message) {
  if(!['commit_only','commit_and_push','push_only'].includes(mode))fail('INVALID_COMMIT_MODE');
  const {gitRoot,appPrefix}=scope(root);
  const branch=git(root,'branch','--show-current').trim();
  if(branch!=='dev')fail('DEV_BRANCH_REQUIRED');
  if(mode!=='push_only'){
    if(git(root,'diff','--cached','--name-only','-z'))fail('已有暂存文件，请先人工核对');
    const file=path.join(root,'.peanut/upgrades/runner-plan.json');
    const plan=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};
    const saved=plan.completed;
    if(!saved||saved.head!==git(root,'rev-parse','HEAD').trim())fail('缺少匹配的升级记录，请人工核对提交范围');
    if(!saved.files.length){
      const dirty=gitStatus(root).dirty.filter(f=>!built(f));
      return {dirty,pushed:false,note:dirty.length?'无升级源码需要提交，其他改动已保留':'仅剩构建产物，无需提交'};
    }
    const untracked=new Set();
    const current=new Set(gitStatus(root,untracked).dirty);
    const manifest=plan.plan && JSON.parse(fs.readFileSync(path.join(root,'.peanut/application-manifest.json'),'utf8'));
    const baselines=new Set(plan.plan && manifest.template.version===plan.latest
      ? (manifest.files??[]).map(f=>f.baseline_path).filter(f=>f?.startsWith('.peanut/scaffold-baseline/'+plan.latest+'/files/'))
      : []);
    for(const [name,expected] of saved.files){
      if(!current.has(name)||built(name)||stamp(root,name)!==expected)fail('升级文件已有后续修改，请人工核对后提交');
      if(untracked.has(name) && !baselines.has(name) && !plan.actions?.includes(name)
          && !moduleFile(name,plan.updates??[],true))
        fail('发现升级范围外的新增文件，请先人工核对并提交：'+name);
    }
    const paths=saved.files.map(([f])=>':(literal)'+appPrefix+f);
    // Git add can reject even negative pathspecs under ignored directories.
    const outputs=['admin','platform','pc','mobile'].map(dir=>appPrefix+'server/public/'+dir+'/');
    let ignored=[];
    try{ignored=git(gitRoot,'check-ignore','--no-index','--',...outputs).split('\n');}
    catch(error){if(error.status!==1)throw error;}
    const excludes=outputs.filter(dir=>!ignored.includes(dir)).map(dir=>':(exclude)'+dir);
    git(gitRoot,'add','--',...paths,...excludes);
    if(!git(root,'diff','--cached','--name-only','-z'))fail('没有可提交的升级文件');
    git(gitRoot,'commit','--only','-m',message || '升级脚手架与官方模块','--',...paths);
  }
  const commit=git(root,'rev-parse','HEAD').trim();
  const result={commit,pushed:false};
  const notes=[];
  {
    try{
      const {dirty}=gitStatus(root);
      result.dirty=dirty.filter(f=>!built(f));
      const count=dirty.length-result.dirty.length;
      if(count)notes.push(`已排除 ${count} 个前端构建产物`);
      if(dirty.length>count)notes.push(`提交后仍有 ${dirty.length-count} 个非构建文件未提交，请检查工作区`);
    }catch{
      notes.push('本地提交已完成，无法核对剩余文件，请检查工作区');
    }
  }
  const push=mode!=='commit_only';
  const origin=push && git(root,'remote').split('\n').includes('origin');
  result.origin=git(root,'remote').split('\n').includes('origin');
  if(push&&!origin)notes.push('未配置 origin，提交已保留在本地');
  if(notes.length)result.note=notes.join('。');
  if(!origin)return result;
  try{git(root,'push','origin',branch);return {...result,pushed:true};}
  catch(error){
    const reason=/non-fast-forward|fetch first|rejected/i.test(error.stderr)?'远端拒绝推送，请在本地同步分支后重试':'请检查网络和远端访问权限后重试';
    return {...result,error:reason};
  }
}

// Module-only releases have no scaffold plan. Keep the failed changes in Git
// and restore only module sources and generated files from the clean checkout.
function moduleFile(file,updates,withOutputs){
  const names=updates.map(({key})=>key.slice('peanut.'.length).replaceAll('_','-'));
  return (
    names.some(name=>file.startsWith('server/app/modules/peanut/'+name.replaceAll('-','_')+'/') ||
      ['web/src','platform/src','pc','uniapp/src'].some(client=>file.startsWith(client+'/modules/peanut-'+name+'/'))) ||
    (withOutputs&&(/^web\/src\/modules\/[^/]+\/generated\/openapi\.ts$/.test(file) ||
      ['modules.lock','server/generated/api-catalog.json','server/generated/openapi.json',
        'server/generated/platform-role-source.json','web/src/generated/openapi.d.ts'].includes(file))));
}

export function restoreModuleChanges(root,updates,withOutputs){
  const paths=gitStatus(root).dirty.filter(file=>moduleFile(file,updates,withOutputs));
  if(paths.length && git(root,'diff','--cached','--name-only','-z'))fail('已有暂存文件，请先人工核对');
  const {gitRoot,appPrefix}=scope(root);
  if(paths.length)git(gitRoot,'--literal-pathspecs','stash','push','--include-untracked','-m','Peanut module recovery','--',
    ...paths.map(file=>appPrefix+file));
}
