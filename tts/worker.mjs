// Supertonic 3 voice worker (ported from Pinkie LIVE 0.6, GPL-3.0-or-later, same author).
// Runs ONNX Runtime off the main thread. No network: the models are read from disk only.
import {parentPort, workerData} from 'node:worker_threads';
import path from 'node:path';
process.env.ORT_DISABLE_TELEMETRY='1';
const {loadTextToSpeech,loadVoiceStyle}=await import('./supertonic.mjs');

export const voices=['F1','F2','F3','F4','F5','M1','M2','M3','M4','M5'];
const modelDir=workerData?.modelDir;
globalThis.fetch=async()=>{throw Error('voice_network_disabled')};
let enginePromise;
const styles=new Map();
function prepare(){
  return enginePromise ??= loadTextToSpeech(path.join(modelDir,'onnx'),workerData?.backend==='dml',workerData?.threads??2,workerData?.deviceId??0);
}
const metadata=engine=>({backend:engine.backend,requestedBackend:engine.requestedBackend,fallback:engine.fallback});
async function release(engine){for(const session of [engine.dpOrt,engine.textEncOrt,engine.vectorEstOrt,engine.vocoderOrt])try{await session.release()}catch{}}
function normalizeInput(text,voice='F2',rate=1.05){
  const plain=[...String(text??'').normalize('NFC')].slice(0,280).join('')
    .replace(/[<>&\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim();
  if(!/[\p{L}\p{N}]/u.test(plain))throw Error('speech_empty');
  return {text:plain,voice:voices.includes(voice)?voice:'F2',rate:Math.max(.75,Math.min(1.5,Number(rate)||1.05))};
}
function encodeWav(samples,sampleRate,duration){
  const count=Math.min(samples?.length??0,Math.ceil(duration*sampleRate));
  if(!count||!Number.isFinite(duration)||duration<=0||duration>60||sampleRate!==44100)throw Error('speech_invalid_audio');
  const wav=Buffer.alloc(44+count*2);
  wav.write('RIFF');wav.writeUInt32LE(36+count*2,4);wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(sampleRate,24);wav.writeUInt32LE(sampleRate*2,28);
  wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(count*2,40);
  for(let i=0;i<count;i++){
    if(!Number.isFinite(samples[i]))throw Error('speech_invalid_audio');
    const value=Math.max(-1,Math.min(1,samples[i]));
    wav.writeInt16LE(Math.round(value*(value<0?32768:32767)),44+i*2);
  }
  return wav;
}
async function synthesize(text,voice='F2',rate=1.05,steps=4){
  const input=normalizeInput(text,voice,rate);let engine=await prepare();
  if(!styles.has(input.voice))styles.set(input.voice,loadVoiceStyle([path.join(modelDir,'voice_styles',input.voice+'.json')]));
  const count=[2,4,8,16].includes(Number(steps))?Number(steps):4;
  let output;
  try{output=await engine.call(input.text,'ro',styles.get(input.voice),count,input.rate)}
  catch(error){
    if(engine.backend!=='dml')throw error;
    // The GPU failed during inference: continue on the CPU and report the fallback.
    await release(engine);
    enginePromise=loadTextToSpeech(path.join(modelDir,'onnx'),false,workerData?.threads??2);
    engine=await enginePromise;engine.requestedBackend='dml';engine.fallback='gpu_inference_failed';
    parentPort?.postMessage({state:'ready',...metadata(engine)});
    output=await engine.call(input.text,'ro',styles.get(input.voice),count,input.rate);
  }
  const {wav,duration}=output;
  return encodeWav(wav,engine.sampleRate,duration[0]);
}
const ready=prepare();
ready.then(engine=>parentPort.postMessage({state:'ready',...metadata(engine)}))
  .catch(error=>parentPort.postMessage({fatal:'speech_model_failed',details:String(error?.message??error).slice(0,1200)}));
let chain=Promise.resolve(),closing=false;
const cancelled=new Set();
parentPort.on('message',job=>{
  if(job.shutdown){
    if(closing)return;closing=true;
    chain.catch(()=>{}).then(async()=>{try{await release(await enginePromise)}catch{}parentPort.close()});
    return;
  }
  if(job.cancel){cancelled.add(job.cancel);return}
  if(closing)return;
  chain=chain.catch(()=>{}).then(async()=>{
    if(closing||cancelled.delete(job.id))return;
    try{
      await ready;if(closing||cancelled.delete(job.id))return;
      parentPort.postMessage({state:'generating'});
      const audio=await synthesize(job.text,job.voice,job.rate,job.steps);
      if(!closing&&!cancelled.delete(job.id))parentPort.postMessage({id:job.id,audio});
      if(!closing)parentPort.postMessage({state:'ready'});
    }catch(error){if(!closing){parentPort.postMessage({id:job.id,error:error.message==='speech_empty'?'speech_empty':'speech_failed'});parentPort.postMessage({state:'ready'})}}
  });
});
