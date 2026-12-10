'use strict';
const neuralVoices=['F1','F2','F3','F4','F5','M1','M2','M3','M4','M5'];
function voiceOptions(input={}){
 const engine=['piper','kokoro'].includes(input.engine)?input.engine:'supertonic3';
 return {engine,backend:engine==='supertonic3'&&input.backend==='dml'?'dml':'cpu',deviceId:Math.max(0,Math.min(15,Math.trunc(Number(input.deviceId)||0))),threads:[1,2,4].includes(Number(input.threads))?Number(input.threads):2};
}
function sessionOptions({backend='cpu',deviceId=0,threads=2}={}){
 return {executionProviders:backend==='dml'?[{name:'dml',deviceId},'cpu']:['cpu'],enableMemPattern:backend!=='dml',intraOpNumThreads:threads,interOpNumThreads:1,executionMode:'sequential',graphOptimizationLevel:'all',logSeverityLevel:3,extra:{session:{intra_op:{allow_spinning:'0'},inter_op:{allow_spinning:'0'}}}};
}
module.exports={neuralVoices,voiceOptions,sessionOptions};
