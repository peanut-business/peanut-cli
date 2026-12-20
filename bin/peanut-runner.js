#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {spawn,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {Writable} from 'node:stream';
import {send,fail} from '../lib/runner/wire.js';
import {pairingInput} from '../lib/runner/pairing-input.js';
import {profileDir,ensureDir,load,save,pending,publicState} from '../lib/runner/state.js';
import {application,register,remove} from '../lib/runner/l0.js';
import {readL0,writeL0} from '../lib/runner/l0-state.js';
import {cycle,drain} from '../lib/runner/l0-loop.js';

const args=process.argv.slice(2),command=args.shift()??'help',opts={};
const target=['add','remove'].includes(command)?args.shift():null;
const flags={login:['--origin','--tenant','--grant','--name','--ca-cert'],add:['--name'],start:['--foreground','--github-auth']};
for(let i=0;i<args.length;i++){
  const key=args[i];
  if(!['--profile',...(flags[command]??[])].includes(key)||Object.hasOwn(opts,key))fail('ARGUMENT_INVALID');
  opts[key]=key==='--foreground'?true:args[++i];
  if(!opts[key])fail('ARGUMENT_INVALID');
}
const profile=opts['--profile']??'default',dir=profileDir(profile),socket=path.join(dir,'runner.sock');
const pkg=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'));
const source=fileURLToPath(new URL('../',import.meta.url));
const version=fs.existsSync(path.join(source,'.git'))
  ? pkg.version+'+'+execFileSync('git',['rev-parse','--short=10','HEAD'],{cwd:source,encoding:'utf8'}).trim()
  : pkg.version;
