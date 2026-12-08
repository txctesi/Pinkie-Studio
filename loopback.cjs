const {execFile,spawn}=require('node:child_process')
const {promisify}=require('node:util')
const {join}=require('node:path')
const {randomUUID}=require('node:crypto')

const executable=join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
const script=join(__dirname,'audio','loopback.ps1')
const args=['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script]
const children=new Map()

async function list(){
  if(process.platform!=='win32')return []
  const {stdout}=await promisify(execFile)(executable,args,{timeout:12000,windowsHide:true,encoding:'utf8'})
  return JSON.parse(stdout.trim())
}
async function start(endpoint,send){
  if(typeof endpoint!=='string'||!/^\{[\w.]+\}\.\{[a-f0-9-]{36}\}$/i.test(endpoint))throw Error('Select a Windows audio output.')
  if([...children.values()].some(child=>child.endpoint===endpoint))throw Error('This output is already in the mixer.')
  const id=randomUUID()
  const child=spawn(executable,[...args,'-Endpoint',endpoint],{windowsHide:true,stdio:['ignore','pipe','ignore']})
  child.endpoint=endpoint
  children.set(id,child)
  let header=Buffer.alloc(0), format, remainder=Buffer.alloc(0), ready=false
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{stop(id);reject(Error('WASAPI capture timed out.'))},15000)
    function fail(message){
      clearTimeout(timer)
      if(!ready)reject(Error(message))
      else send('loopback-exit',{id,message})
    }
    child.once('error',()=>fail('Captura WASAPI nu a putut porni.'))
    child.once('close',()=>{
      if(children.get(id)!==child)return
      children.delete(id)
      fail('Audio output capture stopped.')
    })
    child.stdout.on('data',chunk=>{
      if(!format){
        header=Buffer.concat([header,chunk])
        const newline=header.indexOf(10)
        if(newline<0&&header.length<128)return
        const fields=header.subarray(0,newline).toString().match(/^(\d+),(\d+),(16|24|32),([01])$/)
        if(!fields){stop(id);fail('Format WASAPI invalid.');return}
        const [rate,channels,bits,ieee]=fields.slice(1).map(Number)
        if(rate<8000||rate>384000||channels<1||channels>32||(ieee&&bits!==32)){
          stop(id);fail('Format WASAPI nesuportat.');return
        }
        format={rate,channels,bits,ieee}
        chunk=header.subarray(newline+1)
        header=null
        ready=true
        clearTimeout(timer)
        resolve({id,...format})
        child.stdout.pause()
        remainder=chunk
        return
      }
      const block=format.channels*format.bits/8
      const bytes=Buffer.concat([remainder,chunk])
      const end=bytes.length-bytes.length%block
      remainder=bytes.subarray(end)
      if(end)send('loopback-data',{id,data:bytes.subarray(0,end)})
    })
  })
}
function stop(id){
  const child=children.get(id)
  if(!child)return
  children.delete(id)
  child.kill()
}
function resume(id){children.get(id)?.stdout.resume()}
function stopAll(){for(const id of children.keys())stop(id)}
module.exports={list,start,stop,resume,stopAll}
