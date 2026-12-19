import {execFileSync} from 'node:child_process';
import {fail} from './wire.js';

function git(root,...args) {
  return execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],
    env:{...process.env,GIT_TERMINAL_PROMPT:'0'},maxBuffer:16*1024*1024});
}

export function gitStatus(root) {
  if(git(root,'rev-parse','--show-toplevel').trim()!==root)fail('APPLICATION_GIT_ROOT_REQUIRED');
  const rows=git(root,'status','--porcelain','-z','--untracked-files=all').split('\0').filter(Boolean);
  const dirty=[];
  for(let i=0;i<rows.length;i++){
    dirty.push(rows[i].slice(3));
    if(/^[RC]|^.[RC]/.test(rows[i]))i++;
  }
  return {dirty,origin:git(root,'remote').split('\n').includes('origin')};
}

export function commitPush(root,mode,message) {
  if(!['commit_only','commit_and_push','push_only'].includes(mode))fail('INVALID_COMMIT_MODE');
  if(git(root,'rev-parse','--show-toplevel').trim()!==root)fail('APPLICATION_GIT_ROOT_REQUIRED');
  const branch=git(root,'branch','--show-current').trim();
  if(branch!=='dev')fail('DEV_BRANCH_REQUIRED');
  if(mode!=='push_only'){
    git(root,'add','-A');
    git(root,'commit','-m',message || '升级脚手架与官方模块');
  }
  const commit=git(root,'rev-parse','HEAD').trim();
  if(mode==='commit_only')return {commit,pushed:false};
  if(!git(root,'remote').split('\n').includes('origin'))return {commit,pushed:false,note:'未配置 origin，提交已保留在本地'};
  try{git(root,'push','origin',branch);return {commit,pushed:true};}
  catch(error){
    const reason=/non-fast-forward|fetch first|rejected/i.test(error.stderr)?'远端拒绝推送，请在本地同步分支后重试':'请检查网络和远端访问权限后重试';
    return {commit,pushed:false,error:reason};
  }
}

// Module-only releases have no scaffold plan. Keep the failed changes in Git
// and restore only module sources and generated files from the clean checkout.
export function restoreModuleChanges(root,updates,withOutputs){
  const names=updates.map(({key})=>key.slice('peanut.'.length).replaceAll('_','-'));
  const paths=gitStatus(root).dirty.filter(file=>
    names.some(name=>file.startsWith('server/app/modules/peanut/'+name.replaceAll('-','_')+'/') ||
      ['web/src','platform/src','pc','uniapp/src'].some(client=>file.startsWith(client+'/modules/peanut-'+name+'/'))) ||
    (withOutputs&&(/^web\/src\/modules\/[^/]+\/generated\/openapi\.ts$/.test(file) ||
      ['modules.lock','server/generated/api-catalog.json','server/generated/openapi.json',
        'server/generated/platform-role-source.json','web/src/generated/openapi.d.ts'].includes(file))));
  if(paths.length)git(root,'--literal-pathspecs','stash','push','--include-untracked','-m','Peanut module recovery','--',...paths);
}
