// Windows default input / output volume, mute and level (Windows Volume Mixer), through NAudio.
const {spawn}=require('node:child_process')
const {join}=require('node:path')

const executable=join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
const script=join(__dirname,'audio','volume.ps1')

function createVolume(send){
  let child=null, buffer='', timer=null, running=false, failures=0
  function start(){
    if(process.platform!=='win32'||child||!running)return
    child=spawn(executable,['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script],{windowsHide:true,stdio:['pipe','pipe','ignore']})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',chunk=>{
      buffer+=chunk
      let index
      while((index=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,index).trim()
        buffer=buffer.slice(index+1)
        if(!line)continue
        try{send('windows-volume',JSON.parse(line));failures=0}catch{}
      }
    })
    child.stdin.on('error',()=>{})
    child.once('exit',()=>{
      child=null;buffer=''
      failures++
      if(running)timer=setTimeout(start,Math.min(30000,2000*failures))
    })
  }
  return {
    start(){running=true;start()},
    stop(){running=false;clearTimeout(timer);if(child){const old=child;child=null;old.kill()}},
    set(flow,kind,value){
      if(!child||!['render','capture'].includes(flow)||!['volume','mute'].includes(kind))return false
      const number=kind==='mute'?(value?1:0):Math.max(0,Math.min(1,Number(value)||0))
      child.stdin.write(flow+' '+kind+' '+(kind==='mute'?number:number.toFixed(3))+'\n')
      return true
    }
  }
}
module.exports={createVolume}
