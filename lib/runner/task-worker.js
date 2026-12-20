import {parentPort,workerData} from 'node:worker_threads';
import {runTask} from './r4.js';

const result=await runTask(workerData.root,workerData.task,progress=>new Promise((resolve,reject)=>{
  parentPort.once('message',ok=>ok?resolve():reject(new Error('升级进度回传失败，请核对现场')));
  parentPort.postMessage({progress});
}));
parentPort.postMessage({result});