const out=v=>process.stdout.write(JSON.stringify(v)+'\n');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function control(action){
  return new Promise(resolve=>{
    const c=net.createConnection(socket);let buffer='',done=false;
    const end=v=>{if(done)return;done=true;c.destroy();resolve(v);};
    c.setTimeout(1200);c.on('connect',()=>c.end(action+'\n'));c.on('data',b=>{buffer+=b;if(buffer.length>4096)end(null);});
    c.on('end',()=>{try{end(JSON.parse(buffer));}catch{end(null);}});c.on('timeout',()=>end(null));c.on('error',()=>end(null));
  });
}
async function stopRunner(){
  const result=await control('stop');
  if(!result){
    if(fs.existsSync(socket))fail('RUNNER_STOP_UNVERIFIED');
    return {stopped:true,already_stopped:true};
  }
  // An acknowledgement is not an exited process: wait for its owned socket
  // to close, including any heartbeat already in progress.
  for(let i=0;i<76;i++){
    if(!fs.existsSync(socket))return {stopped:true,already_stopped:false};
    await sleep(250);
  }
  fail('RUNNER_STOP_UNVERIFIED');
}
async function hiddenCode(prompt){
  if(!process.stdin.isTTY){
    // Bounded stdin supports locally orchestrated enrollment without argv or logs.
    let b='';for await(const chunk of process.stdin){b+=chunk;if(b.length>256)fail('PAIRING_INPUT_INVALID');}return b.trim();
  }
  process.stderr.write(prompt);
  const silent=new Writable({write(_c,_e,cb){cb();}});
  const rl=createInterface({input:process.stdin,output:silent,terminal:true});
  try{return await new Promise((resolve,reject)=>{rl.once('SIGINT',()=>reject(new Error('CANCELLED')));rl.question('',resolve);});}
  finally{rl.close();process.stderr.write('\n');}
}
async function main(){
  if(command==='help'||command==='--help'){
    console.log('peanut-runner login --origin HTTPS_ORIGIN --tenant ID --name NAME [--grant ID] [--ca-cert FILE]\npeanut-runner add PATH [--name NAME] | list | remove NAME_OR_PATH\npeanut-runner start [--github-auth gh|anonymous] | stop | status   [--profile NAME]');
    return;
  }
  if(!['login','add','list','remove','start','stop','status'].includes(command))fail('COMMAND_UNSUPPORTED');
  if(command==='login'){
    if(opts['--foreground'])fail('ARGUMENT_INVALID');
    if(await control('status'))fail('RUNNER_ALREADY_RUNNING');
    const old=load(dir);
    if(old?.state==='active')fail('ALREADY_PAIRED');
    let input=await hiddenCode(opts['--grant']===undefined?'Paste complete pairing ticket (Grant ID:Pairing code, input hidden): ':'Pairing code (input hidden): ');
    const ticket=pairingInput(input,opts['--grant']);input='';
    const v=pending(old,opts['--origin'],opts['--tenant'],ticket.grant_id,opts['--name']);
    if(opts['--ca-cert'])v.center_ca={origin:v.origin,pem:fs.readFileSync(opts['--ca-cert'],'utf8')};
    save(dir,v);let result;
    try{result=await send(v,'enroll',{grant_id:v.grant_id,pairing_code:ticket.pairing_code,public_key:v.public_key,device_name:v.device_name},v.request_id);}
    finally{ticket.pairing_code='';}
    const {grant_id,request_id,...rest}=v;
    const active={...rest,state:'active',runner_id:result.runner_id,installation_epoch:result.installation_epoch,center_public_key:result.center_public_key};
    save(dir,active);out(publicState(active));return;
  }
  if(command==='status'){const current=await control('status');out({...publicState(load(dir)),running:!!current,heartbeat:current?.heartbeat,version:current?.version,pid:current?.pid});return;}
  if(command==='stop'){out(await stopRunner());return;}
  const v=load(dir);if(v?.state!=='active')fail('DEVICE_NOT_PAIRED');
  if(command!=='start'){
    const local=readL0(dir,v);
    if(command!=='list'){
      if(!target)fail('APPLICATION_REQUIRED');
      if(command==='add')register(local.scopes,target,opts['--name']);
      else remove(local.scopes,target);
      writeL0(dir,local);
    }
    out(local.scopes.map(({root,label})=>{
      try{return {name:label,path:root,...application(root)};}
      catch{return {name:label,path:root,error:'APPLICATION_UNAVAILABLE'};}
    }));
    return;
  }
  const githubAuth=opts['--github-auth'];
  if(githubAuth && !['gh','anonymous'].includes(githubAuth))fail('ARGUMENT_INVALID');
  if(!opts['--foreground']){
    if(await control('status')){
      if(githubAuth)fail('RUNNER_ALREADY_RUNNING');
      out({running:true,already_running:true});return;
    }
    const child=spawn(process.execPath,[...process.execArgv.filter(flag=>flag==='--use-system-ca'),fileURLToPath(import.meta.url),'start','--profile',profile,'--foreground',
      ...(githubAuth?['--github-auth',githubAuth]:[])],{detached:true,stdio:'ignore'});
    child.unref();
    for(let i=0;i<20;i++){await sleep(150);if(await control('status')){out({running:true});return;}}
    fail('RUNNER_START_UNVERIFIED');
  }
  ensureDir(dir);
  // Refuse stale endpoints: do not unlink arbitrary socket paths or kill a PID.
  // A clean shutdown unlinks its own Unix socket. A crash requires explicit local cleanup.
  if(fs.existsSync(socket))fail('RUNNER_SOCKET_EXISTS');
  let stopping=false, last='connecting';
  const server=net.createServer({allowHalfOpen:true},c=>{
    let input='';c.setTimeout(1500);
    c.on('data',b=>{input+=b;if(input.length>32)c.destroy();});
    c.on('end',()=>{if(input==='status\n'||input==='stop\n'){if(input==='stop\n')stopping=true;c.end(JSON.stringify({running:!stopping,heartbeat:last,version,pid:process.pid}));}else c.destroy();});
    c.on('timeout',()=>c.destroy());c.on('error',()=>{});
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve);});
  fs.chmodSync(socket,0o600);
  const stop=()=>{stopping=true;};process.once('SIGTERM',stop);process.once('SIGINT',stop);
  let delay=1000,lastHeartbeat=0;
  try{
    if(githubAuth && githubAuth!==v.github_auth)save(dir,{...v,github_auth:githubAuth});
    process.env.PEANUT_GITHUB_AUTH=githubAuth??v.github_auth??'anonymous';
    while(!stopping){
      try{const current=load(dir);if(current?.state!=='active'||current.runner_id!==v.runner_id)break;
        const heartbeatDue=Date.now()-lastHeartbeat>=30000;
        await cycle(current,dir,version,{heartbeatDue});if(heartbeatDue)lastHeartbeat=Date.now();last='active';delay=9000+Math.floor(Math.random()*2001);
      }catch(e){if(e.message==='DEVICE_AUTH_DENIED'||e.message==='DEVICE_REVOKED'){last='denied';break;}lastHeartbeat=0;last='offline';delay=Math.min(300000,Math.max(1000,delay*2));}
      for(let i=0;i<delay&&!stopping;i+=250)await sleep(Math.min(250,delay-i));
    }
  }finally{await drain();await new Promise(resolve=>server.close(resolve));}
}
try{await main();}catch(e){const code=/^[A-Z][A-Z0-9_]{2,80}$/.test(e.message)?e.message:'RUNNER_OPERATION_FAILED';process.stderr.write(code+'\n');process.exitCode=1;}
