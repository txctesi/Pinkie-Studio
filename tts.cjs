'use strict'
// Text to speech for the live chat: Supertonic 3 (local neural voices, DirectML GPU or CPU).
// Models: an installed Pinkie LIVE copy is reused; otherwise they are downloaded once into userData.
const {Worker}=require('node:worker_threads')
const fs=require('node:fs')
const path=require('node:path')
const {Readable}=require('node:stream')
const {pipeline}=require('node:stream/promises')

const REQUIRED=['onnx/duration_predictor.onnx','onnx/text_encoder.onnx','onnx/vector_estimator.onnx','onnx/vocoder.onnx','onnx/tts.json','onnx/unicode_indexer.json']
const VOICES=['F1','F2','F3','F4','F5','M1','M2','M3','M4','M5']
// Supertone dissolved in 2026; the official repository may disappear, so verbatim mirrors follow it.
const SOURCES=[
  'https://huggingface.co/Supertone/supertonic-3/resolve/main/',
  'https://huggingface.co/lnkiai/supertonic-3-mirror/resolve/main/',
  'https://huggingface.co/jiangzhuo9357/supertonic-3/resolve/main/'
]

function complete(dir){
  try{
    for(const file of REQUIRED){const stat=fs.statSync(path.join(dir,file));if(!stat.isFile()||!stat.size)return false}
    return fs.readdirSync(path.join(dir,'voice_styles')).some(file=>/^[FM][1-5]\.json$/i.test(file))
  }catch{return false}
}

function createTTS({userData,send,fetch}){
  const own=path.join(userData,'supertonic3')
  const env=process.env
  const candidates=[own,
    env.LOCALAPPDATA&&path.join(env.LOCALAPPDATA,'Programs','Pinkie LIVE','resources','supertonic3'),
    env.ProgramFiles&&path.join(env.ProgramFiles,'Pinkie LIVE','resources','supertonic3'),
    env['ProgramFiles(x86)']&&path.join(env['ProgramFiles(x86)'],'Pinkie LIVE','resources','supertonic3')
  ].filter(Boolean)
  let worker=null, workerKey='', state={state:'idle'}, nextId=1, downloading=null
  const pending=new Map()

  function setState(next){state={...state,...next};send('tts-state',state)}
  function modelDir(){return candidates.find(complete)||null}

  async function download(){
    if(modelDir())return modelDir()
    downloading ??= (async()=>{
      const files=[...REQUIRED,...VOICES.map(voice=>'voice_styles/'+voice+'.json')]
      let done=0
      for(const file of files){
        const target=path.join(own,file)
        if(fs.existsSync(target)&&fs.statSync(target).size){done++;continue}
        fs.mkdirSync(path.dirname(target),{recursive:true})
        let ok=false, lastError=null
        for(const base of SOURCES){
          try{
            setState({state:'downloading',progress:Math.round(done/files.length*100),file})
            const response=await fetch(base+file)
            if(!response.ok||!response.body)throw Error('HTTP '+response.status)
            const expected=Number(response.headers.get('content-length'))||0
            await pipeline(Readable.fromWeb(response.body),fs.createWriteStream(target+'.part'))
            const size=fs.statSync(target+'.part').size
            if(!size||(expected&&size!==expected))throw Error('incomplete download')
            fs.renameSync(target+'.part',target)
            ok=true;break
          }catch(error){lastError=error;try{fs.rmSync(target+'.part',{force:true})}catch{}}
        }
        if(!ok)throw Error('Could not download '+file+' ('+(lastError?.message||'error')+').')
        done++
      }
      if(!complete(own))throw Error('The Supertonic 3 model is incomplete.')
      return own
    })().finally(()=>{downloading=null})
    return downloading
  }

  function stopWorker(){
    const current=worker
    worker=null;workerKey=''
    for(const job of pending.values())job.reject(Error('speech_stopped'))
    pending.clear()
    if(current){current.postMessage({shutdown:true});setTimeout(()=>current.terminate().catch(()=>{}),4000)}
  }

  async function ensure(options){
    const dir=modelDir()||await download()
    const backend=options.backend==='cpu'?'cpu':'dml'
    const threads=[1,2,4].includes(Number(options.threads))?Number(options.threads):2
    const deviceId=Math.max(0,Math.min(15,Math.trunc(Number(options.deviceId)||0)))
    const key=[dir,backend,threads,deviceId].join('|')
    if(worker&&workerKey===key)return worker
    stopWorker()
    setState({state:'loading',backend,fallback:null,error:null,progress:null,file:null})
    const next=new Worker(path.join(__dirname,'tts','worker.mjs'),{workerData:{modelDir:dir,backend,threads,deviceId}})
    worker=next;workerKey=key
    next.on('message',message=>{
      if(worker!==next)return
      if(message.fatal){setState({state:'error',error:message.details||message.fatal});stopWorker();return}
      if(message.state)setState({state:message.state==='generating'?'speaking':'ready',...(message.backend?{backend:message.backend,fallback:message.fallback||null}:{})})
      if(message.id){
        const job=pending.get(message.id)
        if(!job)return
        pending.delete(message.id)
        if(message.error)job.reject(Error(message.error))
        else job.resolve(Buffer.from(message.audio))
      }
    })
    next.on('error',error=>{if(worker===next){setState({state:'error',error:String(error?.message||error).slice(0,400)});stopWorker()}})
    next.on('exit',()=>{if(worker===next){worker=null;workerKey=''}})
    return next
  }

  return {
    status(){return {...state,models:modelDir()}},
    download,
    async speak(options={}){
      const current=await ensure(options)
      const id=nextId++
      return new Promise((resolve,reject)=>{
        pending.set(id,{resolve,reject})
        current.postMessage({id,text:String(options.text||''),voice:VOICES.includes(options.voice)?options.voice:'F2',rate:Number(options.rate)||1.05,steps:Number(options.steps)||4})
      })
    },
    cancelAll(){if(!worker)return;for(const [id,job] of pending){worker.postMessage({cancel:id});job.reject(Error('speech_cancelled'))}pending.clear()},
    stop:stopWorker
  }
}
module.exports={createTTS}
