import {parentPort,workerData} from 'node:worker_threads';
import {runTask} from './r4.js';

const result=await runTask(workerData.root,workerData.task,progress=>new Promise(resolve=>{
  parentPort.once('message',()=>resolve());
  parentPort.postMessage({progress});
})).catch(error=>{
  if(error.userFacing)return {error:error.message};
  throw error;
});
parentPort.postMessage({result});
