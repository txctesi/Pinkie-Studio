const $=id=>document.getElementById(id)
const api=window.studio
const logError=message=>{void api['log-error'](String(message)).catch(error=>console.error('Could not write error log:',error.message))}
const platforms=['YouTube','Twitch','TikTok','Kick']
// Every platform connects an account. TikTok has no API for the stream key: it is pasted (Stream key).
const keyPlatforms=new Set(['TikTok'])
const scenes=[{name:'Studio',layers:[]}]
const queue=[], channels=[], overlays=new Map(), outputs=new Map()
let currentScene=0, audio, master, program, monitor, monitorBus, cue, settings={}, mixerTimer
const decks=[]
const hardwareBuses=new Map()
let outputDevices=[]
let dynamicsModule
function newDynamics(){
  return {enabled:false,ceiling:-1,output:0,drive:0,agc:{enabled:false,target:-20,gate:-48,boost:12},bands:Array.from({length:5},()=>({
    mode:'compressor',compressor:{threshold:-18,ratio:3,attack:24,release:350,gain:0},
    expander:{threshold:-48,ratio:2,attack:20,release:250,gain:0},
    limiter:{threshold:-3,ratio:20,attack:1,release:100,gain:0}
  }))}
}
const dynamicsModes=['compressor','expander','limiter']
function stageEnabled(band,mode){return band[mode].enabled??band.mode===mode}
function publishDynamics(stage){
  stage.node?.port.postMessage({...stage.settings,bands:stage.settings.bands.map(band=>({
    gain:band.gain??band[band.mode]?.gain??0,
    stages:dynamicsModes.filter(mode=>stageEnabled(band,mode)).map(mode=>({...band[mode],mode}))
  }))})
}
async function enableDynamics(stage){
  if(!stage.settings.enabled&&!stage.settings.agc?.enabled){publishDynamics(stage);return}
  if(!stage.node){
    if(!stage.loading)stage.loading=(async()=>{
      dynamicsModule??=audio.audioWorklet.addModule('studio://local/dynamics-worklet.js').catch(error=>{dynamicsModule=null;throw error})
      await dynamicsModule
      const node=new AudioWorkletNode(audio,'five-band-dynamics',{outputChannelCount:[2]})
      node.port.onmessage=({data})=>{stage.meter=data;if(processingStage===stage)updateProcessingMeters()}
      if(stage.disposed){node.port.close();return}
      stage.input.disconnect(stage.output)
      stage.input.connect(node).connect(stage.output)
      stage.node=node
    })().finally(()=>{stage.loading=null})
    await stage.loading
  }
  publishDynamics(stage)
}
function bind(element,callback){
  element.onclick=async()=>{
    element.disabled=true
    try{
      await callback()
      if(element.hasAttribute('data-source-action'))$('source-dialog').close()
    }catch(error){
      logError(error.message)
      if(element.hasAttribute('data-source-action'))$('source-status').textContent=error.message
    }finally{element.disabled=false}
  }
}
function button(parent,label,callback){
  const element=document.createElement('button')
  element.type='button'
  element.textContent=label
  parent.append(element)
  bind(element,callback)
  return element
}
function row(parent,name){
  const element=document.createElement('div'),title=document.createElement('strong')
  element.className='row'
  title.textContent=name
  element.append(title)
  parent.append(element)
  return element
}
function slider(parent,name,min,max,step,value,change){
  const label=document.createElement('label'), input=document.createElement('input')
  input.type='range'
  Object.assign(input,{min,max,step,value})
  input.oninput=()=>change(Number(input.value))
  label.append(name,input)
  parent.append(label)
  return input
}
// The audio engine renders straight to this device (AudioContext sink). Channels routed to the same
// device bypass the MediaStream path, which glitches while its clock settles.
var engineOutput=''
try{engineOutput=localStorage.getItem('pinkie-engine-output')||''}catch{}
async function setEngineOutput(id){
  await audioGraph()
  if(typeof audio.setSinkId!=='function')throw Error('This version of the audio engine cannot choose its output device.')
  await audio.setSinkId(id||'')
  audio.engineSink=id||''
  engineOutput=id||''
  try{localStorage.setItem('pinkie-engine-output',engineOutput)}catch{}
  // Re-route channels so they take (or leave) the direct path.
  const routed=channels.filter(item=>item.hardware).map(item=>[item,item.hardware.id])
  for(const [item] of routed)releaseHardware(item)
  for(const [item,device] of routed)await routeOutput(item,device)
  connectEncoderSource()
}
async function renderEngineOutput(){
  const select=$('engine-output')
  let devices=[]
  try{devices=(await navigator.mediaDevices.enumerateDevices()).filter(device=>device.kind==='audiooutput'&&device.deviceId!=='default'&&device.deviceId!=='communications')}catch{}
  select.replaceChildren(new Option('Windows default',''),...devices.map(device=>new Option(device.label||'Output '+device.deviceId.slice(0,6),device.deviceId)))
  if(engineOutput&&!devices.some(device=>device.deviceId===engineOutput))select.append(new Option('Saved output (not connected)',engineOutput))
  select.value=engineOutput
}
async function audioGraph(resume=true){
  if(!audio){
    audio=new AudioContext({sampleRate:48000,latencyHint:'interactive'})
    audio.engineSink=''
    if(engineOutput&&typeof audio.setSinkId==='function'){
      try{await audio.setSinkId(engineOutput);audio.engineSink=engineOutput}
      catch(error){logError('Engine output unavailable, using the Windows default: '+error.message)}
    }
    master=audio.createDynamicsCompressor()
    master.threshold.value=-3
    master.knee.value=0
    master.ratio.value=20
    master.attack.value=.001
    master.release.value=.07
    program=audio.createMediaStreamDestination()
    master.connect(program)
    const pfl=audio.createMediaStreamDestination()
    monitor=new Audio()
    cue=new Audio()
    monitorBus=audio.createMediaStreamDestination()
    master.connect(monitorBus)
    monitorBus.individual=false
    monitor.srcObject=monitorBus.stream
    cue.srcObject=pfl.stream
    cue.bus=pfl
    mixerTimer=setInterval(updateMixerLevels,25)
  }
  if(resume)await audio.resume()
}
async function channel(name,source,owner=null,role='source'){
  const input=audio.createGain(), trim=audio.createGain(), gain=audio.createGain()
  const meter=audio.createAnalyser(), route=audio.createGain(), duck=audio.createGain(), pfl=audio.createGain()
  meter.fftSize=512
  pfl.gain.value=0
  source.connect(input).connect(trim).connect(gain)
  source.connect(pfl).connect(cue.bus)
  gain.connect(meter).connect(route).connect(duck).connect(master)
  const item={name,source,trim,gain,meter,route,duck,pfl,owner,role,samples:new Float32Array(meter.fftSize),attenuation:1}
  item.processing={input,output:trim,settings:newDynamics()}
  channels.push(item)
  updateRoutes()
  renderMixer()
  return item
}
function updateRoutes(){
  for(const item of channels)item.route.gain.value=(!item.owner||scenes[currentScene].layers.includes(item.owner))&&!item.muted?1:0
}
function releaseHardware(item){
  const bus=item.hardware
  if(!bus)return
  item.duck.disconnect(bus.mix)
  bus.users.delete(item)
  item.hardware=null
  if(!bus.users.size&&!bus.pending)closeBus(bus)
}
function closeBus(bus){
  hardwareBuses.delete(bus.id)
  if(bus.direct){try{bus.mix.disconnect()}catch{}return}
  bus.player.pause()
  bus.player.srcObject=null
  bus.destination.stream.getTracks().forEach(track=>track.stop())
}
async function routeOutput(item,id){
  if(item.hardware?.id===id||(!id&&!item.hardware))return
  if(!id){
    releaseHardware(item)
    item.duck.connect(master)
    return
  }
  let bus=hardwareBuses.get(id)
  if(!bus&&id===audio.engineSink){
    // The engine itself renders on this device: connect straight to it (no stream, no second clock).
    const mix=audio.createGain()
    mix.connect(audio.destination)
    bus={id,mix,direct:true,users:new Set(),pending:0,ready:Promise.resolve()}
    hardwareBuses.set(id,bus)
  }
  if(!bus){
    const destination=audio.createMediaStreamDestination()
    // One mix node per output device: the encoders can take their audio from here.
    const mix=audio.createGain()
    mix.connect(destination)
    const player=new Audio()
    player.srcObject=destination.stream
    bus={id,destination,mix,player,users:new Set(),pending:0}
    bus.ready=(async()=>{await player.setSinkId(id);await player.play()})()
    hardwareBuses.set(id,bus)
  }
  bus.pending++
  try{
    await bus.ready
    if(!channels.includes(item))return
    if(item.hardware)releaseHardware(item)
    else try{item.duck.disconnect(master)}catch{}
    item.duck.connect(bus.mix)
    item.hardware=bus
    bus.users.add(item)
    connectEncoderSource()
  }finally{
    bus.pending--
    if(!bus.users.size&&!bus.pending)closeBus(bus)
  }
}
function outputPicker(parent,name,getChannel,savedOutput=''){
  const select=document.createElement('select')
  select.className='channel-output'
  select.setAttribute('aria-label','Exit '+name)
  const item=getChannel()
  const selected=item?.outputId||item?.hardware?.id||savedOutput
  select.replaceChildren(new Option('Program', ''),
    ...outputDevices.map(({deviceId,label})=>new Option(label,deviceId)))
  if(selected&&!outputDevices.some(device=>device.deviceId===selected))select.add(new Option('Selected output',selected))
  select.value=selected
  select.onchange=async()=>{
    const value=select.value
    select.disabled=true
    try{const channel=await getChannel(true);await routeOutput(channel,value);channel.outputId=value;saveWorkspace()}
    catch(error){logError(error.message)}
    finally{renderMixer();refreshDeckOutputs()}
  }
  parent.append(select)
}
function updateMonitor(){
  const selected=channels.filter(item=>item.monitored)
  if(Boolean(selected.length)!==monitorBus.individual){
    monitorBus.individual=Boolean(selected.length)
    if(selected.length)master.disconnect(monitorBus)
    else master.connect(monitorBus)
  }
}
function setChannelMonitor(item,enabled){
  if(Boolean(item.monitored)===enabled)return
  if(enabled)item.duck.connect(monitorBus)
  else item.duck.disconnect(monitorBus)
  item.monitored=enabled
  updateMonitor()
}
function removeChannel(item){
  if(!item)return
  item.source.disconnect()
  item.pfl.disconnect()
  item.processing.disposed=true
  item.processing.input.disconnect()
  item.processing.node?.disconnect()
  item.processing.node?.port.close()
  item.route.disconnect()
  setChannelMonitor(item,false)
  releaseHardware(item)
  item.duck.disconnect()
  channels.splice(channels.indexOf(item),1)
  saveWorkspace()
  renderMixer()
}
let sideUntil=0
function updateMixerLevels(){
  const time=audio.currentTime
  for(const item of channels){
    item.meter.getFloatTimeDomainData(item.samples)
    let peak=0
    for(const sample of item.samples)peak=Math.max(peak,Math.abs(sample))
    const db=20*Math.log10(peak||.00001)
    if(item.indicator)item.indicator.value=Math.max(0,db+60)
    if(!item.route.gain.value||db < -38)continue
    if(item.ducker)sideUntil=time+.24
  }
  for(const item of channels){
    const side=item.role==='music'&&time<sideUntil
    const target=side?Math.pow(10,-18/20):1
    if(item.attenuation!==target){
      item.attenuation=target
      item.duck.gain.setTargetAtTime(target,time,target===1?.16:.025)
      item.card?.classList.toggle('ducked',target!==1)
    }
  }
}
const mixerIcons={
  speaker:muted=>'<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" stroke-width="1.5"/>'+
    (muted?'<path d="M16 9l5 6M21 9l-5 6"/>':'<path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/>')+'</svg>',
  headphones:'<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3" y="14" width="4.5" height="7" rx="1.5" fill="currentColor"/><rect x="16.5" y="14" width="4.5" height="7" rx="1.5" fill="currentColor"/></svg>',
  ducker:'<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 17c2-3 4 3 6 0s4 3 6 0 4 3 6 0"/><path d="M12 3v8M8.5 7.5L12 11l3.5-3.5"/></svg>'
}
function renderMixer(){
  $('mixer').replaceChildren()
  const ordered=[...decks.map(deck=>deck.channel).filter(Boolean),...channels.filter(item=>item.role!=='music')]
  for(const item of ordered){
    const box=row($('mixer'),item.name)
    item.card=box
    box.classList.add('channel-strip')
    box.classList.toggle('ducked',item.attenuation!==1)
    const badge=document.createElement('small')
    badge.className='channel-role'
    badge.textContent={mic:'MIC',music:'DECK',loopback:'OUT',input:'LINE',fx:'FX'}[item.role]||'SRC'
    box.prepend(badge)
    const meter=document.createElement('meter')
    meter.max=60
    item.indicator=meter
    box.append(meter)
    const level=slider(box,'',0,1.5,.01,item.gain.gain.value,value=>{
      item.gain.gain.value=value
      readout.textContent=levelText()
      saveWorkspace()
    })
    level.setAttribute('aria-label','Level '+item.name)
    const readout=document.createElement('output')
    const levelText=()=>item.gain.gain.value?Math.round(20*Math.log10(item.gain.gain.value))+' dB':'−∞ dB'
    readout.textContent=levelText()
    level.parentNode.append(readout)
    const actions=document.createElement('div')
    actions.className='channel-actions'
    box.append(actions)
    outputPicker(box,item.name,()=>item)
    // Icon toggles; the label stays in title/aria-label.
    function toggle(name,icon,active,change){
      const control=button(actions,'',()=>{const next=control.getAttribute('aria-pressed')!=='true';change(next);saveWorkspace();control.setAttribute('aria-pressed',String(next));paint()})
      control.classList.add('strip-icon')
      control.title=name
      control.setAttribute('aria-label',name+' '+item.name)
      control.setAttribute('aria-pressed',String(Boolean(active)))
      const paint=()=>{control.innerHTML=typeof icon==='function'?icon(control.getAttribute('aria-pressed')==='true'):icon}
      paint()
    }
    toggle('Mute',mixerIcons.speaker,item.muted,value=>{item.muted=value;updateRoutes()})
    const processing=button(actions,'AGC',()=>openProcessing(item.processing,item.name))
    processing.classList.add('strip-text')
    processing.title='AGC and five-band processing'
    processing.setAttribute('aria-pressed',String(item.processing.settings.enabled||item.processing.settings.agc.enabled))
    toggle('Monitor',mixerIcons.headphones,item.monitored,value=>setChannelMonitor(item,value))
    // PFL has no button any more: make sure no channel stays stuck on Cue.
    item.pfl.gain.value=0
    if(['input','loopback','fx'].includes(item.role))toggle('Ducker: lowers the music decks while this source is active',mixerIcons.ducker,item.ducker,value=>item.ducker=value)
    if(item.stream&&!item.owner)button(actions,'×',()=>{
      item.stream.getTracks().forEach(track=>track.stop())
      removeChannel(item)
    }).setAttribute('aria-label','Remove '+item.name)
    if(item.loopback)button(actions,'×',()=>removeLoopback(item.loopback)).setAttribute('aria-label','Remove '+item.name)
  }
}

const loopbacks=new Map()
async function refreshOutputs(){
  const endpoints=await api['loopback-list']()
  const select=$('loopback-device')
  const selected=select.value
  select.replaceChildren(new Option('Choose an audio output',''),...endpoints.map(({id,label})=>new Option(label,id)))
  if(endpoints.some(item=>item.id===selected))select.value=selected
}
async function removeLoopback(id){
  const capture=loopbacks.get(id)
  if(!capture)return
  loopbacks.delete(id)
  for(const node of capture.scheduled){node.stop();node.disconnect()}
  capture.player?.disconnect()
  removeChannel(capture.item)
  await api['loopback-stop'](id)
}
async function addLoopback(endpoint,name,mix,restore=false){
  if(!endpoint)throw Error('Choose an audio output.')
  await audioGraph(!restore)
  const format=await api['loopback-start'](endpoint)
  try{
    const source=audio.createGain()
    const item=await channel(name,source,null,'loopback')
    item.loopback=format.id
    item.descriptor={kind:'output',endpoint,name}
    const capture={...format,source,item,nextTime:0,scheduled:new Set()}
    // Same-rate captures go through the audio-thread jitter buffer (robust when the window is minimised).
    if(format.rate===audio.sampleRate&&format.channels>=1){
      await pcmWorklet()
      capture.player=new AudioWorkletNode(audio,'pcm-player',{numberOfInputs:0,numberOfOutputs:1,outputChannelCount:[2],processorOptions:{target:.2,max:.8}})
      capture.player.connect(source)
    }
    loopbacks.set(format.id,capture)
    renderMixer()
    await api['loopback-ready'](format.id)
    await restoreMix(item,mix)
    saveWorkspace()
  }catch(error){
    if(loopbacks.has(format.id))await removeLoopback(format.id)
    else await api['loopback-stop'](format.id)
    throw error
  }
}
bind($('loopback-add'),()=>addLoopback($('loopback-device').value,$('loopback-device').selectedOptions[0]?.text))
api.onLoopback(({id,data})=>{
  const capture=loopbacks.get(id)
  if(!capture||audio.state!=='running')return
  const {rate,channels,bits,ieee}=capture
  const bytes=new Uint8Array(data)
  const stride=bits/8, frames=bytes.length/(stride*channels)
  if(capture.player&&frames){
    const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength), out=new Float32Array(frames*2)
    const read=offset=>ieee?view.getFloat32(offset,true):bits===16?view.getInt16(offset,true)/32768:bits===24?((view.getUint16(offset,true)|(view.getInt8(offset+2)<<16)))/8388608:view.getInt32(offset,true)/2147483648
    for(let i=0;i<frames;i++){
      const base=i*channels*stride
      out[i*2]=read(base)
      out[i*2+1]=channels>1?read(base+stride):out[i*2]
    }
    capture.player.port.postMessage(out,[out.buffer])
    return
  }
  if(!frames||capture.nextTime>audio.currentTime+.2)return
  const view=new DataView(bytes.buffer)
  const buffer=audio.createBuffer(channels,frames,rate)
  for(let channelIndex=0;channelIndex<channels;channelIndex++){
    const output=buffer.getChannelData(channelIndex)
    for(let i=0;i<frames;i++){
      const offset=(i*channels+channelIndex)*stride
      if(ieee)output[i]=view.getFloat32(offset,true)
      else if(bits===16)output[i]=view.getInt16(offset,true)/32768
      else if(bits===24)output[i]=((view.getUint16(offset,true)|(view.getInt8(offset+2)<<16)))/8388608
      else output[i]=view.getInt32(offset,true)/2147483648
    }
  }
  const node=audio.createBufferSource()
  node.buffer=buffer
  node.connect(capture.source)
  node.onended=()=>{capture.scheduled.delete(node);node.disconnect()}
  capture.scheduled.add(node)
  const start=capture.nextTime>audio.currentTime?capture.nextTime:audio.currentTime+.04
  node.start(start)
  capture.nextTime=start+buffer.duration
})
api.onLoopbackExit(({id,message})=>{void removeLoopback(id);logError(message)})
bind($('mixer-input'),()=>openSource('input'))
bind($('mixer-output'),()=>openSource('output'))
function setDevices(select,items,fallback){
  const old=select.value
  select.replaceChildren(new Option(fallback,''),...items.filter(x=>x.deviceId).map((x,i)=>new Option(x.label||fallback+' '+(i+1),x.deviceId)))
  if([...select.options].some(x=>x.value===old))select.value=old
}
async function devices(){
  const all=await navigator.mediaDevices.enumerateDevices()
  setDevices($('camera'),all.filter(x=>x.kind==='videoinput'),'Default camera')
  setDevices($('mic'),all.filter(x=>x.kind==='audioinput'),'Default input')
  outputDevices=all.filter(x=>x.kind==='audiooutput'&&x.deviceId&&x.deviceId!=='default'&&x.deviceId!=='communications')
    .map((x,i)=>({deviceId:x.deviceId,label:x.label||'Audio output '+(i+1)}))
  renderMixer()
  refreshDeckOutputs()
  for(const id of ['monitor','cue']){
    setDevices($(id),all.filter(x=>x.kind==='audiooutput'),'Default output')
    if([...$(id).options].some(option=>option.value===savedOutputs[id]))$(id).value=savedOutputs[id]
  }
}
function device(id){return $(id).value?{deviceId:{exact:$(id).value}}:{}}
bind($('devices'),()=>Promise.all([devices(),refreshOutputs()]))
navigator.mediaDevices.addEventListener('devicechange',()=>{void devices().catch(error=>logError(error.message))})
async function addAudioInput(deviceId,role,mix,restore=false){

  await audioGraph(!restore)
  const stream=await navigator.mediaDevices.getUserMedia({audio:{...(deviceId?{deviceId:{exact:deviceId}}:{}),echoCancellation:false,autoGainControl:false,noiseSuppression:false}})
  const input=await channel(stream.getAudioTracks()[0].label,audio.createMediaStreamSource(stream),null,role)
  input.stream=stream
  input.descriptor={kind:'input',deviceId,role}
  await restoreMix(input,mix)
  await devices()
  saveWorkspace()
}
bind($('mic-add'),()=>addAudioInput($('mic').value,$('input-role').value))
for(const id of ['monitor','cue']){
  $(id).onchange=async()=>{
    try{await audioGraph();await (id==='monitor'?monitor:cue).setSinkId($(id).value);savedOutputs[id]=$(id).value;saveWorkspace()}
    catch(error){logError(error.message)}
  }
  bind($(id+'-toggle'),async()=>{
    await audioGraph()
    const element=id==='monitor'?monitor:cue
    if(!element.paused){element.pause();return}
    await element.setSinkId($(id).value)
    await element.play()
  })
}
function layer(name,element,extra={}){
  const item={name,element,x:0,y:0,w:100,h:100,...extra}
  scenes[currentScene].layers.push(item)
  renderLayers()
  saveWorkspace()
  return item
}
// Sources list (like XSplit): front-most source on top, eye to show/hide, drag to change the order,
// small red x to remove, right-click (or double-click) for the source settings window.
const ICON_EYE='<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>'
const ICON_EYE_OFF='<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 3l18 18"/><path d="M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.9 8.4 2 12 2 12s3.6 7 10 7a9.6 9.6 0 0 0 4.4-1.1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>'
const ICON_COG='<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>'
let draggedLayer=null
async function removeLayer(item){
  const layers=scenes[currentScene].layers
  if(!layers.includes(item))return
  layers.splice(layers.indexOf(item),1)
  if(selectedLayer===item)selectedLayer=null
  if(sourceSettingsItem===item)closeSourceSettings()
  saveWorkspace()
  if(copiedLayer===item)copiedLayer=null
  if(sharedElsewhere(item)){renderLayers();return}
  if(item.descriptor?.kind==='game')stopGameLayer(item)
  item.stream?.getTracks().forEach(track=>track.stop())
  if(item.element instanceof HTMLMediaElement){item.element.pause();item.element.removeAttribute('src');item.element.srcObject=null}
  removeChannel(item.channel)
  if(item.overlay){overlays.delete(item.overlay);await api['overlay-stop'](item.overlay)}
  if(item.url)await api.release(item.url)
  renderLayers()
}
function renderLayers(){
  $('layers').replaceChildren()
  const layers=scenes[currentScene].layers
  // The list shows the front-most source first; the draw order (array) is back to front.
  for(const item of [...layers].reverse()){
    const box=document.createElement('div')
    box.className='source-row'
    box.layerItem=item
    box.classList.toggle('selected',item===selectedLayer)
    box.classList.toggle('is-hidden',Boolean(item.hidden))
    box.draggable=true
    box.title='Click: select on the preview · drag up/down: change the order · right-click or double-click: settings'
    const eye=document.createElement('button')
    eye.type='button'
    eye.className='source-eye'
    eye.innerHTML=item.hidden?ICON_EYE_OFF:ICON_EYE
    eye.title=item.hidden?'Hidden: click to show':'Visible: click to hide'
    eye.setAttribute('aria-pressed',String(!item.hidden))
    eye.setAttribute('aria-label',(item.hidden?'Show ':'Hide ')+item.name)
    eye.onclick=event=>{event.stopPropagation();item.hidden=!item.hidden;renderLayers();saveWorkspace()}
    const text=document.createElement('div')
    text.className='source-text'
    const name=document.createElement('strong')
    name.textContent=item.name
    text.append(name)
    if(item.descriptor?.kind==='game'&&item.game){
      const status=document.createElement('small')
      status.className='game-status'
      status.textContent=gameStatus(item)
      text.append(status)
    }
    const remove=document.createElement('button')
    remove.type='button'
    remove.className='source-remove'
    remove.textContent='×'
    remove.title='Remove '+item.name
    remove.setAttribute('aria-label','Remove '+item.name)
    remove.onclick=event=>{event.stopPropagation();void removeLayer(item)}
    box.append(eye,text)
    if(item.locked){
      const lock=document.createElement('span')
      lock.className='source-lock'
      lock.title='Position locked (right-click → Unlock position)'
      lock.innerHTML=menuIcon('lock')
      box.append(lock)
    }
    if(!item.element&&item.descriptor?.kind!=='game'){
      const reconnect=button(box,'Reconnect',async()=>{await restoreLayer(item,true);renderLayers()})
      reconnect.className='source-reconnect'
    }
    box.append(remove)
    box.addEventListener('click',event=>{if(event.target.closest('button'))return;selectLayer(selectedLayer===item?null:item)})
    box.addEventListener('dblclick',event=>{if(event.target.closest('button'))return;openSourceSettings(item)})
    box.addEventListener('contextmenu',event=>{
      event.preventDefault();selectLayer(item)
      if(event.ctrlKey)openSourceSettings(item)
      else showSourceMenu(item,event.clientX,event.clientY)
    })
    box.ondragstart=event=>{draggedLayer=item;event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('text/plain',item.name);box.classList.add('dragging')}
    box.ondragend=()=>{draggedLayer=null;for(const other of $('layers').children)other.classList.remove('dragging','drop-before','drop-after')}
    box.ondragover=event=>{
      if(!draggedLayer||draggedLayer===item)return
      event.preventDefault()
      const rect=box.getBoundingClientRect(), after=event.clientY>rect.top+rect.height/2
      box.classList.toggle('drop-before',!after)
      box.classList.toggle('drop-after',after)
    }
    box.ondragleave=()=>box.classList.remove('drop-before','drop-after')
    box.ondrop=event=>{
      event.preventDefault()
      box.classList.remove('drop-before','drop-after')
      if(!draggedLayer||draggedLayer===item)return
      const rect=box.getBoundingClientRect(), below=event.clientY>rect.top+rect.height/2
      // Visual list is reversed: dropping below a row puts the source behind it.
      layers.splice(layers.indexOf(draggedLayer),1)
      const target=layers.indexOf(item)
      layers.splice(below?target:target+1,0,draggedLayer)
      draggedLayer=null
      renderLayers()
      saveWorkspace()
    }
    $('layers').append(box)
  }
  if(sourceSettingsItem&&sourceSettingsOpen())renderSourceSettings()
}
const MENU_ICONS={
  refresh:'<path d="M20 11a8 8 0 0 0-14.7-4.3M4 4v4h4M4 13a8 8 0 0 0 14.7 4.3M20 20v-4h-4"/>',
  rename:'<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>',
  copy:'<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>',
  paste:'<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4h6v3H9z"/>',
  linked:'<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  fit:'<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  reset:'<rect x="4" y="7" width="13" height="13" rx="2"/><path d="M8 7V4h12v12h-3"/>',
  lock:'<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  remove:'<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  settings:null
}
let copiedLayer=null
function menuIcon(name){
  if(name==='settings')return ICON_COG
  return '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'+MENU_ICONS[name]+'</svg>'
}
$('layers').addEventListener('click',event=>{if(event.target===$('layers')&&selectedLayer)selectLayer(null)})
document.addEventListener('keydown',event=>{
  if(event.key!=='Escape'||!selectedLayer||selectionArea!=='source')return
  if(event.target.closest?.('input,textarea,select')||document.querySelector('dialog[open]:modal')||document.querySelector(':popover-open'))return
  selectLayer(null)
})
function showSourceMenu(item,x,y){
  const menu=$('source-context')
  menu.replaceChildren()
  const entries=[
    ['refresh','Refresh','F5',()=>refreshLayer(item)],
    ['rename','Rename','F2',()=>renameLayer(item)],
    ['copy','Copy','Ctrl + C',()=>{copiedLayer=item}],
    ['paste','Paste as new source','Ctrl + Shift + V',()=>pasteLayer(false),!copiedLayer],
    ['linked','Paste as linked source','Ctrl + Alt + V',()=>pasteLayer(true),!copiedLayer||!copiedLayer.element],
    ['fit','Fit to screen','',()=>{if(!item.locked){fitLayer(item);saveWorkspace()}},item.locked],
    ['reset','Restore default','',()=>resetLayer(item),item.locked],
    ['lock',item.locked?'Unlock position':'Lock position','',()=>{item.locked=!item.locked;saveWorkspace();renderLayers()}],
    ['remove','Remove','Del',()=>removeLayer(item)],
    '-',
    ['settings','Settings','Ctrl + Right-click',()=>openSourceSettings(item)]
  ]
  for(const entry of entries){
    if(entry==='-'){const line=document.createElement('hr');menu.append(line);continue}
    const [icon,label,keys,action,disabled]=entry
    const control=document.createElement('button')
    control.type='button'
    control.className='menu-'+icon
    control.disabled=Boolean(disabled)
    control.innerHTML=menuIcon(icon)
    const text=document.createElement('span'), shortcut=document.createElement('kbd')
    text.textContent=label
    shortcut.textContent=keys
    control.append(text,shortcut)
    control.onclick=()=>{menu.hidePopover();void Promise.resolve(action()).catch(error=>logError(error.message))}
    menu.append(control)
  }
  menu.showPopover()
  const width=menu.offsetWidth, height=menu.offsetHeight
  Object.assign(menu.style,{left:Math.max(4,Math.min(x,innerWidth-width-6))+'px',top:Math.max(4,Math.min(y,innerHeight-height-6))+'px'})
}
async function refreshLayer(item){
  const kind=item.descriptor?.kind
  if(kind==='game'){releaseGame(item);renderLayers();await findGame(item);return}
  if(item.overlay){overlays.delete(item.overlay);await api['overlay-stop'](item.overlay).catch(()=>{});item.overlay=null}
  if(kind==='camera'||kind==='display'||kind==='overlay'){
    if(!sharedElsewhere(item)){item.stream?.getTracks().forEach(track=>track.stop())}
    item.stream=null;item.element=null
    await restoreLayer(item,true)
  }else if(item.element instanceof HTMLMediaElement){item.element.currentTime=0;void item.element.play().catch(()=>{})}
  renderLayers()
}
function renameLayer(item){
  const row=[...$('layers').children].find(box=>box.layerItem===item)
  const name=row?.querySelector('strong')
  if(!name)return
  const input=document.createElement('input')
  input.className='source-rename'
  input.value=item.name
  input.maxLength=80
  name.replaceWith(input)
  input.focus();input.select()
  let done=false
  const finish=save=>{
    if(done)return
    done=true
    const value=input.value.trim()
    if(save&&value){item.name=value;saveWorkspace()}
    renderLayers()
  }
  input.onkeydown=event=>{event.stopPropagation();if(event.key==='Enter')finish(true);if(event.key==='Escape')finish(false)}
  input.onblur=()=>finish(true)
  input.onclick=event=>event.stopPropagation()
}
function resetLayer(item){
  Object.assign(item,{x:0,y:0,w:100,h:100,rotation:0})
  delete item.picture
  saveWorkspace()
  renderLayers()
}
function sharedElsewhere(item){
  return Boolean(item.element)&&scenes.some(scene=>scene.layers.some(other=>other!==item&&other.element===item.element))
}
// Paste: a new source (opened again, independent) or a linked one (the same picture, own position).
async function pasteLayer(linked){
  const source=copiedLayer
  if(!source)return
  const copy={name:source.name+(linked?'':' (copy)'),x:source.x,y:source.y,w:source.w,h:source.h,rotation:source.rotation,
    picture:source.picture&&{...source.picture},descriptor:source.descriptor&&JSON.parse(JSON.stringify(source.descriptor))}
  if(linked){
    Object.assign(copy,{element:source.element,stream:source.stream,camera:source.camera,url:source.url,overlay:source.overlay,linked:true})
    scenes[currentScene].layers.push(copy)
  }else{
    scenes[currentScene].layers.push(copy)
    if(copy.descriptor)await restoreLayer(copy,true).catch(error=>logError('Paste: '+error.message))
  }
  selectLayer(copy)
  saveWorkspace()
  renderLayers()
}
// Keyboard: F5 refresh, F2 rename, Ctrl+C copy, Ctrl+Shift+V / Ctrl+Alt+V paste, Del remove.
document.addEventListener('keydown',event=>{
  if(event.target.closest?.('input,textarea,select,[contenteditable]')||document.querySelector('dialog[open]:modal'))return
  if(selectionArea==='track')return
  const item=selectedLayer&&scenes[currentScene].layers.includes(selectedLayer)?selectedLayer:null
  const key=event.key
  if(key==='v'||key==='V'){
    if(event.ctrlKey&&event.shiftKey&&!event.altKey){event.preventDefault();void pasteLayer(false);return}
    if(event.ctrlKey&&event.altKey){event.preventDefault();void pasteLayer(true);return}
  }
  if(!item)return
  if(key==='Delete'&&!event.ctrlKey&&!event.altKey){event.preventDefault();void removeLayer(item);return}
  if(key==='F2'){event.preventDefault();renameLayer(item);return}
  if(key==='F5'){event.preventDefault();void refreshLayer(item);return}
  if((key==='c'||key==='C')&&event.ctrlKey&&!event.shiftKey&&!event.altKey&&!window.getSelection()?.toString()){copiedLayer=item}
})
// ---- Source settings: a floating window per source ----
let sourceSettingsItem=null
function sourceSettingsOpen(){return $('source-settings').matches(':popover-open')}
function closeSourceSettings(){sourceSettingsItem=null;if(sourceSettingsOpen())$('source-settings').hidePopover()}
const RESOLUTIONS=[[3840,2160],[2560,1440],[1920,1080],[1600,900],[1280,720],[960,540],[640,480],[640,360]]
const FRAME_RATES=[24,25,30,50,60]
function openSourceSettings(item){
  sourceSettingsItem=item
  renderSourceSettings()
  const dialog=$('source-settings')
  if(!sourceSettingsOpen()){
    dialog.showPopover()
    const rect=$('layers').getBoundingClientRect()
    const left=Math.max(8,Math.min(innerWidth-dialog.offsetWidth-8,rect.left-dialog.offsetWidth-10))
    Object.assign(dialog.style,{left:left+'px',top:Math.max(60,Math.min(innerHeight-dialog.offsetHeight-8,rect.top))+'px'})
  }
}
function settingsSection(title){
  const section=document.createElement('fieldset')
  const legend=document.createElement('legend')
  legend.textContent=title
  section.append(legend)
  $('source-settings-body').append(section)
  return section
}
function pictureSlider(section,item,key,label){
  const wrap=document.createElement('label')
  wrap.className='picture-slider'
  const input=document.createElement('input'), value=document.createElement('output')
  input.type='range';input.min='0';input.max='200';input.step='1'
  input.value=String(item.picture?.[key]??100)
  value.textContent=input.value+'%'
  input.oninput=()=>{
    item.picture={brightness:100,contrast:100,saturation:100,...item.picture,[key]:Number(input.value)}
    value.textContent=input.value+'%'
  }
  input.onchange=()=>saveWorkspace()
  input.ondblclick=()=>{input.value='100';input.oninput();saveWorkspace()}
  wrap.append(label,input,value)
  section.append(wrap)
}
function videoTrack(item){return item.stream?.getVideoTracks?.()[0]||null}
function renderSourceSettings(){
  const item=sourceSettingsItem
  if(!item||!scenes[currentScene].layers.includes(item)){closeSourceSettings();return}
  $('source-settings-title').textContent=item.name
  const body=$('source-settings-body')
  body.replaceChildren()
  // Name
  const general=settingsSection('Source')
  const nameLabel=document.createElement('label')
  const nameInput=document.createElement('input')
  nameInput.value=item.name;nameInput.maxLength=80
  nameInput.onchange=()=>{const value=nameInput.value.trim();if(value){item.name=value;saveWorkspace();renderLayers()}}
  nameLabel.append('Name',nameInput)
  general.append(nameLabel)
  // Position
  const position=settingsSection('Position')
  const actions=document.createElement('div')
  actions.className='settings-buttons'
  position.append(actions)
  const fit=button(actions,'Fit to frame',()=>{fitLayer(item);selectLayer(item);saveWorkspace()})
  fit.title='Fill the frame, keeping the proportions (double-click on the preview does the same)'
  fit.disabled=Boolean(item.locked)
  button(actions,'↶ 90°',()=>{item.rotation=((item.rotation||0)+270)%360;saveWorkspace();renderSourceSettings()})
  button(actions,'↷ 90°',()=>{item.rotation=((item.rotation||0)+90)%360;saveWorkspace();renderSourceSettings()})
  const angle=document.createElement('span')
  angle.className='settings-value'
  angle.textContent=(item.rotation||0)+'°'
  actions.append(angle)
  // Picture
  const picture=settingsSection('Picture')
  pictureSlider(picture,item,'brightness','Brightness')
  pictureSlider(picture,item,'contrast','Contrast')
  pictureSlider(picture,item,'saturation','Saturation')
  const resetRow=document.createElement('div')
  resetRow.className='settings-buttons'
  picture.append(resetRow)
  button(resetRow,'Reset picture',()=>{delete item.picture;saveWorkspace();renderSourceSettings()})
  // Video format: camera, display / window, game
  const kind=item.descriptor?.kind
  if(kind==='camera'||kind==='display'||kind==='game'){
    const format=settingsSection('Video')
    const track=videoTrack(item)
    const current=track?.getSettings?.()||{}
    const caps=track?.getCapabilities?.()||{}
    const info=document.createElement('p')
    info.className='settings-note'
    info.textContent=track?('Now: '+(current.width||'?')+' × '+(current.height||'?')+' @ '+Math.round(current.frameRate||0)+' fps'):'No signal right now: the settings apply when it starts.'
    format.append(info)
    const resolution=document.createElement('select'), fps=document.createElement('select')
    if(kind==='camera'){
      const maxW=caps.width?.max||3840, maxH=caps.height?.max||2160
      const list=RESOLUTIONS.filter(([w,h])=>w<=maxW&&h<=maxH)
      resolution.append(...list.map(([w,h])=>new Option(w+' × '+h,w+'x'+h)))
      const want=item.descriptor.width&&item.descriptor.height?item.descriptor.width+'x'+item.descriptor.height:(current.width&&current.height?current.width+'x'+current.height:'1920x1080')
      if(![...resolution.options].some(option=>option.value===want))resolution.append(new Option(want.replace('x',' × '),want))
      resolution.value=want
    }else{
      resolution.append(new Option('Original size','0'),new Option('Up to 1440p','1440'),new Option('Up to 1080p','1080'),new Option('Up to 720p','720'))
      resolution.value=String(item.descriptor.maxHeight||0)
    }
    const maxFps=caps.frameRate?.max||60, minFps=caps.frameRate?.min||1
    const rates=FRAME_RATES.filter(rate=>rate<=Math.round(maxFps)+0.5&&rate>=Math.floor(minFps))
    fps.append(...(rates.length?rates:FRAME_RATES).map(rate=>new Option(rate+' fps',String(rate))))
    const wantFps=String(item.descriptor.fps||(kind==='camera'?Math.round(current.frameRate||30):60))
    if(![...fps.options].some(option=>option.value===wantFps))fps.append(new Option(wantFps+' fps',wantFps))
    fps.value=wantFps
    const resolutionLabel=document.createElement('label'), fpsLabel=document.createElement('label')
    resolutionLabel.append(kind==='camera'?'Resolution':'Size',resolution)
    fpsLabel.append('Frame rate',fps)
    format.append(resolutionLabel,fpsLabel)
    if(kind==='camera'){
      const note=document.createElement('p')
      note.className='settings-note'
      note.textContent='The pixel format (YUY2, NV12, MJPEG…) is chosen by Windows for the resolution and frame rate you pick; it cannot be set from here.'
      format.append(note)
    }
    const status=document.createElement('p')
    status.className='settings-note'
    status.setAttribute('role','status')
    const apply=async()=>{
      status.textContent='Applying…'
      try{
        if(kind==='camera'){
          const [w,h]=resolution.value.split('x').map(Number)
          Object.assign(item.descriptor,{width:w,height:h,fps:Number(fps.value)})
        }else Object.assign(item.descriptor,{maxHeight:Number(resolution.value)||0,fps:Number(fps.value)})
        saveWorkspace()
        await applyVideoFormat(item)
        const now=videoTrack(item)?.getSettings?.()||{}
        status.textContent=videoTrack(item)?'Now: '+(now.width||'?')+' × '+(now.height||'?')+' @ '+Math.round(now.frameRate||0)+' fps':'Saved.'
        info.textContent=status.textContent
      }catch(error){status.textContent='The device refused this format: '+error.message}
    }
    resolution.onchange=apply
    fps.onchange=apply
    format.append(status)
  }
}
function cameraConstraints(descriptor){
  const width=Number(descriptor.width)||1920, height=Number(descriptor.height)||1080, fps=Number(descriptor.fps)||60
  return {...(descriptor.deviceId?{deviceId:{exact:descriptor.deviceId}}:{}),width:{ideal:width},height:{ideal:height},frameRate:{ideal:fps}}
}
async function applyVideoFormat(item){
  const descriptor=item.descriptor, track=videoTrack(item)
  if(descriptor.kind==='game'){if(item.game)await setGame(item,item.game,item.game.method);return}
  if(!track)return
  if(descriptor.kind==='camera'){
    try{await track.applyConstraints({width:{exact:descriptor.width},height:{exact:descriptor.height},frameRate:{exact:descriptor.fps}})}
    catch{await track.applyConstraints({width:{ideal:descriptor.width},height:{ideal:descriptor.height},frameRate:{ideal:descriptor.fps}})}
    return
  }
  const constraints={frameRate:{max:descriptor.fps||60}}
  if(descriptor.maxHeight)constraints.height={max:descriptor.maxHeight}
  await track.applyConstraints(constraints)
}
// Drag the settings window by its title bar.
{
  const dialog=$('source-settings'), handle=dialog.querySelector('header')
  handle.addEventListener('pointerdown',event=>{
    if(event.target.closest('button'))return
    const rect=dialog.getBoundingClientRect(), dx=event.clientX-rect.left, dy=event.clientY-rect.top
    handle.setPointerCapture(event.pointerId)
    const move=moveEvent=>{
      dialog.style.left=Math.max(0,Math.min(innerWidth-rect.width,moveEvent.clientX-dx))+'px'
      dialog.style.top=Math.max(0,Math.min(innerHeight-40,moveEvent.clientY-dy))+'px'
    }
    const up=()=>{handle.removeEventListener('pointermove',move);handle.removeEventListener('pointerup',up)}
    handle.addEventListener('pointermove',move)
    handle.addEventListener('pointerup',up)
  })
  $('source-settings-close').onclick=()=>closeSourceSettings()
  dialog.addEventListener('keydown',event=>{if(event.key==='Escape'){event.stopPropagation();closeSourceSettings()}})
}
let draggedScene
function moveScene(scene,target,after){
  if(scene===target||!scenes.includes(scene)||!scenes.includes(target))return
  const active=scenes[currentScene]
  const destination=sceneTransition&&scenes[sceneTransition.index]
  scenes.splice(scenes.indexOf(scene),1)
  scenes.splice(scenes.indexOf(target)+Number(after),0,scene)
  currentScene=scenes.indexOf(active)
  if(destination)sceneTransition.index=scenes.indexOf(destination)
  renderScenes()
}
function renderScenes(){
  $('scene').replaceChildren(...scenes.map((scene,i)=>new Option(scene.name,i,false,i===currentScene)))
  $('scene-buttons').replaceChildren()
  scenes.forEach((scene,index)=>{
    const control=button($('scene-buttons'),scene.name,()=>switchScene(index))
    control.setAttribute('aria-pressed',String(index===currentScene))
    control.draggable=true
    control.ondragstart=event=>{
      draggedScene=scene
      event.dataTransfer.setData('text/plain',scene.name)
      event.dataTransfer.effectAllowed='move'
    }
    control.ondragend=()=>{draggedScene=null;control.classList.remove('drop-before','drop-after')}
    const dropAfter=event=>{const rect=control.getBoundingClientRect();return event.clientX>rect.left+rect.width/2}
    control.ondragover=event=>{
      if(!draggedScene||draggedScene===scene)return
      event.preventDefault()
      event.dataTransfer.dropEffect='move'
      const after=dropAfter(event)
      control.classList.toggle('drop-before',!after)
      control.classList.toggle('drop-after',after)
    }
    control.ondragleave=()=>control.classList.remove('drop-before','drop-after')
    control.ondrop=event=>{
      if(!draggedScene)return
      event.preventDefault()
      const source=draggedScene
      draggedScene=null
      control.classList.remove('drop-before','drop-after')
      moveScene(source,scene,dropAfter(event))
    }
  })
  renderLayers()
  updateRoutes()
  renderHotkeys()
  saveWorkspace()
}
let sceneTransition
function switchScene(index){
  if(index===currentScene || sceneTransition){$('scene').value=currentScene;return}
  const duration=Number($('transition').value)
  if(!duration){currentScene=index;renderScenes();return}
  sceneTransition={index,duration,start:performance.now(),switched:false}
}
$('scene').onchange=()=>switchScene(Number($('scene').value))
bind($('scene-add'),()=>{
  const name=$('scene-name').value.trim()
  if(!name){$('scene-name').focus();return}
  scenes.push({name,layers:[]})
  $('scene-name').value=''
  currentScene=scenes.length-1
  renderScenes()
})
async function addCapture(stream,name,camera=false,saved=null){
  const video=document.createElement('video')
  video.muted=true
  video.srcObject=stream
  const descriptor=camera?{kind:'camera',deviceId:stream.getVideoTracks()[0].getSettings().deviceId||''}:{kind:'display'}
  const item=saved||layer(name,video,{stream,camera,descriptor})
  if(saved)Object.assign(saved,{element:video,stream,camera})
  await video.play()
  if(stream.getAudioTracks().length){
    await audioGraph()
    item.channel=await channel(name,audio.createMediaStreamSource(stream),item)
    await restoreMix(item.channel,item.mix)
  }
  await devices()
  renderLayers()
}
bind($('camera-add'),async()=>{
  const stream=await navigator.mediaDevices.getUserMedia({video:{...device('camera'),width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:60}},audio:false})
  await addCapture(stream,stream.getVideoTracks()[0].label,true)
  const added=scenes[currentScene].layers.at(-1)
  const now=stream.getVideoTracks()[0].getSettings()
  if(added?.descriptor?.kind==='camera')Object.assign(added.descriptor,{width:now.width,height:now.height,fps:Math.round(now.frameRate||30)}),saveWorkspace()
})
bind($('display-add'),async()=>addCapture(await navigator.mediaDevices.getDisplayMedia({video:true,audio:true}),'Display / window'))
// Game / full-screen application capture. Main reports the foreground window; each game
// layer follows the game in front (or one chosen application) and switches by itself.
const gameLayers=new Set()
let gameWatching=false, gameForeground=null
const gameProbe=document.createElement('canvas')
gameProbe.width=32;gameProbe.height=18
function gameStatus(item){
  if(!item.game)return item.descriptor.mode==='app'?'Waiting for '+(item.descriptor.exe||'the application')+'…':'Waiting for a full-screen game…'
  const apis=(item.game.apis||[]).filter(name=>name!=='?')
  return (item.game.title||item.game.exe)+(apis.length?' · '+apis[0]:'')+(item.game.method==='monitor'?' · monitor':'')
}
function updateGameWatch(){
  const needed=gameLayers.size>0
  if(needed===gameWatching)return
  gameWatching=needed
  api['game-watch'](needed).catch(error=>logError('Game detection: '+error.message))
}
function gameMatches(item,win){
  const descriptor=item.descriptor
  if(!win||win.minimized||!win.hwnd)return false
  if(descriptor.mode==='app')return Boolean(win.exe)&&win.exe.toLowerCase()===String(descriptor.exe||'').toLowerCase()
  if(win.ignored)return false
  if(win.full)return true
  return descriptor.windowed!==false&&(win.apis||[]).some(name=>name==='Vulkan'||name==='D3D12')
}
function releaseGame(item){
  item.stream?.getTracks().forEach(track=>track.stop())
  if(item.element instanceof HTMLMediaElement){item.element.pause();item.element.srcObject=null}
  item.stream=null;item.element=null;item.game=null;item.blackChecks=0
}
async function setGame(item,win,method){
  const token=(item.gameToken||0)+1
  item.gameToken=token
  method||=item.descriptor.method==='monitor'?'monitor':'window'
  let stream
  try{
    const id=await api['game-source']({hwnd:win.hwnd,monitor:method==='monitor',rect:win.rect})
    const maxHeight=Number(item.descriptor.maxHeight)||2160
    stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{mandatory:{chromeMediaSource:'desktop',chromeMediaSourceId:id,maxWidth:Math.round(maxHeight*16/9),maxHeight,maxFrameRate:Number(item.descriptor.fps)||60}}})
  }catch(error){
    if(item.gameToken===token)logError('Game capture ('+(win.title||win.exe)+'): '+error.message)
    return
  }
  if(item.gameToken!==token||!gameLayers.has(item)){stream.getTracks().forEach(track=>track.stop());return}
  releaseGame(item)
  const video=document.createElement('video')
  video.muted=true
  video.srcObject=stream
  item.stream=stream
  item.element=video
  item.game={...win,method}
  stream.getVideoTracks()[0]?.addEventListener('ended',()=>{
    if(item.stream!==stream)return
    releaseGame(item)
    renderLayers()
    void findGame(item)
  })
  try{await video.play()}catch{}
  renderLayers()
}
async function findGame(item){
  if(!gameLayers.has(item)||item.game||item.searching)return
  item.searching=true
  try{
    const windows=await api['game-list']()
    if(item.game||!gameLayers.has(item))return
    const candidates=windows.filter(win=>gameMatches(item,win))
    // Prefer the window in front, then full-screen windows.
    const pick=candidates.find(win=>win.hwnd===gameForeground?.hwnd)||candidates.find(win=>win.full)||candidates[0]
    if(pick)await setGame(item,pick)
  }catch(error){logError('Game detection: '+error.message)}
  finally{item.searching=false}
}
async function startGameLayer(item){
  gameLayers.add(item)
  updateGameWatch()
  await findGame(item)
}
function stopGameLayer(item){
  gameLayers.delete(item)
  item.gameToken=(item.gameToken||0)+1
  releaseGame(item)
  updateGameWatch()
}
api.onGameEvent?.(event=>{
  if(event?.type==='foreground'){
    const win=event.window
    gameForeground=win
    for(const item of gameLayers){
      if(item.game?.hwnd===win.hwnd){Object.assign(item.game,{title:win.title,rect:win.rect,full:win.full});continue}
      if(gameMatches(item,win))void setGame(item,win)
    }
  }
  if(event?.type==='gone'){
    for(const item of gameLayers)if(item.game?.hwnd===event.hwnd){releaseGame(item);renderLayers();void findGame(item)}
  }
})
// Exclusive full screen shows black through window capture: fall back to the monitor.
setInterval(()=>{
  const context=gameProbe.getContext('2d',{willReadFrequently:true})
  for(const item of gameLayers){
    if(item.descriptor.mode!=='app'&&!item.game&&!item.searching&&gameForeground&&gameMatches(item,gameForeground))void setGame(item,gameForeground)
    if(item.descriptor.mode==='app'&&!item.game&&!item.searching&&(item.nextSearch||0)<Date.now()){item.nextSearch=Date.now()+5000;void findGame(item)}
    const video=item.element
    if(!item.game||item.game.method!=='window'||(item.descriptor.method||'auto')!=='auto'||!(video?.readyState>=2))continue
    if(gameForeground?.hwnd!==item.game.hwnd){item.blackChecks=0;continue}
    try{
      context.drawImage(video,0,0,gameProbe.width,gameProbe.height)
      const pixels=context.getImageData(0,0,gameProbe.width,gameProbe.height).data
      let peak=0
      for(let index=0;index<pixels.length;index+=4)peak=Math.max(peak,pixels[index],pixels[index+1],pixels[index+2])
      item.blackChecks=peak<10?(item.blackChecks||0)+1:0
      if(item.blackChecks>=5){item.blackChecks=0;void setGame(item,item.game,'monitor')}
    }catch{}
  }
},1500)
function fillGameApps(){
  const select=$('game-app')
  api['game-list']().then(windows=>{
    const seen=new Set()
    select.replaceChildren()
    for(const win of windows.sort((a,b)=>Number(b.full)-Number(a.full)||String(a.exe).localeCompare(String(b.exe)))){
      const exe=String(win.exe||'')
      if(!exe||seen.has(exe.toLowerCase())||win.pid===undefined)continue
      seen.add(exe.toLowerCase())
      const option=document.createElement('option')
      option.value=exe
      const apis=(win.apis||[]).filter(name=>name!=='?')
      option.textContent=exe+' — '+(win.title||'')+(apis.length?' ['+apis.join(', ')+']':'')+(win.full?' · full screen':'')
      select.append(option)
    }
    if(!select.options.length){const option=document.createElement('option');option.value='';option.textContent='No application windows found';select.append(option)}
  }).catch(error=>{$('source-status').textContent=error.message})
}
$('game-mode').addEventListener('change',()=>{
  $('game-app-label').hidden=$('game-mode').value!=='app'
  if($('game-mode').value==='app')fillGameApps()
})
bind($('game-add'),async()=>{
  const mode=$('game-mode').value
  const descriptor={kind:'game',mode,windowed:$('game-windowed').checked,method:$('game-method').value}
  if(mode==='app'){
    descriptor.exe=$('game-app').value
    if(!descriptor.exe)throw Error('Choose an application.')
  }
  const item=layer(mode==='app'?'Game · '+descriptor.exe:'Game capture',null,{descriptor})
  selectLayer(item)
  await startGameLayer(item)
})
function addImage(name,url,extra={}){
  const image=new Image()
  image.src=url
  layer(name,image,extra)
}
bind($('image-add'),async()=>{
  const file=await api.file('image')
  if(file)addImage(file.name,file.url,{url:file.url,descriptor:{kind:'image',path:file.path}})
})
bind($('logo-add'),()=>addImage('Pink Family','pink-family.png',{x:74,y:4,w:22,h:22,descriptor:{kind:'logo'}}))
bind($('clip-add'),async()=>{
  const file=await api.file('audio')
  if(!file)return
  await audioGraph()
  const video=document.createElement('video')
  video.src=file.url
  video.loop=true
  const item=layer(file.name,video,{url:file.url,descriptor:{kind:'clip',path:file.path}})
  item.channel=await channel(file.name,audio.createMediaElementSource(video),item)
  await video.play()
})
bind($('overlay-add'),async()=>{
  const url=$('overlay').value.trim()
  if(!url)throw Error('Introdu URL-ul overlay-ului.')
  const id=await api.overlay(url,1080,1920)
  const image=new Image()
  overlays.set(id,image)
  layer(new URL(url).hostname,image,{overlay:id,descriptor:{kind:'overlay',url}})
})
api.onFrame(async({id,data})=>{
  try{
    const image=overlays.get(id)
    if(!image)return
    const url=URL.createObjectURL(new Blob([new Uint8Array(data)],{type:'image/png'}))
    try{image.src=url;await image.decode()}finally{URL.revokeObjectURL(url)}
  }catch(error){logError(error.message)}
  finally{await api['overlay-ack'](id)}
})
function draw(canvas,black=0){
  const context=canvas.getContext('2d',{alpha:false})
  context.fillStyle='#000'
  context.fillRect(0,0,canvas.width,canvas.height)
  for(const item of scenes[currentScene].layers){
    const source=item.element
    if(!source)continue
    const sw=source.videoWidth||source.naturalWidth, sh=source.videoHeight||source.naturalHeight
    if(item.hidden||!sw||!sh||(source instanceof HTMLMediaElement&&source.readyState<2))continue
    const width=canvas.width*item.w/100,height=canvas.height*item.h/100
    const rotation=item.rotation||0
    const quarterTurn=rotation%180!==0
    const scale=Math.min(width/(quarterTurn?sh:sw),height/(quarterTurn?sw:sh))
    context.save()
    context.translate(canvas.width*item.x/100+width/2,canvas.height*item.y/100+height/2)
    context.rotate(rotation*Math.PI/180)
    const picture=item.picture
    if(picture&&(picture.brightness!==100||picture.contrast!==100||picture.saturation!==100))
      context.filter='brightness('+(picture.brightness??100)+'%) contrast('+(picture.contrast??100)+'%) saturate('+(picture.saturation??100)+'%)'
    context.drawImage(source,-sw*scale/2,-sh*scale/2,sw*scale,sh*scale)
    context.restore()
  }
  if(black){
    context.globalAlpha=black
    context.fillRect(0,0,canvas.width,canvas.height)
    context.globalAlpha=1
  }
}
function dimensions(canvas,vertical){canvas.width=vertical?1080:1920;canvas.height=vertical?1920:1080}
$('aspect').onchange=()=>{
  dimensions($('program'),$('aspect').value==='vertical')
  try{localStorage.setItem('pinkie-preview-format',$('aspect').value)}catch{}
}
try{
  const format=localStorage.getItem('pinkie-preview-format')
  if(format==='vertical'||format==='horizontal'){$('aspect').value=format;dimensions($('program'),format==='vertical')}
}catch{}
let lastFrame=0
function frame(time){
  if(time-lastFrame>=15){
    lastFrame=time
    let black=0
    if(sceneTransition){
      const transition=sceneTransition
      const progress=Math.max(0,(time-transition.start)/transition.duration)
      if(progress>=.5&&!transition.switched){
        currentScene=transition.index
        transition.switched=true
        renderScenes()
        black=1
      }else black=Math.max(0,1-Math.abs(2*progress-1))
      if(progress>=1&&transition.switched&&black!==1)sceneTransition=null
    }
    draw($('program'),black)
    drawSelection($('program'))
    if(recording)draw(recording.canvas,black)
    for(const output of outputs.values())draw(output.canvas,black)
  }
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)
function updateNowPlaying(){
  const active=decks.filter(({element})=>!element.paused&&!element.ended&&element.readyState>=2)
  const panel=$('now-playing')
  panel.replaceChildren()
  if(!active.length)panel.textContent='No track is playing.'
  for(const deck of active){
    const line=document.createElement('div')
    line.textContent=deck.name+' · '+deck.label.textContent
    line.title=deck.path||deck.label.textContent
    panel.append(line)
  }
}
function playbackError(track,error){
  logError(track.name+': '+error.message)
  const details=$('playback-error')
  details.hidden=false
  details.open=true
  $('playback-error-text').textContent=[
    track.name,track.path,error.message.replace(/^Error invoking remote method '[^']+': Error: /,'')
  ].filter(Boolean).join('\n')
}
// Leading silence (same setting and threshold as the trailing one): found once when a track is
// loaded; a track that starts from 0:00 begins at its first sound instead.
function scanHead(deck){
  deck.headScan=null
  if(!mixSettings.trimSilence||!deck.url||deck.url.startsWith('youtube:'))return
  const scan={url:deck.url,threshold:mixSettings.threshold,start:null}
  deck.headScan=scan
  void api['track-head'](scan.url,scan.threshold).then(start=>{scan.start=start}).catch(error=>logError(error.message))
}
function startOffset(deck){
  const scan=deck.headScan
  if(!mixSettings.trimSilence||deck.youtube||!scan||scan.url!==deck.url||scan.threshold!==mixSettings.threshold)return 0
  return Number.isFinite(scan.start)?scan.start:0
}
async function playDeck(deck){
  if(!deck.youtube&&deck.element.currentTime<.05){const start=startOffset(deck);if(start)deck.element.currentTime=start}
  try{await deck.element.play()}
  catch(error){
    playbackError({name:deck.label.textContent,path:deck.path},error)
    throw error
  }
}
async function deckAudio(deck){
  await audioGraph()
  if(!deck.channelReady){
    deck.channelReady=channel(deck.name,audio.createMediaElementSource(deck.audioElement),null,'music').then(async item=>{
      deck.channel=item
      await restoreMix(item,savedDeckMix[deck.name])
      crossfade()
    })
  }
  await deck.channelReady
}
let crossfadePosition=.5
function crossfade(){
  const value=crossfadePosition
  for(const [i,deck] of decks.entries()){
    if(deck.channel)deck.channel.trim.gain.setTargetAtTime(i?Math.sin(value*Math.PI/2):Math.cos(value*Math.PI/2),audio.currentTime,.015)
  }
}
// SAM-style totals: "12 tracks (0d, 00:47:13)".
function formatTotal(count,ms){
  const total=Math.round((ms||0)/1000), d=Math.floor(total/86400), h=Math.floor(total%86400/3600), m=Math.floor(total%3600/60), sec=total%60
  return count.toLocaleString('en')+' tracks ('+d+'d, '+[h,m,sec].map(v=>String(v).padStart(2,'0')).join(':')+')'
}
const clock=time=>new Date(time).toLocaleTimeString('ro-RO',{hour:'2-digit',minute:'2-digit',second:'2-digit'})
function formatTime(seconds){
  if(!Number.isFinite(seconds)||seconds<0)return '—'
  const whole=Math.floor(seconds)
  return Math.floor(whole/60)+':'+String(whole%60).padStart(2,'0')
}
function transport(parent,icon,label,callback){
  const control=button(parent,icon,callback)
  control.className='transport-button'
  control.title=label
  control.setAttribute('aria-label',label)
  return control
}
for(const letter of ['A','B']){
  const box=row($('decks'),'Deck '+letter), label=document.createElement('span')
  box.classList.add('deck-card')
  label.className='deck-title'
  label.textContent='No track loaded'
  const audioElement=new Audio()
  const deck={name:'Deck '+letter,element:audioElement,audioElement,label,box}
  decks.push(deck)
  // Drop a track (from the queue, library or history) on a deck to load it there.
  box.addEventListener('dragover',event=>{if(!draggedTrack)return;event.preventDefault();event.dataTransfer.dropEffect='copy';box.classList.add('drop-active')})
  box.addEventListener('dragleave',event=>{if(!box.contains(event.relatedTarget))box.classList.remove('drop-active')})
  box.addEventListener('drop',event=>{
    if(!draggedTrack)return
    event.preventDefault()
    box.classList.remove('drop-active')
    const track=draggedTrack
    draggedTrack=null
    void loadIntoDeck(deck,track).catch(error=>logError(error.message))
  })
  for(const event of ['playing','pause','ended','waiting','emptied','error']){
    deck.audioElement.addEventListener(event,updateNowPlaying)
  }
  deck.audioElement.addEventListener('error',()=>{
    if(deck.url&&deck.element.error)playbackError({name:deck.label.textContent,path:deck.path},
      Error(deck.element.error.message||'Media error '+deck.element.error.code))
  })
  const routing=document.createElement('div')
  routing.className='deck-routing'
  deck.routing=routing
  const position=document.createElement('input')
  position.type='range'
  position.min=0
  position.step=.1
  position.value=0
  position.disabled=true
  position.setAttribute('aria-label','Seek '+deck.name)
  const timer=document.createElement('output')
  timer.className='deck-time'
  const sync=()=>{
    const {duration,currentTime}=deck.element
    position.disabled=!Number.isFinite(duration)||duration<=0
    position.max=position.disabled?0:duration
    position.value=currentTime||0
    timer.value=formatTime(currentTime)+' / '+formatTime(duration)
  }
  for(const event of ['timeupdate','durationchange','loadedmetadata','emptied'])deck.audioElement.addEventListener(event,sync)
  // Seeking keeps Auto DJ running; Auto DJ simply follows the new position. Only blocked mid-crossfade.
  position.oninput=()=>{
    if(handoff&&(deck===handoff.from||deck===handoff.to)){position.value=deck.element.currentTime||0;autoStatus('Crossfade in progress.');return}
    deck.element.currentTime=Number(position.value)
  }
  sync()
  const controls=document.createElement('div')
  controls.className='transport'
  box.append(label,position,timer,controls,routing)
  transport(controls,'↥','Load file',async()=>{
    const file=await api.file('audio')
    if(file&&autoAllowsLoad(deck))await loadDeck(deck,file)
  })
  transport(controls,'▶','Play',async()=>{
    // Auto DJ stays on: only its own button switches it off. With Auto on, Play works with it.
    if(resumeTimer)stopAuto()
    if(autoSession&&!autoSession.waiting){await autoPlay(deck);return}
    const waiting=Boolean(autoSession?.waiting)
    if(waiting)autoSession=null
    await deckAudio(deck)
    await playDeck(deck)
    logPlayed(deck)
    for(const other of decks)if(other!==deck)other.element.pause()
    crossfadePosition=decks.indexOf(deck)
    crossfade()
    if(waiting)void startAutoDJ() // Auto DJ was waiting for a track: it carries on from this one
  })
  transport(controls,'Ⅱ','Pause',()=>{if(resumeTimer)stopAuto();deck.element.pause();if(autoSession&&deck===autoSession.deck)autoStatus(deck.name+' paused. Auto DJ stays on: press Play to continue.')})
  transport(controls,'■','Stop',()=>{if(resumeTimer)stopAuto();deck.element.pause();deck.element.currentTime=0;if(autoSession&&deck===autoSession.deck)autoStatus(deck.name+' stopped. Auto DJ stays on: press Play to continue.')})
  transport(controls,'⏭','Skip to next track',()=>void skipDeck(deck))
}
// Skip to next. Auto DJ on: the on-air deck mixes into the next track now, with the usual crossfade
// (at least 1 s, fading the current track out). Manual: the next queued track replaces this deck's
// track and, if the deck was playing, starts at once.
async function skipDeck(deck){
  try{
    if(autoSession){
      if(handoff){autoStatus('Crossfade in progress.');return}
      if(deck!==autoSession.deck){autoStatus('Skip works on the deck that is on air ('+autoSession.deck.name+').');return}
      autoSession.skip=deck
      autoSession.retryAt=0
      autoStatus('Skipping to the next track…')
      return
    }
    const entry=queue[0]
    if(!entry){autoStatus('The queue is empty.');return}
    const wasPlaying=!deck.element.paused&&!deck.element.ended
    if(entry.source==='youtube')await loadYouTubeDeck(deck,entry)
    else{
      const url=await api.track(entry.path)
      try{await loadDeck(deck,{...entry,url})}catch(error){await api.release(url).catch(()=>{});throw error}
    }
    const index=queue.indexOf(entry)
    if(index>=0){queue.splice(index,1);renderQueue()}
    if(wasPlaying){await deckAudio(deck);await playDeck(deck);logPlayed(deck)}
    autoStatus()
  }catch(error){autoStatus(String(error.message||error).replace(/^Error invoking remote method '[^']+': Error: /,''))}
}
function refreshDeckOutputs(){
  refreshFxOutput()
  for(const deck of decks){
    deck.routing.replaceChildren()
    outputPicker(deck.routing,deck.name,asyncLoad=>asyncLoad?deckAudio(deck).then(()=>deck.channel):deck.channel,savedDeckMix[deck.name]?.outputId)
  }
}
function probeAudio(url){
  return new Promise((resolve,reject)=>{
    const probe=new Audio()
    const finish=error=>{
      clearTimeout(timer)
      probe.oncanplay=probe.onerror=null
      probe.removeAttribute('src')
      probe.load()
      if(error)reject(error)
      else resolve()
    }
    const timer=setTimeout(()=>finish(Error('Audio loading timed out.')),8000)
    probe.oncanplay=()=>finish()
    probe.onerror=()=>finish(Error('Unsupported audio format.'))
    probe.src=url
  })
}
async function loadDeck(deck,file){
  await deckAudio(deck)
  let url=file.url
  try{
    await probeAudio(url)
  }catch{
    try{
      url=await api['audio-convert'](file.url)
      await probeAudio(url)
    }catch(error){
      if(url!==file.url)await api.release(url).catch(()=>{})
      await api.release(file.url).catch(()=>{})
      playbackError(file,error)
      throw Error('Unable to play „'+file.name+'”.')
    }
  }
  leaveYouTube(deck)
  deck.element.pause()
  const old=deck.url
  const replaced=deck.track, replacedLogged=deck.logged
  deck.track={name:file.name,path:file.path,durationMs:file.durationMs,songID:file.songID??file.id??0,
    requestID:file.requestID||0,requester:file.requester||'',songtype:file.songtype||'S',source:file.source||'',videoId:file.videoId||''}
  deck.logged=false
  // An unplayed request that gets replaced on a deck goes back to the front of the queue.
  if(replaced?.requestID&&!replacedLogged&&replaced.requestID!==file.requestID)enqueueRequest(replaced)
  deck.used=false
  deck.path=file.path
  deck.url=url
  deck.element.src=url
  deck.tailScan=null
  scanHead(deck)
  deck.label.textContent=file.name
  if(url!==file.url)await api.release(file.url).catch(()=>{})
  if(old&&!old.startsWith('youtube:'))await api.release(old).catch(()=>{})
}
let draggedTrack
function enqueue(track,index=queue.length){
  const existing=queue.indexOf(track)
  if(existing>=0){
    queue.splice(existing,1)
    if(existing<index)index--
  }
  queue.splice(index,0,existing>=0?track:{...track})
  if(autoSession)autoSession.retryAt=0
  renderQueue()
}
function makeDraggable(element,track){
  element.draggable=true
  element.ondragstart=event=>{
    draggedTrack=track
    event.dataTransfer.setData('text/plain',track.name)
    event.dataTransfer.effectAllowed=queue.includes(track)?'move':'copy'
  }
  element.ondragend=()=>{draggedTrack=null}
}
function dropSlot(element,index){
  element.ondragover=event=>{
    if(!draggedTrack)return
    event.preventDefault()
    event.dataTransfer.dropEffect=queue.includes(draggedTrack)?'move':'copy'
    element.classList.add('drop-active')
  }
  element.ondragleave=event=>{if(!element.contains(event.relatedTarget))element.classList.remove('drop-active')}
  element.ondrop=event=>{
    if(!draggedTrack)return
    event.preventDefault()
    element.classList.remove('drop-active')
    enqueue(draggedTrack,index)
    draggedTrack=null
  }
}
// Menus live at the end of <body>: a menu inside a window of a hidden desktop would inherit visibility:hidden.
for(const id of ['track-menu','source-context','source-settings'])document.body.append($(id))
// ---- Tracks: select, Del, right-click menu (Queue next / Queue last / Delete / ID3), deck and category drops ----
let selectionArea=null, selectedTrack=null
const trackSongId=track=>Number(track?.songID??track?.id)||0
function queueEntry(track){
  if(queue.includes(track))return track
  return {name:track.name,path:track.path,durationMs:track.durationMs,songID:trackSongId(track),songtype:track.songtype||'S',
    ...(track.source?{source:track.source,videoId:track.videoId}:{}),...(track.requestID?{requestID:track.requestID,requester:track.requester}:{})}
}
function removeFromQueue(entry,ignored=true){
  const index=queue.indexOf(entry)
  if(index>=0)queue.splice(index,1)
  if(ignored&&entry.requestID>0)void api['sam-request-status'](entry.requestID,'ignored').catch(error=>logError(error.message))
  else if(ignored&&entry.requestID<0)void api['youtube-request-status'](-entry.requestID,'ignored').catch(error=>logError(error.message))
  if(selectedTrack?.item===entry)selectedTrack=null
  renderQueue()
}
async function loadIntoDeck(deck,track){
  if(!autoAllowsLoad(deck))return
  const fromQueue=queue.includes(track), entry=queueEntry(track)
  if(entry.source==='youtube'){await loadYouTubeDeck(deck,entry);if(fromQueue)removeFromQueue(track,false);return}
  let url
  try{url=await api.track(entry.path)}catch(error){playbackError(entry,error);throw error}
  try{await loadDeck(deck,{...entry,url});if(fromQueue)removeFromQueue(track,false)}catch(error){await api.release(url);throw error}
}
function selectTrack(list,item,element){
  selectionArea='track'
  for(const other of document.querySelectorAll('.list-row.track-selected'))other.classList.remove('track-selected')
  element?.classList.add('track-selected')
  selectedTrack={list,item}
}
function trackRow(box,list,item){
  box.classList.add('track-row')
  if(selectedTrack?.list===list&&(selectedTrack.item===item||(list!=='queue'&&trackSongId(selectedTrack.item)&&trackSongId(selectedTrack.item)===trackSongId(item))))box.classList.add('track-selected')
  box.addEventListener('click',event=>{if(event.target.closest('button'))return;selectTrack(list,item,box)})
  box.addEventListener('contextmenu',event=>{event.preventDefault();selectTrack(list,item,box);showTrackMenu(list,item,event.clientX,event.clientY)})
}
function showTrackMenu(list,item,x,y){
  const menu=$('track-menu')
  menu.replaceChildren()
  const canQueue=Boolean(item.path||item.source==='youtube')&&(list!=='history'||item.songtype==='S')
  const entries=[
    ['Queue next','',()=>enqueue(queueEntry(item),0),!canQueue],
    ['Queue last','',()=>enqueue(queueEntry(item),queue.length),!canQueue],
    '-',
    ['Delete','Del',()=>deleteTrack(list,item),list==='history'||(list==='library'&&!trackSongId(item))],
    ['ID3','',()=>openTagEditor(item),!trackSongId(item)]
  ]
  for(const entry of entries){
    if(entry==='-'){menu.append(document.createElement('hr'));continue}
    const [label,keys,action,disabled]=entry
    const control=document.createElement('button')
    control.type='button'
    control.disabled=Boolean(disabled)
    const text=document.createElement('span'), shortcut=document.createElement('kbd')
    text.textContent=label
    shortcut.textContent=keys
    control.append(text,shortcut)
    control.onclick=()=>{menu.hidePopover();void Promise.resolve(action()).catch(error=>logError(error.message))}
    menu.append(control)
  }
  menu.showPopover()
  Object.assign(menu.style,{left:Math.max(4,Math.min(x,innerWidth-menu.offsetWidth-6))+'px',top:Math.max(4,Math.min(y,innerHeight-menu.offsetHeight-6))+'px'})
}
const cleanError=error=>String(error.message||error).replace(/^Error invoking remote method '[^']+': Error: /,'')
async function deleteTrack(list,item){
  if(list==='queue'){removeFromQueue(item);return}
  if(list!=='library')return
  const view=libraryView(), category=view.startsWith('cat:')?Number(view.slice(4)):0
  const categoryName=category?($('category').selectedOptions[0]?.dataset.name||'this category'):''
  if(category){
    if(!confirm('Remove „'+item.name+'” from the category „'+categoryName+'”?\nThe track stays in the SAM library.'))return
    await api['sam-category-remove'](trackSongId(item),category).catch(error=>{throw Error(cleanError(error))})
  }else{
    if(!confirm('Remove „'+item.name+'” from the SAM library?\nThe file stays on disk; the track leaves every category.'))return
    await api['sam-song-delete'](trackSongId(item)).catch(error=>{throw Error(cleanError(error))})
  }
  catalog=catalog.filter(other=>other!==item)
  if(selectedTrack?.item===item)selectedTrack=null
  renderCatalog()
  void loadCategories()
}
document.addEventListener('keydown',event=>{
  if(event.key!=='Delete'||event.ctrlKey||event.altKey||selectionArea!=='track'||!selectedTrack)return
  if(event.target.closest?.('input,textarea,select,[contenteditable]')||document.querySelector('dialog[open]:modal'))return
  const {list,item}=selectedTrack
  if(list==='history')return
  event.preventDefault()
  void deleteTrack(list,item).catch(error=>{logError(error.message);alert(error.message)})
})
// Library tree: drop a track on a category to add it there (hold Shift to move it out of the open category).
function categoryDropTarget(element,categoryID,name){
  element.addEventListener('dragover',event=>{
    if(!draggedTrack||!trackSongId(draggedTrack))return
    event.preventDefault()
    const view=libraryView()
    event.dataTransfer.dropEffect=event.shiftKey&&view.startsWith('cat:')&&view!=='cat:'+categoryID?'move':'copy'
    element.classList.add('drop-active')
  })
  element.addEventListener('dragleave',()=>element.classList.remove('drop-active'))
  element.addEventListener('drop',async event=>{
    element.classList.remove('drop-active')
    const track=draggedTrack
    if(!track||!trackSongId(track))return
    event.preventDefault()
    draggedTrack=null
    const view=libraryView(), from=view.startsWith('cat:')?Number(view.slice(4)):0
    const move=event.shiftKey&&from&&from!==categoryID
    try{
      const added=await api['sam-category-add'](trackSongId(track),categoryID)
      if(move)await api['sam-category-remove'](trackSongId(track),from)
      $('catalog-status').textContent=(move?'Moved to „':added?'Added to „':'Already in „')+name+'”: '+track.name
      if(move){catalog=catalog.filter(other=>other!==track);renderCatalog()}
      void loadCategories()
    }catch(error){logError(cleanError(error));alert(cleanError(error))}
  })
}
// ---- ID3: tags in the SAM library and in the file ----
let tagSongId=0
async function openTagEditor(track){
  const id=trackSongId(track)
  if(!id)return
  tagSongId=id
  $('id3-status').textContent='Loading…'
  $('id3-fields').replaceChildren()
  showDialog('id3-dialog')
  try{
    const info=await api['sam-song-info'](id)
    if(tagSongId!==id)return
    const labels={artist:'Artist',title:'Title',album:'Album',albumyear:'Year',genre:'Genre',composer:'Composer',label:'Label',comments:'Comments'}
    for(const [key,value] of Object.entries(info.tags)){
      const label=document.createElement('label'), input=document.createElement(key==='comments'?'textarea':'input')
      input.name=key
      input.value=value
      if(key==='albumyear'){input.inputMode='numeric';input.maxLength=4;input.placeholder='YYYY'}
      label.append(labels[key]||key,input)
      $('id3-fields').append(label)
    }
    $('id3-file').textContent=info.path+' · '+formatTime(info.durationMs/1000)+(info.bitrate?' · '+info.bitrate+' kbps':'')+(info.samplerate?' · '+info.samplerate+' Hz':'')
    $('id3-status').textContent=''
  }catch(error){$('id3-status').textContent=cleanError(error)}
}
$('id3-form').addEventListener('submit',async event=>{
  event.preventDefault()
  const id=tagSongId
  const tags=Object.fromEntries([...$('id3-fields').querySelectorAll('input,textarea')].map(input=>[input.name,input.value]))
  $('id3-status').textContent='Saving…'
  try{
    const result=await api['sam-song-update'](id,tags,$('id3-write').checked)
    const name=[tags.artist,tags.title].filter(Boolean).join(' · ')
    if(name){
      for(const item of catalog)if(item.id===id){item.name=name;item.artist=tags.artist;item.title=tags.title;item.searchKey=searchable(name)}
      for(const entry of queue)if(trackSongId(entry)===id)entry.name=name
      renderCatalog();renderQueue()
    }
    $('id3-status').textContent=result?.file?'Saved in the SAM library and in the file.':'Saved in the SAM library.'
  }catch(error){$('id3-status').textContent=cleanError(error)}
})
function renderQueue(){
  const panel=$('queue')
  panel.replaceChildren()
  $('queue-count').textContent=queue.length?String(queue.length):''
  queue.forEach((entry,index)=>{
    const box=row(panel,(entry.requestID?'RQ · ':'')+entry.name+(entry.requester?' — '+entry.requester:''))
    box.classList.add('queue-row','list-row')
    if(entry.source==='youtube')box.querySelector('strong').prepend(youtubeBadge())
    const eta=document.createElement('time'), length=document.createElement('time')
    eta.className='eta'
    length.className='length'
    length.textContent=entry.durationMs?formatTime(entry.durationMs/1000):'—'
    box.prepend(eta)
    box.append(length)
    box.title=(index+1)+'. '+entry.name
    box.classList.toggle('queue-request',Boolean(entry.requestID))
    makeDraggable(box,entry)
    dropSlot(box,index)
    trackRow(box,'queue',entry)
  })
  for(let index=queue.length;index<Math.max(3,queue.length+1);index++){
    const box=row(panel,'')
    box.classList.add('queue-row','queue-placeholder')
    dropSlot(box,index)
  }
  $('queue-footer').textContent=formatTotal(queue.length,queue.reduce((sum,entry)=>sum+(entry.durationMs||0),0))
  updateQueueEta()
  // Top the queue up as soon as a track leaves it.
  if(typeof fillQueue==='function')setTimeout(()=>void fillQueue(),0)
}
// ETA = end of the on-air deck + the track already cued on the other deck + earlier queue items.
function updateQueueEta(){
  let start=Date.now()
  const onAir=decks.find(deck=>!deck.element.paused&&!deck.element.ended)
  if(onAir&&Number.isFinite(onAir.element.duration))start+=Math.max(0,onAir.element.duration-onAir.element.currentTime)*1000
  const cued=decks.find(deck=>deck!==onAir&&deck.url&&!deck.used&&deck.element.paused)
  if(onAir&&cued&&Number.isFinite(cued.element.duration))start+=cued.element.duration*1000
  const times=$('queue').querySelectorAll('time.eta')
  queue.forEach((entry,index)=>{
    if(!times[index])return
    times[index].textContent=clock(start)
    start+=entry.durationMs||0
  })
}
setInterval(()=>{if(queue.length&&windowVisible('queue'))updateQueueEta()},2000)
let autoSession, handoff
const recentPaths=[], recentIDs=[]
const defaultMix={fadeOut:true,fadeIn:true,outCurve:'equal',inCurve:'equal',outMs:1200,inMs:1200,
  mode:'auto',fixedMs:1200,shortSeconds:0,trimSilence:true,threshold:-55,stationEvery:0,queueAhead:0,loadAhead:5}
let mixSettings={...defaultMix}
try{
  const saved=JSON.parse(localStorage.getItem('pinkie-mix-settings')||'{}')
  // Show what comes next by default (3) unless a value was saved explicitly.
  if(!Object.hasOwn(saved,'queueAhead'))saved.queueAhead=3
  Object.assign(mixSettings,saved)
}catch(error){logError(error.message)}
function autoStatus(value=''){
  $('auto-status').textContent=value
  $('auto-status').hidden=!value
}
function renderAuto(){
  const control=$('auto-toggle')
  control.textContent=autoSession?'Auto':'Manual'
  control.setAttribute('aria-pressed',String(Boolean(autoSession)))
}
function fillMixForm(settings){
  for(const input of $('mix-form').elements){
    if(!Object.hasOwn(settings,input.name))continue
    if(input.type==='checkbox')input.checked=settings[input.name]
    else input.value=settings[input.name]
  }
}
bind($('mix-settings'),()=>{fillMixForm(mixSettings);showDialog('mix-dialog')})
bind($('mix-defaults'),()=>fillMixForm(defaultMix))
$('mix-form').onsubmit=event=>{
  event.preventDefault()
  const next={}
  for(const input of event.currentTarget.elements){
    if(!Object.hasOwn(defaultMix,input.name))continue
    next[input.name]=input.type==='checkbox'?input.checked:input.type==='number'?input.valueAsNumber:input.value
  }
  mixSettings=next
  localStorage.setItem('pinkie-mix-settings',JSON.stringify(next))
  syncQueueAhead()
  void fillQueue()
  $('mix-dialog').close()
}
// Auto DJ keeps running when a track is loaded manually into the deck that is not on air;
// that track becomes the next one. The on-air deck (and both decks during a crossfade) stay protected.
function autoAllowsLoad(deck){
  if(!autoSession)return true
  if(deck===autoSession.deck||handoff){
    autoStatus(handoff?'Crossfade in progress. Try again in a moment.':deck.name+' is on air. Load the track into the other deck or add it to the queue.')
    return false
  }
  autoStatus()
  return true
}
// Auto/Manual survives a restart: the mode the DJ chose is saved; on start, Auto resumes after a countdown.
function saveAutoMode(on){try{localStorage.setItem('pinkie-auto-dj',on?'auto':'manual')}catch{}}
function savedAutoMode(){try{return localStorage.getItem('pinkie-auto-dj')==='auto'}catch{return false}}
function stopAuto(keepMode=false){
  cancelResume()
  if(!keepMode)saveAutoMode(false)
  if(!autoSession)return
  autoSession=null
  if(handoff){
    clearInterval(handoff.timer)
    for(const deck of [handoff.from,handoff.to])deck.channel.trim.gain.cancelScheduledValues(audio.currentTime)
    handoff.from.element.pause()
    crossfadePosition=decks.indexOf(handoff.to)
    crossfade()
    handoff=null
  }
  renderAuto()
  autoStatus()
}
function effectiveEnd(deck){
  const duration=deck.element.duration
  if(!mixSettings.trimSilence||!Number.isFinite(duration)||!deck.url||deck.youtube)return duration
  const url=deck.url,threshold=mixSettings.threshold
  if(deck.tailScan?.threshold!==threshold){
    const scan={threshold,end:null}
    deck.tailScan=scan
    void api['track-tail'](url,duration,threshold).then(end=>{scan.end=end}).catch(error=>logError(error.message))
  }
  return deck.tailScan.end??duration
}
function fadeCurve(value,curve){
  if(curve==='s')return value*value*(3-2*value)
  if(curve==='equal')return Math.sin(value*Math.PI/2)
  return value
}
function scheduleFade(deck,start,duration,curve,incoming){
  const gain=deck.channel.trim.gain
  const initial=incoming?0:1,final=incoming?1:0
  gain.cancelScheduledValues(audio.currentTime)
  gain.setValueAtTime(initial,audio.currentTime)
  if(duration<=0){gain.setValueAtTime(final,start);return}
  const values=Float32Array.from({length:128},(_,i)=>fadeCurve(incoming?i/127:1-i/127,curve))
  gain.setValueCurveAtTime(values,start,duration)
}
async function stationCandidates(session){
  const every=Number(mixSettings.stationEvery)||0
  if(every<1||(session.sinceID??0)<every)return []
  const ids=await api['sam-type']('I').catch(error=>{logError(error.message);return []})
  const fresh=ids.filter(track=>!recentPaths.includes(track.path))
  const pool=fresh.length?fresh:ids
  return pool.length?[pool[Math.floor(Math.random()*pool.length)]]:[]
}
async function prepareNext(session,deck){
  if(deck.url&&!deck.used)return true
  let candidates=queue.length?[...queue]:[]
  if(!candidates.length&&$('sam-rotation').checked){
    candidates=await api['sam-rotation'](recentIDs,Number($('rotation-category').value)||0)
    candidates=candidates.filter(track=>!recentPaths.includes(track.path))
  }
  // A Station ID goes first; if it cannot load, the music continues with the normal candidates.
  candidates=[...await stationCandidates(session),...candidates]
  for(const candidate of candidates){
    if(autoSession!==session)return false
    if(candidate.source==='youtube'){
      try{await loadYouTubeDeck(deck,candidate)}
      catch(error){playbackError(candidate,error);autoStatus('YouTube unavailable: '+candidate.name);const i=queue.indexOf(candidate);if(i>=0){queue.splice(i,1);renderQueue()};continue}
      deck.used=false
      const index=queue.indexOf(candidate)
      if(index>=0){queue.splice(index,1);renderQueue()}
      return true
    }
    let url
    try{url=await api.track(candidate.path)}catch(error){
      playbackError(candidate,error)
      if(queue.includes(candidate))autoStatus('File unavailable: '+candidate.name)
      continue
    }
    if(autoSession!==session){await api.release(url);return false}
    try{await loadDeck(deck,{...candidate,url})}
    catch(error){await api.release(url).catch(()=>{});autoStatus(error.message);continue}
    deck.used=false
    const index=queue.indexOf(candidate)
    if(index>=0){queue.splice(index,1);renderQueue()}
    return true
  }
  return false
}
function remember(deck){
  deck.used=true
  if(deck.path){recentPaths.push(deck.path);if(recentPaths.length>12)recentPaths.shift()}
  const type=deck.track?.songtype||'S'
  if(autoSession){
    if(type==='I')autoSession.sinceID=0
    else if(type==='S')autoSession.sinceID=(autoSession.sinceID??0)+1
  }
  logPlayed(deck)
}
// Writes historylist/songlist/requestlist like SAM, once per load of a SAM track.
// Title for the radio stream (Icecast): YouTube video titles without the video clutter,
// e.g. "Kaoma - Lambada (Official Video) 1989 HD" → "Kaoma - Lambada".
function radioTitle(name){
  const clutter=/official|video|audio|lyric|clip|subtit|letra|testo|visuali[sz]er|\bhd\b|\bhq\b|\b4k\b|\bmv\b/i
  let title=String(name||'').replace(/ · /g,' - ')
  title=title.replace(/\s*[([【]([^)\]】]*)[)\]】]/g,(all,inner)=>clutter.test(inner)?'':all)
  title=title.replace(/(\s+(\d{4}\s+)?(hd|hq|4k|full hd))+\s*$/i,'').replace(/\s*[|｜].*$/,'').replace(/\s{2,}/g,' ').trim()
  return title||String(name||'').trim()
}
function logPlayed(deck){
  const track=deck.track
  if(!deck.logged&&track&&(track.songtype==='S'||track.source==='youtube')){
    const title=track.source==='youtube'?radioTitle(track.name):(track.name||'').replace(/ · /g,' - ')
    if(title)void api['radio-title'](title).catch(()=>{})
  }
  if(!deck.logged&&track?.source==='youtube'){
    deck.logged=true
    if(track.requestID<0)void api['youtube-request-status'](-track.requestID,'played').catch(error=>logError(error.message))
    // Same cleaned title as on the radio stream; "Artist - Title" split on -, – or —.
    const clean=radioTitle(track.name)
    const split=clean.match(/^(.+?)\s+[-–—]\s+(.+)$/)
    void api['sam-played-external']({artist:split?split[1].trim():'',title:split?split[2].trim():clean,durationMs:track.durationMs,source:'youtube:'+track.videoId})
      .then(()=>{if(windowVisible('history'))void loadHistory()}).catch(error=>logError(error.message))
    return
  }
  if(deck.logged||!track?.songID)return
  deck.logged=true
  if(track.songtype==='S'){recentIDs.push(track.songID);if(recentIDs.length>50)recentIDs.shift()}
  void api['sam-played'](track.songID,track.requestID||0).then(()=>{if(windowVisible('history'))void loadHistory()}).catch(error=>logError(error.message))
}
// Requests go after earlier requests and before ordinary queued tracks.
function enqueueRequest(track){
  if(!track?.requestID)return
  if(queue.some(entry=>entry.requestID===track.requestID))return
  if(decks.some(deck=>deck.track?.requestID===track.requestID&&!deck.logged&&deck.url&&!deck.used))return
  const entry=track.source==='youtube'&&track.videoId
    // Website requests for songs not in the library: requestID is the negative youtube_requests id.
    ?{source:'youtube',videoId:track.videoId,name:track.name,durationMs:track.durationMs||0,path:'youtube:'+track.videoId,
      requestID:track.requestID,requester:track.requester||''}
    :{name:track.name,path:track.path,durationMs:track.durationMs,songID:track.songID??track.id,
      songtype:'S',requestID:track.requestID,requester:track.requester||''}
  const index=queue.findIndex(item=>!item.requestID)
  enqueue(entry,index<0?queue.length:index)
  if(!entry.requester&&entry.requestID>0)setTimeout(async()=>{
    // lib.php stores the TikTok name right after SAM's reply.
    const name=await api['sam-request-name'](entry.requestID).catch(()=>'')
    if(name){entry.requester=name;renderQueue()}
  },3000)
}
async function autoTick(session){
  if(autoSession!==session||session.busy||handoff)return
  session.busy=true
  try{
    const from=session.deck
    const to=decks.find(deck=>deck!==from)
    let end=effectiveEnd(from)
    const short=mixSettings.shortSeconds>0&&[from,to].some(deck=>Number.isFinite(deck.element.duration)&&deck.element.duration<=mixSettings.shortSeconds)
    const fadeOut=short||!mixSettings.fadeOut?0:mixSettings.outMs
    const fadeIn=short||!mixSettings.fadeIn?0:mixSettings.inMs
    const overlap=short?0:(mixSettings.mode==='fixed'?mixSettings.fixedMs:Math.max(fadeOut,fadeIn))/1000
    if(session.skip&&session.skip!==from)session.skip=null
    const skipping=session.skip===from&&!from.element.ended
    if(skipping){const now=from.element.currentTime+Math.max(overlap,1);if(!Number.isFinite(end)||end>now)end=now}
    if(!to.url||to.used){
      // Load the next track only near the end of the current one (like SAM), so late requests and
      // queue changes still make it. A Station ID that is due next loads at once, so it stays right
      // after the current song; YouTube needs time to cue (and maybe play an ad unheard), so it loads earlier.
      const remaining=Number.isFinite(end)?end-from.element.currentTime:NaN
      const lead=Math.max(2,Number(mixSettings.loadAhead)||5)+overlap
      const every=Number(mixSettings.stationEvery)||0
      const stationNext=every>0&&(session.sinceID??0)>=every
      const youtubeNext=queue[0]?.source==='youtube'
      const due=from.element.ended||from.element.paused||!Number.isFinite(remaining)||stationNext||remaining<=lead||(youtubeNext&&remaining<=Math.max(45,lead))
      if(!due)return
      if(Date.now()<session.retryAt)return
      if(!await prepareNext(session,to)){
        if(skipping){session.skip=null;autoStatus('Nothing to skip to: queue a track or connect your SAM library.');return}
        // Close to the end: retry sooner.
        session.retryAt=Date.now()+(Number.isFinite(remaining)&&remaining<lead+5?1000:5000)
        if(from.element.ended&&autoSession===session)autoStatus('Waiting for tracks in the queue.')
        return
      }
      return
    }
    if(autoSession!==session||(!skipping&&!from.element.ended&&(!Number.isFinite(end)||end-from.element.currentTime>overlap)))return
    to.element.currentTime=0
    try{await playDeck(to)}
    catch(error){
      // A YouTube track that will not start must not stop the radio: try it again later, play on.
      if(to.youtube&&to.track){
        const retry={source:'youtube',videoId:to.track.videoId,name:to.track.name,durationMs:to.track.durationMs,path:'youtube:'+to.track.videoId,
          requestID:to.track.requestID||0,requester:to.track.requester||'',retried:(to.track.retried||0)+1}
        to.used=true
        leaveYouTube(to)
        to.url=null
        if(retry.retried<2)enqueue(retry,Math.min(1,queue.length))
        autoStatus(error.message.replace(/^Error invoking remote method '[^']+': Error: /,'')+' Skipped for now.')
        return
      }
      throw error
    }
    if(autoSession!==session){to.element.pause();return}
    remember(to)
    session.deck=to
    session.skip=null
    const toValue=decks.indexOf(to)
    const duration=from.element.ended?0:skipping?Math.max(overlap,1):Math.max(0,Math.min(overlap,end-from.element.currentTime))
    const started=audio.currentTime
    const finish=()=>{
      crossfadePosition=toValue
      crossfade()
      from.element.pause()
      if(handoff){clearInterval(handoff.timer);handoff=null}
    }
    if(!duration)finish()
    else{
      const outDuration=skipping?duration:Math.min(duration,fadeOut/1000)
      const inDuration=Math.min(duration,fadeIn/1000)
      scheduleFade(from,started+duration-outDuration,outDuration,mixSettings.outCurve,false)
      scheduleFade(to,started,inDuration,mixSettings.inCurve,true)
      handoff={from,to,timer:setInterval(()=>{
        const progress=Math.min(1,(audio.currentTime-started)/duration)
        if(progress>=1)finish()
      },25)}
    }
    autoStatus()

  }catch(error){
    session.retryAt=Date.now()+5000
    autoStatus(error.message.replace(/^Error invoking remote method '[^']+': Error: /,''))
  }finally{session.busy=false}
}
// Play on a deck while Auto DJ is on: the deck on air resumes; the other deck (with a track loaded)
// is mixed in now with the usual crossfade, and Auto DJ continues from it.
async function autoPlay(deck){
  const session=autoSession
  if(handoff){autoStatus('Crossfade in progress.');return}
  const onAir=session.deck
  if(deck===onAir){
    if(deck.element.paused){await deckAudio(deck);await playDeck(deck);if(!deck.logged)remember(deck);autoStatus()}
    return
  }
  if(!deck.url){autoStatus('Load a track into '+deck.name+' first, or use ⏭ on '+onAir.name+'.');return}
  if(onAir.element.paused||onAir.element.ended){
    // Nothing on air: this deck simply becomes the one on air.
    session.deck=deck
    session.skip=null
    for(const item of decks)if(item!==deck)item.element.pause()
    await deckAudio(deck)
    crossfadePosition=decks.indexOf(deck)
    crossfade()
    await playDeck(deck)
    remember(deck)
    autoStatus()
    return
  }
  deck.used=false // the track loaded here is the next one
  session.skip=onAir
  session.retryAt=0
  autoStatus('Mixing into '+deck.name+'…')
}
bind($('auto-toggle'),async()=>{
  if(resumeTimer){cancelResume();saveAutoMode(false);autoStatus('Auto DJ start cancelled. Studio stays in Manual.');return}
  if(autoSession){stopAuto();return}
  await startAutoDJ()
})
async function startAutoDJ(){
  saveAutoMode(true)
  if(audio?.state==='suspended')await audio.resume().catch(()=>{})
  const deck=decks.find(item=>!item.element.paused&&!item.element.ended)||decks.find(item=>item.url&&!item.used)||decks[0]
  const session={deck,busy:true,retryAt:0}
  autoSession=session
  renderAuto()
  autoStatus()
  try{
    if((!deck.url||deck.used)&&deck.element.paused&&!await prepareNext(session,deck))throw Error('Queue a track or connect your SAM library.')
    if(autoSession!==session)return
    for(const item of decks)if(item!==deck)item.element.pause()
    await deckAudio(deck)
    crossfadePosition=decks.indexOf(deck)
    crossfade()
    await playDeck(deck)
    if(autoSession!==session){deck.element.pause();return}
    remember(deck)
    autoStatus()
  }catch(error){
    // Nothing to play yet: Auto DJ stays on and tries again every 10 s.
    if(autoSession===session){
      session.waiting=true
      session.retryAt=Date.now()+10000
      autoStatus(error.message.replace(/^Error invoking remote method '[^']+': Error: /,'')+' Auto DJ is waiting and tries again every 10 s.')
    }
  }
  finally{session.busy=false}
}
setInterval(()=>{
  const session=autoSession
  if(!session)return
  if(session.waiting){
    if(!session.busy&&Date.now()>=session.retryAt){autoSession=null;void startAutoDJ()}
    return
  }
  void autoTick(session)
},150)

// ---- start-up: requests, history and queue first; then, if Auto was on, a 5 s countdown ----
var resumeTimer=null
function cancelResume(){
  if(!resumeTimer)return
  clearInterval(resumeTimer)
  resumeTimer=null
  renderAuto()
}
async function seedRecent(){
  // The last plays from SAM's history, so the rotation does not repeat them right after a restart.
  if(!settings.sam?.host)return
  try{
    const items=await api['sam-history'](50)
    for(const item of items.slice().reverse()){
      if(item.songtype==='S'&&Number.isSafeInteger(item.id)&&item.id>0&&!recentIDs.includes(item.id)){recentIDs.push(item.id);if(recentIDs.length>50)recentIDs.shift()}
      if(item.path&&!recentPaths.includes(item.path)){recentPaths.push(item.path);if(recentPaths.length>12)recentPaths.shift()}
    }
  }catch(error){logError(error.message)}
}
// Website requests for YouTube songs (youtube_requests in the SAM database), checked every 10 s.
let youtubeRequestBusy=false
async function pollYouTubeRequests(startup=false){
  if(youtubeRequestBusy||!settings.sam?.host)return
  youtubeRequestBusy=true
  try{
    for(const item of await api['youtube-requests'](startup)){
      enqueueRequest({source:'youtube',videoId:item.videoId,name:item.name,durationMs:item.durationMs,requestID:-item.id,requester:item.requester})
    }
  }catch(error){logError(error.message)}
  finally{youtubeRequestBusy=false}
}
setInterval(()=>void pollYouTubeRequests(),10000)
async function recoverSession(){
  autoStatus('Loading requests, history and queue…')
  await Promise.allSettled([startRequests(),loadCategories(),pollYouTubeRequests(true)])
  await Promise.allSettled([loadHistory(),seedRecent()])
  await fillQueue()
  autoStatus()
  if(!savedAutoMode()||autoSession)return
  let left=5
  const tick=()=>{
    if(left<=0){
      cancelResume()
      autoStatus()
      void startAutoDJ()
      return
    }
    $('auto-toggle').textContent='Auto in '+left
    $('auto-toggle').setAttribute('aria-pressed','true')
    autoStatus('Auto DJ resumes playback in '+left+' s. Click the button to stay in Manual.')
    left--
  }
  tick()
  resumeTimer=setInterval(tick,1000)
}
async function startRequests(){
  try{for(const track of await api['requests-ready']())enqueueRequest(track)}
  catch(error){logError(error.message)}
  void loadFxPad()
}
// Special FX deck: SAM Station IDs (songtype I) and Sound FX (songtype X) on their own mixer channel,
// with its own output, volume and ducker, like Deck A/B.
let fxPlayer=null, fxActive=null
const fxElement=new Audio()
async function fxChannel(){
  await audioGraph()
  if(!fxPlayer){
    fxPlayer={element:fxElement,url:null}
    fxPlayer.ready=channel('SpecialFX',audio.createMediaElementSource(fxElement),null,'fx').then(async item=>{
      item.ducker=true
      fxPlayer.channel=item
      await restoreMix(item,savedDeckMix.SpecialFX)
      renderMixer()
      syncFxControls()
    })
  }
  await fxPlayer.ready
  return fxPlayer
}
function syncFxControls(){
  const item=fxPlayer?.channel
  const volume=item?item.gain.gain.value:(Number.isFinite(savedDeckMix.SpecialFX?.volume)?savedDeckMix.SpecialFX.volume:1)
  $('fx-volume').value=volume
  $('fx-volume-value').value=Math.round(volume*100)+'%'
  const ducker=item?item.ducker:savedDeckMix.SpecialFX?Boolean(savedDeckMix.SpecialFX.ducker):true
  $('fx-ducker').setAttribute('aria-pressed',String(ducker))
}
function refreshFxOutput(){
  $('fx-routing').replaceChildren()
  outputPicker($('fx-routing'),'Special FX',asyncLoad=>asyncLoad?fxChannel().then(player=>player.channel):fxPlayer?.channel,savedDeckMix.SpecialFX?.outputId)
}
function renderFxState(){
  const playing=!fxElement.paused&&!fxElement.ended
  $('fx-title').textContent=playing&&fxActive?fxActive.name:'Ready'
  $('fx-deck').classList.toggle('fx-playing',playing)
  for(const control of $('fx-pad').querySelectorAll('.fx-button'))control.classList.toggle('active',playing&&control.dataset.path===fxActive?.path)
}
function syncFxTime(){
  const {duration,currentTime}=fxElement
  $('fx-time').value=fxActive&&Number.isFinite(duration)?formatTime(currentTime)+' / '+formatTime(duration):''
}
for(const event of ['playing','pause','ended','emptied'])fxElement.addEventListener(event,renderFxState)
for(const event of ['timeupdate','durationchange','emptied'])fxElement.addEventListener(event,syncFxTime)
function stopFx(){fxElement.pause();fxElement.currentTime=0;renderFxState()}
async function playFx(track){
  // Clicking the effect that is playing stops it.
  if(fxActive?.path===track.path&&!fxElement.paused&&!fxElement.ended){stopFx();return}
  const player=await fxChannel()
  const url=await api.track(track.path)
  fxElement.pause()
  const old=player.url
  player.url=url
  fxActive=track
  fxElement.src=url
  if(old)await api.release(old).catch(()=>{})
  try{await fxElement.play()}catch(error){playbackError(track,error);throw error}
}
$('fx-stop').onclick=stopFx
$('fx-volume').oninput=async()=>{
  const value=Number($('fx-volume').value)
  $('fx-volume-value').value=Math.round(value*100)+'%'
  const player=await fxChannel()
  player.channel.gain.gain.value=value
  saveWorkspace()
  renderMixer()
}
$('fx-ducker').onclick=async()=>{
  const player=await fxChannel()
  player.channel.ducker=!player.channel.ducker
  syncFxControls()
  saveWorkspace()
  renderMixer()
}
let fxLoad=0
async function loadFxPad(){
  const request=++fxLoad
  const pad=$('fx-pad')
  let items=[]
  if(settings.sam?.host)try{items=await api['sam-type']('X')}catch(error){logError(error.message)}
  if(request!==fxLoad)return
  pad.replaceChildren()
  if(!items.length){const empty=document.createElement('p');empty.className='fx-empty';empty.textContent='No Sound FX (type X) in the SAM library.';pad.append(empty)}
  for(const item of items.slice(0,60)){
    const control=button(pad,item.title||item.name,()=>playFx(item))
    control.className='fx-button'
    control.dataset.path=item.path
    control.title=item.name+(item.durationMs?' · '+formatTime(item.durationMs/1000):'')
  }
  syncFxControls()
  refreshFxOutput()
  renderFxState()
}
let catalog=[], visibleTracks=100, catalogRequest=0
const searchable=value=>value.normalize('NFD').replace(/\p{M}/gu,'').toLocaleLowerCase('ro')
// Library view: 'type:S' (music), 'type:I' (station IDs), 'type:X' (sound FX) … or 'cat:<id>'.
const libraryView=()=>$('category').value||'type:S'
function renderCatalog(){
  const terms=searchable($('query').value.trim()).split(/\s+/).filter(Boolean)
  const view=libraryView(), type=view.startsWith('type:')?view.slice(5):''
  const matches=catalog.filter(item=>(!type||item.songtype===type)&&terms.every(term=>item.searchKey.includes(term)))
  $('tracks').replaceChildren()
  for(const item of matches.slice(0,visibleTracks)){
    const box=row($('tracks'),item.name)
    box.classList.add('search-result','list-row')
    box.title=item.name
    const duration=document.createElement('time')
    duration.className='length'
    duration.textContent=item.durationMs?formatTime(item.durationMs/1000):'—'
    box.append(duration)
    makeDraggable(box,item)
    trackRow(box,'library',item)
  }
  $('catalog-more').hidden=matches.length<=visibleTracks
  const query=$('query').value.trim()
  if(!matches.length&&query.length>=3&&!view.startsWith('type:I')&&!view.startsWith('type:X'))scheduleYouTubeFallback(query)
  $('catalog-status').textContent=matches.length?formatTotal(matches.length,matches.reduce((sum,item)=>sum+(item.durationMs||0),0)):'No matching tracks.'
}
let catalogSource=''
async function loadCatalog(force=false){
  const request=++catalogRequest
  $('catalog-refresh').disabled=true
  $('catalog-status').textContent='Loading…'
  try{
    const view=libraryView(), category=view.startsWith('cat:')?Number(view.slice(4)):0
    const source=category?'cat:'+category:'all'
    if(source===catalogSource&&catalog.length&&!force){visibleTracks=100;renderCatalog();return}
    const rows=category?await api['sam-category'](category):await api.sam()
    if(request!==catalogRequest)return
    catalogSource=source
    catalog=rows.map(item=>({...item,searchKey:searchable(item.name)}))
    visibleTracks=100
    renderCatalog()
  }catch(error){
    if(request!==catalogRequest)return
    catalog=[]
    $('tracks').replaceChildren()
    $('catalog-more').hidden=true
    logError(error.message)
    $('catalog-status').textContent=error.message.replace(/^Error invoking remote method '[^']+': Error: /,'')
  }finally{if(request===catalogRequest)$('catalog-refresh').disabled=false}
}
$('query').oninput=()=>{visibleTracks=100;renderCatalog()}
bind($('catalog-more'),()=>{visibleTracks+=100;renderCatalog()})
$('catalog-refresh').onclick=()=>{void loadCatalog(true);void loadCategories()}
$('category').onchange=()=>{try{localStorage.setItem('pinkie-library-category',$('category').value)}catch{};renderTree();void loadCatalog()}
// SAM-like tree: Library (by song type) and Categories, from the hidden view selector.
function renderTree(){
  const tree=$('library-tree'), select=$('category')
  tree.replaceChildren()
  for(const group of select.querySelectorAll('optgroup')){
    const heading=document.createElement('small')
    heading.textContent=group.label
    tree.append(heading)
    for(const option of group.children){
      const item=document.createElement('button')
      item.type='button'
      item.className='tree-item'
      item.style.paddingLeft=(6+12*Number(option.dataset.depth||0))+'px'
      item.setAttribute('aria-current',String(option.value===select.value))
      const icon=document.createElement('span'), name=document.createElement('span')
      icon.className='tree-icon'
      icon.textContent=option.dataset.icon||'▸'
      name.textContent=option.dataset.name||option.textContent.replace(/ \([\d,]+\)$/,'')
      item.append(icon,name)
      item.title=option.textContent.trim()
      item.onclick=()=>{select.value=option.value;select.onchange()}
      if(option.value.startsWith('cat:'))categoryDropTarget(item,Number(option.value.slice(4)),option.dataset.name||option.textContent.trim())
      tree.append(item)
    }
  }
}
function showTree(visible){
  document.querySelector('.catalog-panel').classList.toggle('tree-hidden',!visible)
  $('tree-toggle').setAttribute('aria-pressed',String(visible))
  try{localStorage.setItem('pinkie-library-tree',visible?'1':'0')}catch{}
}
$('tree-toggle').onclick=()=>showTree($('tree-toggle').getAttribute('aria-pressed')!=='true')
try{showTree(localStorage.getItem('pinkie-library-tree')!=='0')}catch{showTree(true)}
renderTree()
$('rotation-category').onchange=()=>{try{localStorage.setItem('pinkie-rotation-category',$('rotation-category').value)}catch{}}
// SAM category tree for the library filter and the Auto DJ rotation source.
let categoriesLoad=0
const typeNames={S:'Music',I:'Station IDs',X:'Sound FX'}
async function loadCategories(){
  const request=++categoriesLoad
  let items=[], types=[]
  if(settings.sam?.host)[items,types]=await Promise.all([
    api['sam-categories']().catch(error=>{logError(error.message);return []}),
    api['sam-types']().catch(error=>{logError(error.message);return []})])
  if(request!==categoriesLoad)return
  const label=item=>'\u2003'.repeat(item.depth)+item.name+' ('+item.songs.toLocaleString('en')+')'
  // Library: views by song type first (as in SAM), then the category tree.
  const library=$('category')
  let wanted=library.value
  try{wanted=localStorage.getItem('pinkie-library-category')||wanted}catch{}
  if(/^\d+$/.test(wanted||''))wanted='cat:'+wanted
  const typeGroup=document.createElement('optgroup'), categoryGroup=document.createElement('optgroup')
  typeGroup.label='Library'
  categoryGroup.label='Categories'
  const typeList=types.length?types:[{type:'S',count:0}]
  if(!typeList.some(item=>item.type==='S'))typeList.unshift({type:'S',count:0})
  typeGroup.append(...typeList.sort((a,b)=>(a.type==='S'?-1:b.type==='S'?1:a.type.localeCompare(b.type)))
    .map(item=>new Option((typeNames[item.type]||'Type '+item.type)+(item.count?' ('+item.count.toLocaleString('en')+')':''),'type:'+item.type)))
  categoryGroup.append(...items.map(item=>new Option(label(item),'cat:'+item.id)))
  for(const option of typeGroup.children)option.dataset.icon={S:'♪',I:'ID',X:'FX'}[option.value.slice(5)]||'•'
  items.forEach((item,index)=>{const option=categoryGroup.children[index];option.dataset.depth=String(item.depth);option.dataset.name=item.name;option.dataset.count=String(item.songs)})
  library.replaceChildren(typeGroup,...(items.length?[categoryGroup]:[]))
  library.value=[...library.options].some(option=>option.value===wanted)?wanted:'type:S'
  renderTree()
  // Auto DJ rotation: categories only (rotation always plays music).
  const rotation=$('rotation-category')
  let rotationWanted=rotation.value
  try{rotationWanted=rotationWanted||localStorage.getItem('pinkie-rotation-category')||''}catch{}
  rotation.replaceChildren(new Option('All songs',''),...items.map(item=>new Option(label(item),String(item.id))))
  rotation.value=items.some(item=>String(item.id)===rotationWanted)?rotationWanted:''
  void loadCatalog()
}
// History tab: what actually went on air, from SAM's historylist.
let historyLoad=0
// History refreshes while its window is on the visible desktop.
setInterval(()=>{if(windowVisible('history'))void loadHistory()},30000)
$('history-refresh').onclick=()=>void loadHistory()
async function loadHistory(){
  const request=++historyLoad, panel=$('history')
  let items
  try{items=settings.sam?.host?await api['sam-history'](500):[]}
  catch(error){
    if(request!==historyLoad)return
    panel.replaceChildren();row(panel,error.message.replace(/^Error invoking remote method '[^']+': Error: /,'')).classList.add('queue-placeholder');return
  }
  if(request!==historyLoad)return
  panel.replaceChildren()
  $('history-footer').textContent=formatTotal(items.length,items.reduce((sum,item)=>sum+(item.durationMs||0),0))
  if(!items.length){row(panel,'Nothing played in the last 24 hours.').classList.add('queue-placeholder');return}
  for(const item of items){
    const when=new Date(item.playedAt.replace(' ','T'))
    const valid=!Number.isNaN(when.getTime())
    const tag=item.songtype==='I'?'ID · ':item.songtype==='X'?'FX · ':item.requestID?'RQ · ':''
    const box=row(panel,tag+item.name+(item.requester?' — '+item.requester:''))
    box.classList.add('queue-row','history-row','list-row')
    const length=document.createElement('time')
    length.className='length'
    length.textContent=item.durationMs?formatTime(item.durationMs/1000):'—'
    box.append(length)
    box.classList.toggle('queue-request',Boolean(item.requestID))
    box.classList.toggle('history-jingle',item.songtype!=='S')
    box.title=item.path
    const time=document.createElement('time')
    time.className='eta'
    time.textContent=valid?when.toLocaleTimeString('ro-RO',{hour:'2-digit',minute:'2-digit',second:'2-digit'}):''
    box.prepend(time)
    if(item.songtype==='S'&&item.path){
      makeDraggable(box,{name:item.name,path:item.path,durationMs:item.durationMs,songID:item.id,songtype:'S'})
    }
    trackRow(box,'history',item)
  }
}

async function start(name){
  if(outputs.has(name))throw Error('This destination is already running.')
  if(keyPlatforms.has(name)&&!(settings[name]?.url&&settings[name]?.key))throw Error(name+': enter the server URL and stream key first (Live info).')
  await audioGraph()
  const canvas=document.createElement('canvas')
  dimensions(canvas,(settings[name]?.resolution||(name==='TikTok'?'1080x1920':'1920x1080'))==='1080x1920')
  draw(canvas)
  const fps=name==='TikTok'?60:30
  const captured=canvas.captureStream(fps)
  const stream=new MediaStream([...captured.getVideoTracks(),...program.stream.getAudioTracks()])
  const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8,opus',videoBitsPerSecond:name==='TikTok'?24000000:14000000,audioBitsPerSecond:256000})
  const output={canvas,recorder,captured,pending:0,stopping:false,chain:Promise.resolve()}
  outputs.set(name,output)
  output.starting=true
  updateLiveButtons()
  try{
    await api['stream-start'](name,{fps})
    output.starting=false
    updateLiveButtons()
    recorder.ondataavailable=({data})=>{
      if(!data.size||output.failed)return
      if(++output.pending>12){output.failed=true;logError(name+' · The encoder cannot keep up with the source.');stop(name);return}
      output.chain=output.chain.then(async()=>{
        if(!output.failed)await api['stream-data'](name,await data.arrayBuffer())
      }).catch(error=>{if(!output.failed){output.failed=true;logError(error.message);stop(name)}}).finally(()=>output.pending--)
    }
    recorder.onstop=async()=>{
      await output.chain
      captured.getTracks().forEach(track=>track.stop())
      await api['stream-stop'](name)
    }
    recorder.onerror=()=>{logError(name+' · Program capture failed.');stop(name)}
    recorder.start(200)
    
  }catch(error){
    outputs.delete(name)
    updateLiveButtons()
    captured.getTracks().forEach(track=>track.stop())
    await api['stream-stop'](name)
    throw error
  }
}
function stop(name){
  const output=outputs.get(name)
  if(!output||output.stopping)return
  output.stopping=true
  updateLiveButtons()
  if(output.recorder.state!=='inactive')output.recorder.stop()
}
api.onStreamExit(({name,message})=>{
  const output=outputs.get(name)
  if(output){output.failed=true;stop(name);output.captured.getTracks().forEach(track=>track.stop());outputs.delete(name)}
  updateLiveButtons()
  if(message!=='Encoder oprit.')logError(name+' · '+message)
})
api.onNotice(message=>{
  logError(message)
  if(/request/i.test(message)){$('request-status').textContent=message;$('request-status').hidden=false}
})
api.onRequest(track=>enqueueRequest(track))
const platformIcons={
  YouTube:'<rect x="2" y="5" width="20" height="14" rx="4" fill="#ff303d"/><path d="m10 8 6 4-6 4z" fill="white"/>',
  Twitch:'<path d="M4 2h18v13l-5 5h-4l-3 3v-3H4z" fill="#a970ff"/><path d="M7 4h13v10l-3 3h-5l-3 3v-3H7z" fill="#fff"/><path d="M12 7v5m4-5v5" stroke="#9146ff" stroke-width="2"/>',
  Kick:'<rect x="2" y="2" width="20" height="20" rx="4" fill="#53fc18"/><path d="M7 6h3v4h1.5l2-2H16V6h2v3.5L16 11.5v1L18 14.5V18h-2v-2h-2.5l-2-2H10v4H7z" fill="#0b0e0f"/>',
  TikTok:'<path d="M14 3h3c.3 2.4 1.8 4 4 4v3a9 9 0 0 1-4-1.3V16a6 6 0 1 1-6-6v3a3 3 0 1 0 3 3z" fill="white"/><path d="M16 4c.5 2 2 3 4 3" fill="none" stroke="#25f4ee" stroke-width="1.2"/>'
}
let accountActionPending=false
// Platform accounts in the header: the platforms side by side, separated. A connected one opens its
// broadcast settings; one that is not connected starts the sign-in.
function renderAccountPicker(accounts){
  const bar=$('account-bar')
  bar.replaceChildren()
  for(const name of platforms){
    const slot=document.createElement('button')
    slot.type='button'
    slot.className='account-slot'
    slot.classList.toggle('connected',Boolean(accounts[name]))
    slot.title=accounts[name]?name+' · '+accounts[name]+' (broadcast settings)':'Connect '+name
    slot.setAttribute('aria-label',slot.title)
    slot.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true">'+platformIcons[name]+'</svg>'
    const label=document.createElement('span')
    label.textContent=accounts[name]||'Connect'
    slot.append(label)
    slot.addEventListener('click',async()=>{
      if(accountActionPending)return
      if(accounts[name]){showBroadcast(name);return}
      accountActionPending=true
      for(const item of bar.querySelectorAll('button'))item.disabled=true
      $('account-feedback').textContent='Authorize '+name+' in your browser…'
      try{
        await api.login(name)
        localStorage.setItem('pinkie-account-platform',name)
        $('account-feedback').textContent=''
        await renderAccounts()
      }catch(error){
        logError(error.message)
        $('account-feedback').textContent=error.message.replace(/^Error invoking remote method '[^']+': Error: /,'')
        $('account-feedback').title=$('account-feedback').textContent
      }finally{
        accountActionPending=false
        for(const item of bar.querySelectorAll('button'))item.disabled=false
      }
    })
    bar.append(slot)
  }
}
// Connected platforms: accounts from main for YouTube/Twitch, the saved URL + key for TikTok/Kick.
async function linkedAccounts(){
  const accounts=await api.accounts()
  const linked={}
  for(const name of platforms)linked[name]=accounts[name]||''
  return linked
}
// Can this platform go live now? Account (or a manual URL + key under Advanced); TikTok needs its pasted key.
function canGoLive(name,accounts){
  const manual=Boolean(settings[name]?.url&&settings[name]?.key)
  return keyPlatforms.has(name)?manual:Boolean(accounts[name])||manual
}
function liveButtonState(name){
  const output=outputs.get(name)
  if(!output)return {text:'LIVE',on:false,busy:false}
  if(output.starting)return {text:'STARTING…',on:true,busy:true}
  if(output.stopping)return {text:'STOPPING…',on:true,busy:true}
  return {text:'STOP',on:true,busy:false}
}
function updateLiveButtons(){
  for(const control of document.querySelectorAll('.live-toggle')){
    const state=liveButtonState(control.dataset.platform)
    control.textContent=state.text
    control.disabled=state.busy||(!state.on&&control.dataset.connected!=='1')
    control.classList.toggle('on-air',state.on)
    control.setAttribute('aria-pressed',String(state.on))
    control.title=state.on?'Stop the live on '+control.dataset.platform:'Go live on '+control.dataset.platform
  }
  for(const card of document.querySelectorAll('#accounts .account-card')){
    const state=liveButtonState(card.dataset.platform)
    card.classList.toggle('on-air',state.on&&!state.busy)
  }
}
async function renderAccounts(){
  const accounts=await linkedAccounts()
  renderAccountPicker(accounts)
  $('accounts').replaceChildren()
  for(const name of platforms){
    const box=row($('accounts'),name+' · '+(accounts[name]||'Not connected'))
    box.dataset.platform=name
    box.classList.add('account-card')
    const actions=document.createElement('div')
    actions.className='account-actions'
    box.append(actions)
    // Same buttons, same order, for every platform: Connect/Disconnect · Live info · LIVE/STOP.
    if(!accounts[name])button(actions,'Connect',async()=>{
      try{await api.login(name);localStorage.setItem('pinkie-account-platform',name)}
      catch(error){logError(name+' · '+error.message);alert(error.message.replace(/^Error invoking remote method '[^']+': Error: /,''))}
      await renderAccounts();showBroadcast(name)
    })
    else button(actions,'Disconnect',async()=>{await api.logout(name);await renderAccounts();showBroadcast(name)})
    button(actions,'Live info',()=>openLiveInfo(name)).disabled=!accounts[name]
    const live=button(actions,'LIVE',async()=>{
      const ask=settings.General?.confirmLive!==false
      if(outputs.has(name)){
        if(!ask||confirm('Stop the live on '+name+'?'))stop(name)
        return
      }
      if(ask&&!confirm('Go live on '+name+'?'))return
      try{await start(name)}catch(error){logError(name+' · '+error.message);alert(error.message.replace(/^Error invoking remote method '[^']+': Error: /,''))}
    })
    live.className='live-toggle'
    live.dataset.platform=name
    live.dataset.connected=canGoLive(name,accounts)?'1':''
  }
  updateLiveButtons()
}
const groups={
  General:{hideFromCapture:'Hide Pinkie Studio from display and game (monitor) capture',confirmLive:'Ask for confirmation on LIVE and STOP'},
  sam:{host:'Server MySQL',port:'Port',database:'Database',user:'Username',password:'Password',artistMinutes:'Artist separation (minutes)',titleMinutes:'Title separation (minutes)',reqEnabled:'Accept SAM-compatible requests (/req/)',reqPort:'Request port',reqAllow:'Allowed request IPs (comma separated)'},
  YouTube:{liveTitle:'Live title',liveDescription:'Description',liveCategory:'Category',livePrivacy:'Visibility',liveTags:'Tags (comma separated)',hevc:'NVENC H.265',videoKbps:'Video kbps',audioKbps:'Audio kbps',resolution:'Resolution & orientation',apiKey:'Data API key (music search)',embedReferrer:'Embed referrer (your website)',clientId:'OAuth Client ID',clientSecret:'OAuth Client Secret',streamId:'Existing stream ID',url:'URL RTMP(S)',key:'Stream key'},
  Twitch:{liveTitle:'Live title',liveCategory:'Category',liveTags:'Tags (comma separated, max 10)',liveLanguage:'Stream language',hevc:'NVENC H.265',videoKbps:'Video kbps',audioKbps:'Audio kbps',resolution:'Resolution & orientation',clientId:'OAuth Client ID',url:'URL RTMP(S)',key:'Stream key'},
  TikTok:{chatUser:'TikTok @username (for the live chat)',url:'URL RTMP(S)',key:'Stream key',hevc:'NVENC H.265',videoKbps:'Video kbps',audioKbps:'Audio kbps',resolution:'Resolution & orientation',clientId:'Login Kit Client Key',clientSecret:'Login Kit Client Secret',callbackPort:'Callback port'},
  Kick:{liveTitle:'Live title',liveCategory:'Category',liveTags:'Tags (comma separated, max 10)',hevc:'NVENC H.265',videoKbps:'Video kbps',audioKbps:'Audio kbps',resolution:'Resolution & orientation',clientId:'Client ID',clientSecret:'Client Secret',callbackPort:'Callback port',url:'URL RTMP(S)',key:'Stream key'}
}
// Fields for one's own OAuth app or a manual stream key: hidden under "Advanced".
const advancedFields={YouTube:['clientId','clientSecret','streamId','url','key'],Twitch:['clientId','url','key'],Kick:['clientId','clientSecret','callbackPort','url','key'],TikTok:['clientId','clientSecret','callbackPort']}
const youtubeCategories=[['1','Film & Animation'],['2','Autos & Vehicles'],['10','Music'],['15','Pets & Animals'],['17','Sports'],['19','Travel & Events'],['20','Gaming'],['22','People & Blogs'],['23','Comedy'],['24','Entertainment'],['25','News & Politics'],['26','Howto & Style'],['27','Education'],['28','Science & Technology'],['29','Nonprofits & Activism']]
const outputChoices={
  'YouTube.liveCategory':youtubeCategories,
  'YouTube.livePrivacy':[['public','Public'],['unlisted','Unlisted'],['private','Private']],
  'Twitch.liveLanguage':[['ro','Română'],['en','English'],['es','Español'],['it','Italiano'],['fr','Français'],['de','Deutsch'],['pt','Português'],['other','Other']],
  videoKbps:[['3000','3000'],['6000','6000'],['12000','12000']],
  audioKbps:[['128','128'],['192','192'],['256','256']],
  resolution:[['1080x1920','1080 × 1920 · Vertical'],['1920x1080','1920 × 1080 · Landscape']]
}
function outputDefaults(platform){
  return platform==='TikTok'
    ? {videoKbps:'12000',audioKbps:'256',resolution:'1080x1920'}
    : {videoKbps:'6000',audioKbps:'192',resolution:'1920x1080',liveCategory:'10',livePrivacy:'public',liveLanguage:'ro'}
}
function renderSettings(){
  for(const [group,fields] of Object.entries(groups)){
    const details=document.createElement('details'), summary=document.createElement('summary')
    details.className='settings'
    details.dataset.group=group
    details.open=false
    summary.textContent=group==='sam'?'SAM Broadcaster':group
    if(group==='General'){
      const help=document.createElement('p')
      help.className='settings-help'
      help.textContent='Hiding Studio from capture keeps its window out of a monitor capture (for example a game captured as the whole monitor). Studio still shows normally on your screen.'
      details.append(help)
    }
    details.append(summary)
    let advanced=null
    for(const [key,title] of Object.entries(fields)){
      const choices=outputChoices[group+'.'+key]||outputChoices[key]
      const input=document.createElement(choices?'select':'input'),label=document.createElement('label')
      input.name=group+'.'+key
      if(!choices)input.type=['hevc','reqEnabled','hideFromCapture','confirmLive'].includes(key)?'checkbox':['password','clientSecret','key','apiKey'].includes(key)?'password':'text'
      const value=settings[group]?.[key]
      if(choices){
        input.replaceChildren(...choices.map(([option,text])=>new Option(text,option)))
        input.value=choices.some(([option])=>option===String(value))?String(value):outputDefaults(group)[key]
      }else if(key==='hevc')input.checked=value??(group==='TikTok')
      else if(key==='reqEnabled'||key==='hideFromCapture')input.checked=value===true
      else if(key==='confirmLive')input.checked=value!==false
      else input.value=value??(group==='sam'&&key==='port'?'3306':group==='sam'&&key==='database'?'samdb':group==='sam'&&key==='artistMinutes'?'45':group==='sam'&&key==='titleMinutes'?'120':group==='sam'&&key==='reqPort'?'1221':group==='TikTok'&&key==='callbackPort'?'17856':group==='Kick'&&key==='callbackPort'?'17857':'')
      label.append(title,input)
      if((group==='Twitch'||group==='Kick')&&key==='liveCategory')twitchCategoryField(input,label,{platform:group})
      if(advancedFields[group]?.includes(key)){
        if(!advanced){
          advanced=document.createElement('details')
          advanced.className='settings-advanced'
          const heading=document.createElement('summary')
          heading.textContent='Advanced · own app or manual stream key'
          const note=document.createElement('p')
          note.textContent='Leave empty to use Pinkie Studio\'s own app: just press Connect. A manual URL + stream key overrides the account.'
          advanced.append(heading,note)
          details.append(advanced)
        }
        advanced.append(label)
      }else details.append(label)
    }
    if(group==='YouTube'||group==='Twitch'){
      const help=document.createElement('p')
      help.className='settings-help'
      help.textContent=group==='YouTube'
        ?'Authorize YouTube in Accounts & broadcast. On Start, Pinkie Studio uses its own reusable stream key and creates the broadcast with this title, description, category, tags and visibility (auto start and stop).'
        :'Authorize Twitch in Accounts & broadcast. On Start (and with “Update live info”), the title, category, tags and language are set on your channel; the stream key is taken automatically.'
      details.insertBefore(help,summary.nextSibling)
    }
    if(group==='Kick'){
      const help=document.createElement('p')
      help.className='settings-help'
      help.textContent='Connect Kick in Accounts & broadcast. On LIVE, the title, category and tags are set on your channel and the stream URL and key are taken automatically.'
      details.insertBefore(help,summary.nextSibling)
    }
    if(group==='TikTok'){
      const help=document.createElement('p')
      help.textContent='Connect TikTok in Accounts & broadcast. For direct broadcast, paste the RTMP(S) URL and stream key from TikTok (Accounts & broadcast → TikTok → Live info).'
      details.insertBefore(help,summary.nextSibling)
    }
    if(group==='sam'){
      const help=document.createElement('p')
      help.textContent='Requests: Studio answers GET /req/?songID=… exactly like SAM, only for the listed IPs. Use another port while SAM Broadcaster is running. The MySQL user needs INSERT/UPDATE on requestlist, historylist and songlist.'
      details.append(help)
      const feedback=document.createElement('p')
      feedback.setAttribute('role','status')
      button(details,'Test connection',async()=>{
        feedback.textContent='Checking the SAM library…'
        try{feedback.textContent=await api['sam-test'](readSettings().sam)}
        catch(error){feedback.textContent=error.message.replace(/^Error invoking remote method '[^']+': Error: /,'')}
      })
      details.append(feedback)
    }
    $('fields').append(details)
  }
  renderLiveSettings()
}
// Twitch category: type to search Twitch, pick from the list (the id is stored next to the name).
function twitchCategoryField(input,label,options={}){
  const platform=options.platform||'Twitch'
  const listId=options.listId||platform.toLowerCase()+'-category-list'
  input.setAttribute('list',listId)
  input.placeholder='Type to search '+platform+' categories…'
  const list=document.createElement('datalist'), id=document.createElement('input')
  list.id=listId
  id.type='hidden'
  if(options.key)id.dataset.key=options.key
  else id.name=platform+'.liveCategoryId'
  id.value=options.value??settings[platform]?.liveCategoryId??''
  const found=new Map(input.value&&id.value?[[input.value,id.value]]:[])
  const hint=document.createElement('small')
  hint.className='field-hint'
  label.append(list,id,hint)
  let timer=null
  input.addEventListener('input',()=>{
    id.value=found.get(input.value)||''
    hint.textContent=id.value||!input.value?'':'Pick a category from the list.'
    clearTimeout(timer)
    timer=setTimeout(async()=>{
      const query=input.value.trim()
      if(query.length<2||found.has(query))return
      try{
        const items=await api[platform==='Kick'?'kick-categories':'twitch-categories'](query)
        for(const item of items)found.set(item.name,item.id)
        list.replaceChildren(...items.map(item=>new Option(item.name,item.name)))
        id.value=found.get(input.value)||''
      }catch(error){hint.textContent=error.message.replace(/^Error invoking remote method '[^']+': Error: /,'')}
    },350)
  })
  input.addEventListener('change',()=>{id.value=found.get(input.value)||'';hint.textContent=id.value||!input.value?'':'Pick a category from the list.'})
}
function readSettings(){
  const next={}
  for(const input of $('fields').querySelectorAll('input, select, textarea')){
    if(!input.name)continue
    const [group,key]=input.name.split('.')
    const value=input.type==='checkbox'?input.checked:input.value.trim()
    next[group] ??= {}
    next[group][key]=value
  }
  return next
}
$('settings').onsubmit=async event=>{
  event.preventDefault()
  const next=readSettings()
  try{await api.save(next);settings=next;renderLiveSettings();void renderAccounts();void loadCatalog(true);void loadCategories();void startRequests();$('preferences').close();}catch(error){logError(error.message)}
}
function openSource(kind){
  for(const section of $('source-dialog').querySelectorAll('[data-source]'))section.hidden=section.dataset.source!==kind
  $('source-title').textContent='Add · '+$('source-kind').querySelector('[value="'+kind+'"]').textContent
  $('source-status').textContent=''
  if(kind==='game'&&$('game-mode').value==='app')fillGameApps()
  if($('mixer-dialog').open){if(!$('source-dialog').open)$('source-dialog').showModal()}
  else showDialog('source-dialog')
}
for(const option of $('source-kind').options){
  button($('source-menu'),option.text,()=>{
    $('source-menu').hidePopover()
    if(LIVE_OVERLAYS[option.value])return addLiveOverlay(option.value)
    openSource(option.value)
  })
}

const mainArea=document.querySelector('main')
renderQueue()
function showDialog(id){
  for(const dialog of document.querySelectorAll('dialog[open]'))if(dialog.id!==id)dialog.close()
  if(!$(id).open)$(id).showModal()
}
// Settings, XSplit style: General · Audio · Hotkeys · SAM Broadcaster · Accounts (YouTube, Twitch, TikTok, Kick).
const accountPlatforms=['YouTube','Twitch','TikTok','Kick']
let settingsAccount='YouTube'
function showSettings(group){
  if(accountPlatforms.includes(group)){settingsAccount=group;group='Accounts'}
  const tab=group==='Accounts'?settingsAccount:group
  $('audio-settings').hidden=group!=='Audio'
  $('hotkey-settings').hidden=group!=='Hotkeys'
  $('account-tabs').hidden=group!=='Accounts'
  $('account-status').hidden=group!=='Accounts'
  $('settings').hidden=group==='Audio'||group==='Hotkeys'
  for(const section of $('fields').children){
    section.hidden=section.dataset.group!==tab
    section.open=!section.hidden
  }
  for(const button of $('tabs').children)button.setAttribute('aria-pressed',String(button.dataset.group===group))
  for(const button of $('account-tabs').children)button.setAttribute('aria-pressed',String(button.dataset.group===settingsAccount))
  if(group==='Hotkeys')renderHotkeys()
  if(group==='Accounts')void renderAccountStatus()
  showDialog('preferences')
}
for(const [group,label] of [['General','General'],['Audio','Audio'],['Hotkeys','Hotkeys'],['sam','SAM Broadcaster'],['Accounts','Accounts'],['TTS','TTS'],['Alerts','Alerts'],['Boards','Gift Jar & Top likes']]){
  const tab=button($('tabs'),label,()=>showSettings(group))
  tab.dataset.group=group
}
for(const name of accountPlatforms){
  const tab=button($('account-tabs'),name,()=>showSettings(name))
  tab.dataset.group=name
  tab.innerHTML=(platformIcons[name]?'<svg viewBox="0 0 24 24" aria-hidden="true">'+platformIcons[name]+'</svg>':'')+'<span>'+name+'</span>'
}
// The account line at the top of each platform (like XSplit's Sharing tab).
async function renderAccountStatus(){
  const name=settingsAccount, box=$('account-status')
  box.replaceChildren()
  const accounts=await api.accounts().catch(()=>({}))
  const label=document.createElement('span')
  label.className='account-line'
  label.innerHTML=(platformIcons[name]?'<svg viewBox="0 0 24 24" aria-hidden="true">'+platformIcons[name]+'</svg>':'')
  const text=document.createElement('span')
  text.textContent=name+' · '+(accounts[name]||'Not connected')
  label.append(text)
  box.append(label)
  if(accounts[name])button(box,'Disconnect',async()=>{await api.logout(name);await renderAccounts();void renderAccountStatus()})
  else button(box,'Connect',async()=>{
    try{await api.login(name)}catch(error){alert(error.message.replace(/^Error invoking remote method '[^']+': Error: /,''))}
    await renderAccounts();void renderAccountStatus()
  })
  button(box,'Live info',()=>openLiveInfo(name)).disabled=!accounts[name]
}
for(const control of document.querySelectorAll('[data-close]'))bind(control,()=>control.closest('dialog').close())
// ---- Live info: title, category, tags… for Twitch and YouTube, saved and (optionally) applied now ----
const liveFieldDefs={
  YouTube:[['liveTitle','Live title','text',100],['liveDescription','Description','textarea',5000],['liveCategory','Category','select'],['liveTags','Tags (comma separated)','text',500]],
  Twitch:[['liveTitle','Live title','text',140],['liveCategory','Category','twitch'],['liveTags','Tags (comma separated, max 10)','text',300],['liveLanguage','Stream language','select']],
  Kick:[['liveTitle','Live title','text',140],['liveCategory','Category','kick'],['liveTags','Tags (comma separated, max 10)','text',300],['url','Stream URL (RTMPS) · optional','url',300],['key','Stream key · optional','secret',300]],
  TikTok:[['url','Server URL (RTMP / RTMPS)','url',300],['key','Stream key','secret',300]]
}
const liveHints={
  TikTok:'TikTok has no API for the LIVE title, topic or stream key: set the title in TikTok LIVE Studio or the app, and paste the Server URL and Stream key from TikTok LIVE Studio / LIVE Center here (TikTok changes the key from time to time).',
  Kick:'The stream URL and key are taken from your Kick account automatically. Fill them in only to use different ones.'
}
let livePlatform=null
function liveStatus(text){$('live-status').textContent=text||''}
function openLiveInfo(platform){
  livePlatform=platform
  $('live-heading').textContent='Live info · '+platform
  const box=$('live-fields'), current=settings[platform]||{}
  box.replaceChildren()
  // TikTok has nothing to update while live: only "Save".
  $('live-form').querySelector('button[type="submit"]').hidden=platform==='TikTok'
  if(liveHints[platform]){
    const note=document.createElement('p')
    note.className='live-note'
    note.textContent=liveHints[platform]
    box.append(note)
  }
  for(const [key,title,kind,max] of liveFieldDefs[platform]){
    const label=document.createElement('label')
    let input
    if(kind==='select'){
      const choices=outputChoices[platform+'.'+key]
      input=document.createElement('select')
      input.replaceChildren(...choices.map(([value,text])=>new Option(text,value)))
      input.value=choices.some(([value])=>value===String(current[key]))?String(current[key]):outputDefaults(platform)[key]
    }else if(kind==='textarea'){
      input=document.createElement('textarea')
      input.rows=4
      input.maxLength=max
      input.value=current[key]||''
    }else{
      input=document.createElement('input')
      input.type=kind==='secret'?'password':'text'
      if(kind==='url'){input.placeholder='rtmps://…';input.spellcheck=false}
      if(kind==='secret'){input.autocomplete='off';input.spellcheck=false}
      if(max)input.maxLength=max
      input.value=current[key]||''
    }
    input.dataset.key=key
    label.append(title,input)
    box.append(label)
    if(kind==='twitch'||kind==='kick')twitchCategoryField(input,label,{platform,listId:'live-category-list',key:'liveCategoryId',value:current.liveCategoryId||''})
  }
  liveStatus(platform==='YouTube'?'Visibility (public / unlisted / private) is set when the live starts: Settings → YouTube.':'')
  $('live-dialog').showModal()
  box.querySelector('input,textarea')?.focus()
}
async function saveLiveInfo(apply){
  const platform=livePlatform
  if(!platform)return
  const values={}
  for(const field of $('live-fields').querySelectorAll('[data-key]'))values[field.dataset.key]=field.value.trim()
  if((platform==='Twitch'||platform==='Kick')&&values.liveCategory&&!values.liveCategoryId){liveStatus('Pick the category from the list.');return}
  if('url' in values||'key' in values){
    if(values.url&&!/^rtmps?:\/\/./i.test(values.url)){liveStatus('The server URL must start with rtmp:// or rtmps://');return}
    if(Boolean(values.url)!==Boolean(values.key)){liveStatus('Fill in both the server URL and the stream key (or leave both empty).');return}
  }
  // The Settings form keeps the same values, so saving there later does not undo this.
  for(const [key,value] of Object.entries(values)){
    const field=$('fields').querySelector('[name="'+platform+'.'+key+'"]')
    if(field)field.value=value
  }
  const next=readSettings()
  liveStatus('Saving…')
  try{
    await api.save(next)
    settings=next
    void renderAccounts()
    if(!apply){liveStatus(platform==='TikTok'?'Saved.':'Saved. Applied when the live starts.');return}
    liveStatus('Updating '+platform+'…')
    const result=await api['live-update'](platform)
    liveStatus(result?.message||'Updated.')
  }catch(error){liveStatus(error.message.replace(/^Error invoking remote method '[^']+': Error: /,''))}
}
$('live-form').addEventListener('submit',event=>{event.preventDefault();void saveLiveInfo(true)})
$('live-save').addEventListener('click',()=>void saveLiveInfo(false))
function showBroadcast(platform){
  for(const row of $('accounts').children)row.hidden=Boolean(platform)&&row.dataset.platform!==platform
  showDialog('broadcast')
}
bind($('broadcast-open'),()=>showBroadcast())
api.onMenu(page=>{
  const [kind,group]=page.split(':')
  if(kind==='settings')showSettings(group)
  if(kind==='broadcast')showBroadcast(group)
  if(kind==='player'){const place=layout?.windows.decks;if(place){showDesktop(place.desktop);bringToFront('decks')}else addWindow('decks')}
})
const workspaceKey='pinkie-studio-workspace-v1'
let pendingAudio=[]
let savedDeckMix={},savedOutputs={}
function captureMix(item){
  if(!item)return undefined
  return {volume:item.gain.gain.value,muted:!!item.muted,
    monitored:!!item.monitored,pfl:!!item.pfl.gain.value,ducker:!!item.ducker,
    outputId:item.outputId||item.hardware?.id||'',processing:item.processing.settings}
}
async function restoreMix(item,mix){
  if(!mix)return
  item.gain.gain.value=Number.isFinite(mix.volume)?mix.volume:1
  for(const key of ['muted','ducker'])item[key]=Boolean(mix[key])
  item.pfl.gain.value=Number(Boolean(mix.pfl))
  setChannelMonitor(item,Boolean(mix.monitored))
  updateRoutes()
  const processing=item.processing
  if(mix.processing)processing.settings=mix.processing
  if(!mix.processing?.agc||mix.agc){
    const agc=processing.settings.agc??newDynamics().agc
    if(mix.agc){
      agc.enabled=true
      for(const [legacy,key] of [['agcTarget','target'],['agcGate','gate'],['agcBoost','boost']]){
        if(Number.isFinite(mix[legacy]))agc[key]=mix[legacy]
      }
    }
    processing.settings.agc=agc
  }
  try{await enableDynamics(processing)}catch(error){logError(error.message)}
  if(mix.outputId){
    item.outputId=mix.outputId
    try{await routeOutput(item,mix.outputId)}
    catch(error){item.muted=true;updateRoutes();logError(item.name+': '+error.message)}
  }
  renderMixer()
}
function saveWorkspace(){
  const visual=scenes.map(({name,hotkey,layers})=>({name,hotkey,layers:layers.filter(item=>item.descriptor).map(
    ({name,descriptor,x,y,w,h,rotation,hidden,picture,locked,channel,mix})=>({name,descriptor,x,y,w,h,rotation,hidden,picture,locked,mix:captureMix(channel)||mix})
  )}))
  const audioSources=[...pendingAudio,...channels.filter(item=>item.descriptor).map(item=>({...item.descriptor,mix:captureMix(item)}))]
  for(const deck of decks)if(deck.channel)savedDeckMix[deck.name]=captureMix(deck.channel)
  if(fxPlayer?.channel)savedDeckMix.SpecialFX=captureMix(fxPlayer.channel)
  if(fxPlayer?.channel&&typeof syncFxControls==='function')syncFxControls()
  try{localStorage.setItem(workspaceKey,JSON.stringify({scenes:visual,currentScene,audioSources,deckMix:savedDeckMix,outputs:savedOutputs}))}
  catch(error){logError('Could not save workspace: '+error.message)}
}
function loadWorkspace(){
  try{
    const saved=JSON.parse(localStorage.getItem(workspaceKey)||'null')
    if(!saved||!Array.isArray(saved.scenes)||!saved.scenes.length)return
    scenes.splice(0,scenes.length,...saved.scenes)
    currentScene=Math.min(scenes.length-1,Math.max(0,saved.currentScene||0))
    savedDeckMix=saved.deckMix||{}
    savedOutputs=saved.outputs||{}
    pendingAudio=Array.isArray(saved.audioSources)?saved.audioSources:[]
    $('workspace-restore').hidden=!pendingAudio.length
  }catch(error){logError('Could not load workspace: '+error.message)}
}
async function restoreLayer(item,interactive=false){
  const {kind,path,deviceId,url}=item.descriptor
  if(kind==='game'){await startGameLayer(item);return}
  if(kind==='display'){
    if(interactive)await addCapture(await navigator.mediaDevices.getDisplayMedia({video:true,audio:true}),item.name,false,item)
    return
  }
  if(kind==='camera'){
    const stream=await navigator.mediaDevices.getUserMedia({video:cameraConstraints(item.descriptor),audio:false})
    try{await addCapture(stream,item.name,true,item)}
    catch(error){stream.getTracks().forEach(track=>track.stop());delete item.element;throw error}
    return
  }
  if(kind==='overlay'){
    item.overlay=await api.overlay(url,item.descriptor.width||1080,item.descriptor.height||1920)
    item.element=new Image()
    overlays.set(item.overlay,item.element)
    return
  }
  if(kind==='clip'&&!interactive)return
  if(kind==='clip'){
    await audioGraph()
    const mediaUrl=await api.track(path)
    const video=document.createElement('video')
    video.src=mediaUrl
    video.loop=true
    try{
      await video.play()
      item.channel=await channel(item.name,audio.createMediaElementSource(video),item)
      await restoreMix(item.channel,item.mix)
      item.url=mediaUrl
      item.element=video
    }catch(error){video.pause();await api.release(mediaUrl);throw error}
    return
  }
  if(kind==='image'||kind==='logo'){
    const image=new Image()
    if(kind==='image')item.url=await api.track(path)
    image.src=item.url||'pink-family.png'
    item.element=image
  }
}
async function restoreVisualSources(){
  for(const scene of scenes)for(const item of [...scene.layers]){
    try{await restoreLayer(item)}
    catch(error){logError(item.name+': '+error.message)}
  }
  renderLayers()
}
async function restoreAudioSources(automatic=false){
  for(const descriptor of [...pendingAudio]){
    pendingAudio.splice(pendingAudio.indexOf(descriptor),1)
    try{
      if(descriptor.kind==='input')await addAudioInput(descriptor.deviceId,descriptor.role,descriptor.mix,automatic)
      if(descriptor.kind==='output')await addLoopback(descriptor.endpoint,descriptor.name,descriptor.mix,automatic)
    }catch(error){pendingAudio.push(descriptor);logError(error.message)}
  }
  $('workspace-restore').hidden=!pendingAudio.length
  saveWorkspace()
}
bind($('workspace-restore'),()=>restoreAudioSources())
// Settings → Hotkeys: Ctrl + 1…9 for each scene.
function renderHotkeys(){
  const box=$('hotkey-settings')
  if(!box||box.hidden)return
  box.replaceChildren()
  const title=document.createElement('h3')
  title.textContent='Scenes'
  const note=document.createElement('p')
  note.className='settings-help'
  note.textContent='Switch scenes from the keyboard while Pinkie Studio is in front.'
  box.append(title,note)
  scenes.forEach((scene,index)=>{
    const label=document.createElement('label')
    label.className='hotkey-row'
    const name=document.createElement('span')
    name.textContent=scene.name
    const select=document.createElement('select')
    select.append(new Option('None',''),...Array.from({length:9},(_,i)=>new Option('Ctrl + '+(i+1),String(i+1))))
    select.value=scene.hotkey||''
    select.onchange=()=>{
      const key=select.value
      const other=scenes.find((item,i)=>i!==index&&item.hotkey===key)
      if(key&&other){other.hotkey=''}
      scene.hotkey=key
      saveWorkspace()
      renderHotkeys()
    }
    label.append(name,select)
    box.append(label)
  })
}
window.addEventListener('keydown',event=>{
  if(!event.ctrlKey||event.altKey||event.shiftKey||event.repeat||document.querySelector('dialog[open]'))return
  const index=scenes.findIndex(scene=>scene.hotkey===event.key)
  if(index<0)return
  event.preventDefault()
  switchScene(index)
})
const previewCanvas=$('program')
let drag
function canvasPoint(event){
  const rect=previewCanvas.getBoundingClientRect()
  const scale=Math.min(rect.width/previewCanvas.width,rect.height/previewCanvas.height)
  const width=previewCanvas.width*scale,height=previewCanvas.height*scale
  return {x:(event.clientX-rect.left-(rect.width-width)/2)*100/width,y:(event.clientY-rect.top-(rect.height-height)/2)*100/height}
}
function layerAt(x,y){
  return scenes[currentScene].layers.findLast(layer=>layer.element&&!layer.hidden&&x>=layer.x&&x<=layer.x+layer.w&&y>=layer.y&&y<=layer.y+layer.h)
}
// ---- Moving and resizing sources on the preview (any source: camera, display, image, clip, overlay) ----
// A selected source gets a frame with 8 handles, drawn on the preview only (never in the stream or
// recording). Corners and edges resize with the source's proportions; Alt frees them.
let selectedLayer=null
function selectLayer(item){
  selectionArea='source'
  selectedLayer=item||null
  renderLayers()
}
// The rectangle the source really occupies (drawn "contain" inside its box), in canvas percent.
function contentRect(item,canvas=previewCanvas){
  const source=item.element
  const sw=source?.videoWidth||source?.naturalWidth, sh=source?.videoHeight||source?.naturalHeight
  if(!sw||!sh)return {x:item.x,y:item.y,w:item.w,h:item.h,aspect:item.w*canvas.width/(item.h*canvas.height)||16/9}
  const turn=(item.rotation||0)%180!==0
  const cw=turn?sh:sw, ch=turn?sw:sh
  const width=canvas.width*item.w/100, height=canvas.height*item.h/100
  const scale=Math.min(width/cw,height/ch)
  const w=cw*scale*100/canvas.width, h=ch*scale*100/canvas.height
  return {x:item.x+(item.w-w)/2,y:item.y+(item.h-h)/2,w,h,aspect:cw/ch}
}
function fitLayer(item){
  const rect=contentRect(item)
  const frame=previewCanvas.width/previewCanvas.height
  let w=100,h=100
  if(rect.aspect>frame)h=100*frame/rect.aspect
  else w=100*rect.aspect/frame
  Object.assign(item,{x:Math.round((100-w)/2*10)/10,y:Math.round((100-h)/2*10)/10,w:Math.round(w*10)/10,h:Math.round(h*10)/10})
  saveWorkspace()
}
// Handle size: about 10 screen pixels, whatever the preview's size.
function screenScale(){
  const rect=previewCanvas.getBoundingClientRect()
  return Math.min(rect.width/previewCanvas.width,rect.height/previewCanvas.height)||1
}
const HANDLES=[['nw',0,0],['n',.5,0],['ne',1,0],['e',1,.5],['se',1,1],['s',.5,1],['sw',0,1],['w',0,.5]]
const HANDLE_CURSORS={nw:'nwse-resize',se:'nwse-resize',ne:'nesw-resize',sw:'nesw-resize',n:'ns-resize',s:'ns-resize',e:'ew-resize',w:'ew-resize'}
function handleAt(item,x,y){
  if(!item||item.hidden||!scenes[currentScene].layers.includes(item))return null
  const rect=contentRect(item), scale=screenScale()
  const gx=8*100/(previewCanvas.width*scale), gy=8*100/(previewCanvas.height*scale)
  for(const [name,fx,fy] of HANDLES)if(Math.abs(x-(rect.x+rect.w*fx))<=gx&&Math.abs(y-(rect.y+rect.h*fy))<=gy)return name
  return null
}
function drawSelection(canvas){
  const item=selectedLayer
  if(!item||item.hidden||!scenes[currentScene].layers.includes(item))return
  const context=canvas.getContext('2d'), rect=contentRect(item,canvas), scale=screenScale()
  const x=rect.x*canvas.width/100, y=rect.y*canvas.height/100, w=rect.w*canvas.width/100, h=rect.h*canvas.height/100
  const line=1.5/scale, size=9/scale
  context.save()
  context.strokeStyle='#f3a7c1'
  context.lineWidth=line
  context.setLineDash([6/scale,4/scale])
  context.strokeRect(x,y,w,h)
  context.setLineDash([])
  context.fillStyle='#fff'
  for(const [,fx,fy] of HANDLES){
    context.fillRect(x+w*fx-size/2,y+h*fy-size/2,size,size)
    context.strokeRect(x+w*fx-size/2,y+h*fy-size/2,size,size)
  }
  context.restore()
}
previewCanvas.onpointerdown=event=>{
  if(event.button!==0)return
  const {x,y}=canvasPoint(event)
  const handle=selectedLayer?.locked?null:handleAt(selectedLayer,x,y)
  if(handle){
    const rect=contentRect(selectedLayer)
    drag={item:selectedLayer,mode:'resize',handle,rect,box:{x:selectedLayer.x,y:selectedLayer.y,w:selectedLayer.w,h:selectedLayer.h}}
    previewCanvas.setPointerCapture(event.pointerId)
    return
  }
  const item=layerAt(x,y)
  const wasSelected=Boolean(item)&&item===selectedLayer
  if(item!==selectedLayer)selectLayer(item)
  if(!item)return
  if(item.locked){if(wasSelected)selectLayer(null);return}
  drag={item,mode:'move',x:x-item.x,y:y-item.y,startX:item.x,startY:item.y,wasSelected}
  previewCanvas.setPointerCapture(event.pointerId)
}
previewCanvas.ondblclick=event=>{
  const {x,y}=canvasPoint(event)
  const item=layerAt(x,y)
  if(item&&!item.locked){fitLayer(item);selectLayer(item);saveWorkspace()}
}
previewCanvas.onpointermove=event=>{
  const {x,y}=canvasPoint(event)
  if(!drag){
    const handle=selectedLayer?.locked?null:handleAt(selectedLayer,x,y)
    const over=layerAt(x,y)
    previewCanvas.style.cursor=handle?HANDLE_CURSORS[handle]:over&&!over.locked?'move':''
    return
  }
  if(drag.mode==='resize'){
    const {rect,handle}=drag, ratio=previewCanvas.width/previewCanvas.height
    // The fixed point: the opposite corner, or the middle of the opposite edge.
    const left=handle.includes('w'), right=handle.includes('e'), top=handle.startsWith('n'), bottom=handle.startsWith('s')
    const ax=left?rect.x+rect.w:right?rect.x:rect.x+rect.w/2
    const ay=top?rect.y+rect.h:bottom?rect.y:rect.y+rect.h/2
    let w=rect.w, h=rect.h
    if(left||right)w=Math.max(1,Math.abs(x-ax))
    if(top||bottom)h=Math.max(1,Math.abs(y-ay))
    if(!event.altKey){
      // Proportions kept: the larger change wins on corners; an edge drives the other side.
      const aspect=rect.aspect/ratio // w/h in percent units
      if((left||right)&&(top||bottom)){if(w/h>aspect)h=w/aspect;else w=h*aspect}
      else if(left||right)h=w/aspect
      else w=h*aspect
    }
    w=Math.min(400,w);h=Math.min(400,h)
    const nx=left?ax-w:right?ax:ax-w/2
    const ny=top?ay-h:bottom?ay:ay-h/2
    Object.assign(drag.item,{x:Math.round(nx*10)/10,y:Math.round(ny*10)/10,w:Math.round(w*10)/10,h:Math.round(h*10)/10})
    return
  }
  drag.item.x=Math.round(Math.max(-100,Math.min(200,x-drag.x))*10)/10
  drag.item.y=Math.round(Math.max(-100,Math.min(200,y-drag.y))*10)/10
}
previewCanvas.onlostpointercapture=()=>{
  if(!drag)return
  const ended=drag
  drag=null
  if(ended.mode==='move'&&ended.wasSelected&&ended.item.x===ended.startX&&ended.item.y===ended.startY){selectLayer(null);return}
  renderLayers()
  saveWorkspace()
}
// Arrow keys nudge the selected source (Shift: larger steps) while the pointer is over the preview.
let previewHover=false
previewCanvas.addEventListener('pointerenter',()=>{previewHover=true})
previewCanvas.addEventListener('pointerleave',()=>{previewHover=false})
document.addEventListener('keydown',event=>{
  if(!previewHover||!selectedLayer||selectedLayer.locked||event.target.closest?.('input,textarea,select'))return
  const step=event.shiftKey?5:.5
  const move={ArrowLeft:[-step,0],ArrowRight:[step,0],ArrowUp:[0,-step],ArrowDown:[0,step]}[event.key]
  if(!move)return
  event.preventDefault()
  selectedLayer.x=Math.round((selectedLayer.x+move[0])*10)/10
  selectedLayer.y=Math.round((selectedLayer.y+move[1])*10)/10
  saveWorkspace()
})
let recording
bind($('record-toggle'),async()=>{
  if(recording){if(recording.state!=='inactive')recording.stop();return}
  await audioGraph()
  if(!await api['record-start']())return
  const canvas=document.createElement('canvas')
  canvas.width=previewCanvas.width
  canvas.height=previewCanvas.height
  draw(canvas)
  const capture=canvas.captureStream(30)
  const stream=new MediaStream([...capture.getVideoTracks(),...program.stream.getAudioTracks()])
  let writes=Promise.resolve(), pending=0, failed=false
  try{
    const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8,opus',videoBitsPerSecond:12000000})
    recording=recorder
    recording.canvas=canvas
    recorder.ondataavailable=({data})=>{
      if(!data.size||failed)return
      pending++
      if(pending>12){failed=true;logError('Recording storage cannot keep up.');recorder.stop();return}
      writes=writes.then(async()=>{if(!failed)await api['record-write'](await data.arrayBuffer())})
        .catch(error=>{failed=true;logError(error.message);if(recorder.state!=='inactive')recorder.stop()})
        .finally(()=>pending--)
    }
    recorder.onerror=()=>{failed=true;logError('Recording failed.');if(recorder.state!=='inactive')recorder.stop()}
    recorder.onstop=async()=>{
      try{await writes;await api['record-stop']();}
      catch(error){logError(error.message)}
      finally{capture.getTracks().forEach(track=>track.stop());recording=null;$('record-toggle').querySelector('span').textContent='Record'}
    }
    recorder.start(500)
    $('record-toggle').querySelector('span').textContent='Stop recording'
  }catch(error){
    recording=null
    capture.getTracks().forEach(track=>track.stop())
    await api['record-stop']()
    throw error
  }
})
let processingStage,processingBand=-1,processingMode='compressor'
const bandLabels=['<120 Hz','120–500 Hz','500 Hz–2 kHz','2–6.5 kHz','>6.5 kHz']
function updateProcessingMeters(){
  if(!$('processing-dialog').open)return
  const meter=processingStage?.meter
  $('processing-controls').querySelectorAll('.band-meters meter').forEach((node,index)=>{node.value=meter?.peaks[index]??-60})
  const panel=$('processing-controls')
  const agcMeter=panel.querySelector('.agc-meter')
  const limiterMeter=panel.querySelector('.output-meter')
  if(agcMeter)agcMeter.value=Math.max(0,meter?.agcDb??0)
  if(limiterMeter)limiterMeter.value=meter?.reduction??0
  const reduction=panel.querySelector('.limiter-readout')
  if(reduction)reduction.textContent='AGC correction: '+(meter?.agcDb??0).toFixed(1)+' dB · Output limiter reduction: '+(meter?.reduction??0).toFixed(1)+' dB'
}
async function applyProcessing(){
  await enableDynamics(processingStage)
  saveWorkspace()
  renderMixer()
}
function parseSamPreset(text){
  if(text.length>262144||/<!DOCTYPE|<!ENTITY/i.test(text))throw Error('Invalid SAM preset.')
  const doc=new DOMParser().parseFromString(text,'application/xml')
  const root=doc.documentElement
  const agc=root.querySelector(':scope > AGC')
  const multi=agc?.querySelector(':scope > MultiBand')
  if(root.tagName!=='CONFIG'||root.getAttribute('application')!=='SAM'||!multi)throw Error('Choose a SAM Broadcaster .agc preset.')
  const field=(node,name)=>node?.querySelector(':scope > '+name)?.textContent.trim()
  const number=(node,name,fallback)=>{
    const raw=field(node,name)
    const value=raw?Number(raw.replace(',','.')):NaN
    return Number.isFinite(value)?value:fallback
  }
  const enabled=(node,name='Enabled')=>/^(true|1)$/i.test(field(node,name)||'')
  const clamp=(value,min,max)=>Math.max(min,Math.min(max,value))
  const settings=newDynamics()
  const active=enabled(agc)
  const gated=agc.querySelector(':scope > GatedAGC')
  settings.agc.enabled=active&&enabled(gated)
  settings.agc.gate=clamp(number(gated,'GateLevel',-48),-100,0)
  settings.agc.boost=clamp(number(gated,'MaxGain',12),0,30)
  settings.enabled=active&&enabled(multi)
  settings.drive=clamp(number(multi,'Drive',0),-24,24)
  const clipper=agc.querySelector(':scope > Clipper')
  if(enabled(clipper))settings.ceiling=clamp(number(clipper,'Level',-1),-24,0)
  const output=number(agc.querySelector(':scope > OutputLevel'),'OutputLevel',100)
  if(output>0)settings.output=clamp(20*Math.log10(output/100),-60,24)
  settings.bands.forEach((band,index)=>{
    band.gain=clamp(number(multi,'Gain'+index,0),-24,24)
    dynamicsModes.forEach((mode,stage)=>{
      const source=multi.querySelector('Bands > MBand'+index+'Proc'+stage)
      const target=band[mode]
      target.enabled=enabled(source)
      for(const [key,tag,min,max] of [['threshold','Threshold',-100,0],['ratio','Ratio',1,100],['attack','Attack',.1,5000],['release','Release',1,10000],['hold','Hold',0,5000]]){
        target[key]=clamp(number(source,tag,target[key]??0),min,max)
      }
    })
  })
  return settings
}
function renderProcessing(){
  const panel=$('processing-controls')
  panel.replaceChildren()
  const stage=processingStage
  const settings=stage.settings
  const presetBar=document.createElement('div')
  presetBar.className='sam-preset-bar'
  panel.append(presetBar)
  const picker=document.createElement('input')
  picker.type='file'
  picker.accept='.agc,application/xml,text/xml'
  picker.hidden=true
  presetBar.append(picker)
  button(presetBar,'Load preset',()=>picker.click())
  picker.onchange=async()=>{
    const file=picker.files[0]
    if(!file)return
    const previous=stage.settings
    try{
      if(file.size>262144)throw Error('The preset exceeds 256 KB.')
      stage.settings=parseSamPreset(await file.text())
      await enableDynamics(stage)
      stage.presetNotice='Loaded '+file.name+'. Stereo Expander, Bass EQ, Pre-emphasis, Dual Band, Links and secondary Attack/Release are skipped. Clipper maps to output ceiling.'
      saveWorkspace()
    }catch(error){
      stage.settings=previous
      publishDynamics(stage)
      stage.presetNotice=error.message
      logError(error.message)
    }
    if(processingStage===stage)renderProcessing()
  }
  if(stage.presetNotice){
    const notice=document.createElement('p')
    notice.textContent=stage.presetNotice
    panel.append(notice)
  }
  const top=document.createElement('div')
  top.className='sam-top'
  panel.append(top)
  function section(title,parent){
    const field=document.createElement('fieldset'),legend=document.createElement('legend')
    legend.textContent=title;field.append(legend);parent.append(field)
    return field
  }
  function checkbox(parent,label,active,change){
    const wrap=document.createElement('label'),input=document.createElement('input')
    wrap.className='sam-enable'
    input.type='checkbox'
    input.checked=active
    wrap.append(input,label)
    parent.prepend(wrap)
    input.onchange=async()=>{
      const previous=active
      change(input.checked)
      try{await applyProcessing()}
      catch(error){change(previous);publishDynamics(stage);logError(error.message)}
      if(processingStage===stage)renderProcessing()
    }
  }
  function verticalMeter(parent,label,className,max){
    const wrap=document.createElement('label'),meter=document.createElement('meter')
    wrap.className='sam-vertical-meter'
    meter.className=className
    meter.min=0;meter.max=max;meter.value=0
    wrap.append(label,meter)
    parent.append(wrap)
  }
  function fader(parent,label,min,max,step,values,change,unit=''){
    const wrap=document.createElement('label'),input=document.createElement('input'),value=document.createElement('output')
    wrap.className='sam-fader'
    const mixed=!values.every(v=>v===values[0])
    Object.assign(input,{type:'range',min,max,step,value:values[0]})
    input.setAttribute('aria-label',label)
    const show=()=>value.value=Number(input.value).toLocaleString('en',{maximumFractionDigits:2})+unit
    if(mixed)value.value='Mixed';else show()
    input.oninput=()=>{
      show()
      change(Number(input.value))
      void applyProcessing().catch(error=>logError(error.message))
    }
    const rail=document.createElement('span')
    rail.className='sam-fader-rail'
    rail.append(input)
    wrap.append(label,rail,value);parent.append(wrap)
  }
  const presets=section('Presets',top)
  presets.append(presetBar)
  const gated=section('',top)
  checkbox(gated.querySelector('legend'),'Gated AGC',settings.agc.enabled,value=>settings.agc.enabled=value)
  for(const [key,label,min,max] of [['gate','Gate',-100,0],['boost','Max gain',0,30],['target','Target RMS',-32,-12]]){
    fader(gated,label,min,max,1,[settings.agc[key]],value=>settings.agc[key]=value,' dB')
  }
  verticalMeter(gated,'AGC','agc-meter',30)
  const output=section('Output',top)
  fader(output,'Level',-60,24,.1,[settings.output],value=>settings.output=value,' dB')
  fader(output,'Ceiling',-24,0,.1,[settings.ceiling],value=>settings.ceiling=value,' dBFS')
  verticalMeter(output,'Reduction','output-meter',24)
  const multi=section('',panel)
  checkbox(multi.querySelector('legend'),'5 Bands processor',settings.enabled,value=>settings.enabled=value)
  const body=document.createElement('div')
  body.className='sam-processor-grid'
  multi.append(body)
  const rack=document.createElement('div')
  rack.className='sam-band-rack'
  body.append(rack)
  const selection=document.createElement('div')
  selection.className='processing-tabs'
  rack.append(selection)
  for(let i=-1;i<5;i++){
    button(selection,i<0?'Global':String(i+1),()=>{processingBand=i;renderProcessing()})
      .setAttribute('aria-pressed',String(i===processingBand))
  }
  const meters=document.createElement('div')
  meters.className='band-meters'
  rack.append(meters)
  for(const [index,label] of bandLabels.entries()){
    const cell=document.createElement('label'),meter=document.createElement('meter')
    meter.min=-60;meter.max=0;meter.value=-60
    const badge=document.createElement('span')
    badge.textContent=String(index+1)
    badge.className='sam-band-number'
    const frequency=document.createElement('span')
    frequency.textContent=label
    cell.append(badge,frequency,meter);meters.append(cell)
  }
  const modes=document.createElement('div')
  modes.className='processing-tabs'
  multi.append(modes)
  for(const mode of dynamicsModes){
    button(modes,mode[0].toUpperCase()+mode.slice(1),()=>{processingMode=mode;renderProcessing()})
      .setAttribute('aria-pressed',String(mode===processingMode))
  }
  const bands=processingBand<0?settings.bands:[settings.bands[processingBand]]
  const selected=bands.map(band=>band[processingMode])
  const allEnabled=bands.every(band=>stageEnabled(band,processingMode))
  checkbox(modes,'Enabled',allEnabled,value=>{for(const item of selected)item.enabled=value})
  modes.append(modes.firstElementChild)
  const controls=document.createElement('div')
  controls.className='sam-band-controls'
  body.append(controls)
  multi.append(modes)
  fader(controls,'Overdrive',-24,24,.1,[settings.drive??0],value=>settings.drive=value,' dB')
  const fields=[['threshold','Thr',-100,0,.1,' dB'],['attack','Attack',.1,5000,.1,' ms'],['release','Release',1,10000,1,' ms'],['hold','Hold',0,5000,1,' ms']]
  if(processingMode!=='limiter')fields.unshift(['ratio','Ratio',1,100,.1,':1'])
  for(const [key,label,min,max,step,unit] of fields){
    fader(controls,label,min,max,step,selected.map(item=>item[key]??0),value=>{for(const item of selected)item[key]=value},unit)
  }
  fader(controls,'Band Gain',-24,24,.1,bands.map(band=>band.gain??band[band.mode]?.gain??0),value=>{for(const band of bands)band.gain=value},' dB')
  const readout=document.createElement('p')
  readout.className='limiter-readout'
  panel.append(readout)
  updateProcessingMeters()
}
function openProcessing(stage,name){
  processingStage=stage
  processingBand=-1
  processingMode=stage.settings.bands[0].mode||'compressor'
  $('processing-title').textContent=name+' · AGC / 5-band'
  renderProcessing()
  if(!$('processing-dialog').open)$('processing-dialog').showModal()
}
// Card splitters: drag (or arrow keys) to resize, double-click to restore the default. Sizes are remembered.
function splitter(id,{key,variable,target,min,max,size,measure,extra}){
  const element=$(id)
  const set=value=>{
    const next=Math.round(Math.max(min(),Math.min(max(),value)))
    target().style.setProperty(variable,next+'px')
    if(extra)target().style.setProperty(extra,'none')
    element.setAttribute('aria-valuenow',String(next))
    return next
  }
  let current=0
  const saved=Number(localStorage.getItem(key))
  if(saved>0)requestAnimationFrame(()=>{current=set(saved)})
  const vertical=element.getAttribute('aria-orientation')==='vertical'
  element.onpointerdown=event=>{if(event.button===0){element.setPointerCapture(event.pointerId);event.preventDefault()}}
  element.onpointermove=event=>{if(element.hasPointerCapture(event.pointerId))current=set(measure(event))}
  element.onlostpointercapture=()=>{if(current)localStorage.setItem(key,String(current))}
  element.onkeydown=event=>{
    const keys=vertical?['ArrowLeft','ArrowRight']:['ArrowUp','ArrowDown']
    if(!keys.includes(event.key))return
    event.preventDefault()
    current=set(size()+(event.key===keys[0]?-16:16))
    localStorage.setItem(key,String(current))
  }
  element.ondblclick=()=>{
    target().style.removeProperty(variable)
    if(extra)target().style.removeProperty(extra)
    localStorage.removeItem(key)
    current=0
  }
}
const catalogPanel=document.querySelector('.catalog-panel')
splitter('tree-divider',{key:'pinkie-tree-width',variable:'--tree-width',target:()=>catalogPanel,
  min:()=>80,max:()=>catalogPanel.clientWidth-150,size:()=>$('library-tree').offsetWidth,
  measure:event=>event.clientX-$('library-tree').getBoundingClientRect().left})
// ---------------------------------------------------------------------------
// YouTube on the decks. A YouTube track plays in a hidden official embed player (one per deck);
// its audio arrives as PCM and enters the deck's own mixer channel, so faders, crossfades, Auto DJ,
// PFL, processing and the encoders treat it like any other track. deck.element becomes a small
// stand-in with the media-element properties the decks and Auto DJ use.
function youtubeBadge(){
  const badge=document.createElement('span')
  badge.className='yt-badge'
  badge.title='YouTube'
  badge.setAttribute('aria-label','YouTube')
  return badge
}
class YouTubeMedia{
  constructor(deck){
    this.deck=deck
    this.state={duration:NaN,currentTime:0,paused:true,ended:false,ready:false,ad:false,error:''}
    this.at=performance.now()
    this.error=null
  }
  get duration(){return this.state.duration}
  get currentTime(){
    const s=this.state
    if(s.paused||s.ended)return s.currentTime
    const value=s.currentTime+(performance.now()-this.at)/1000
    return Number.isFinite(s.duration)?Math.min(s.duration,value):value
  }
  set currentTime(value){
    const time=Math.max(0,Number(value)||0)
    this.state.currentTime=time
    this.state.ended=false
    this.at=performance.now()
    void api['youtube-command'](this.deck.name,'seek',time)
  }
  get paused(){return this.state.paused}
  get ended(){return this.state.ended}
  get readyState(){return this.state.ready?4:0}
  async play(){
    await audioGraph()
    await api['youtube-command'](this.deck.name,'play')
    const started=performance.now()
    let limit=15000
    while(this.state.paused){
      if(this.state.error)throw Error('YouTube: '+this.state.error)
      // An ad may run first (kept off air): wait for it, up to 30 s in total.
      if(this.state.ad)limit=30000
      if(performance.now()-started>limit)throw Error(this.state.ad?'YouTube is still playing an ad (sign in with Premium in the YouTube Player window to avoid ads).':'The YouTube video did not start. Check the YouTube Player window.')
      await new Promise(resolve=>setTimeout(resolve,100))
    }
  }
  pause(){this.state.paused=true;void api['youtube-command'](this.deck.name,'pause')}
  update(next){
    const before=this.state
    const fire=name=>this.deck.audioElement.dispatchEvent(new Event(name))
    this.state={duration:next.duration>0?next.duration:NaN,currentTime:next.currentTime,paused:next.paused,ended:next.ended,ready:next.ready,ad:next.ad,error:next.error}
    this.at=performance.now()
    if(next.error&&!before.error){this.error={message:next.error,code:0};fire('error')}
    if(before.duration!==this.state.duration)fire('durationchange')
    if(before.paused&&!next.paused)fire('playing')
    if(!before.paused&&next.paused&&!next.ended)fire('pause')
    if(!before.ended&&next.ended)fire('ended')
    fire('timeupdate')
    if(this.deck===youtubeView())renderYouTubeNow()
  }
}
// PCM from each hidden player, scheduled into that deck's channel (same method as output captures).
// Jitter buffer on the audio thread (pcm-player in pcm-worklet.js): ~300 ms of slack, so a busy,
// unfocused or minimised window does not break the sound.
const youtubeFeeds=new Map(), youtubePorts=new Map()
// Ports from the main process: YouTube audio and encoder audio skip this window's thread entirely.
window.addEventListener('message',event=>{
  if(event.source!==window||!event.data?.pinkie||!event.ports[0])return
  const port=event.ports[0]
  if(event.data.pinkie==='youtube-port'){
    const node=youtubeFeeds.get(event.data.slot)?.node
    if(node)node.port.postMessage({port},[port]);else youtubePorts.set(event.data.slot,port)
  }
  if(event.data.pinkie==='radio-port'){
    if(pcmNode)pcmNode.port.postMessage({port},[port]);else port.close()
  }
})
let pcmModule=null
function pcmWorklet(){return pcmModule??=audio.audioWorklet.addModule('studio://local/pcm-worklet.js').catch(error=>{pcmModule=null;throw error})}
async function youtubeFeed(deck){
  let feed=youtubeFeeds.get(deck.name)
  if(!feed){
    feed={ready:(async()=>{
      await pcmWorklet()
      const node=new AudioWorkletNode(audio,'pcm-player',{numberOfInputs:0,numberOfOutputs:1,outputChannelCount:[2],processorOptions:{target:.3,max:1.2}})
      node.connect(deck.channel.processing.input)
      node.connect(deck.channel.pfl)
      feed.node=node
      const port=youtubePorts.get(deck.name)
      if(port){youtubePorts.delete(deck.name);node.port.postMessage({port},[port])}
    })()}
    youtubeFeeds.set(deck.name,feed)
  }
  await feed.ready
  return feed
}
api.onYouTubePcm(({slot,data})=>{
  const deck=decks.find(item=>item.name===slot)
  if(!deck?.youtube||!audio||!deck.channel)return
  const feed=youtubeFeeds.get(deck.name)
  if(!feed?.node){void youtubeFeed(deck).catch(error=>logError(error.message));return}
  const samples=data instanceof Float32Array?data:new Float32Array(data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength))
  feed.node.port.postMessage(samples,[samples.buffer])
})
api.onYouTubeState(state=>{
  const deck=decks.find(item=>item.name===state.slot)
  if(!deck?.youtube)return
  // Buffering and automatic restarts are written to the error log, with the song and the position.
  const seen=deck.youtube.counts||{stalls:0,recoveries:0}
  const at=formatTime(state.currentTime)+' in “'+(deck.track?.name||'YouTube')+'”'
  if(state.stalls>seen.stalls)logError('YouTube '+deck.name+': buffering at '+at)
  if(state.recoveries>seen.recoveries)logError('YouTube '+deck.name+': playback stopped by YouTube at '+at+', restarted')
  deck.youtube.counts={stalls:state.stalls||0,recoveries:state.recoveries||0}
  deck.youtube.update(state)
})
async function loadYouTubeDeck(deck,entry){
  await deckAudio(deck)
  deck.element.pause()
  const old=deck.url
  if(old&&!old.startsWith('youtube:'))await api.release(old).catch(()=>{})
  const replaced=deck.track, replacedLogged=deck.logged
  deck.audioElement.removeAttribute('src')
  deck.audioElement.load()
  await youtubeFeed(deck)
  youtubeFeeds.get(deck.name)?.node?.port.postMessage('flush')
  const media=new YouTubeMedia(deck)
  deck.youtube=media
  deck.element=media
  deck.track={name:entry.name,path:'',durationMs:entry.durationMs||0,songID:0,requestID:entry.requestID||0,requester:entry.requester||'',
    songtype:'S',source:'youtube',videoId:entry.videoId,retried:entry.retried||0}
  deck.logged=false
  deck.used=false
  deck.path='youtube:'+entry.videoId
  deck.url='youtube:'+entry.videoId
  deck.tailScan=null
  deck.label.replaceChildren(youtubeBadge(),document.createTextNode(entry.name))
  if(replaced?.requestID&&!replacedLogged&&replaced.requestID!==entry.requestID)enqueueRequest(replaced)
  await api['youtube-load'](deck.name,entry.videoId)
  const started=performance.now()
  // Cueing can take a while if YouTube plays a pre-roll ad first (unheard).
  let limit=20000
  while(!media.state.ready){
    if(media.state.error)throw Error('YouTube: '+media.state.error)
    if(media.state.ad)limit=Math.max(limit,performance.now()-started+20000)
    if(performance.now()-started>limit)throw Error('The YouTube video could not be cued (it may not allow embedding). Check the YouTube Player window.')
    await new Promise(resolve=>setTimeout(resolve,150))
  }
  renderYouTubeNow()
}
function leaveYouTube(deck){
  if(!deck.youtube)return
  void api['youtube-command'](deck.name,'unload')
  youtubeFeeds.get(deck.name)?.node?.port.postMessage('flush')
  deck.youtube=null
  deck.element=deck.audioElement
  renderYouTubeNow()
}
// The YouTube Player window shows the deck that is on air (or the one cued) with a YouTube track.
function youtubeView(){
  return decks.find(deck=>deck.youtube&&!deck.youtube.paused)||decks.find(deck=>deck.youtube)||null
}
function renderYouTubeNow(){
  const deck=youtubeView()
  const st=deck?.youtube.state
  const phase=!deck?'':st.error?'error: '+st.error:st.ad?'ad (not on air)':!st.ready?'loading…':st.paused?'cued':'playing'
  $('yt-now').textContent=deck?deck.name+' · '+phase+' · '+deck.track.name:'No YouTube track on the decks.'
}
// YouTube search (window and library fallback).
function youtubeEntry(item){
  return {source:'youtube',videoId:item.videoId,name:item.title,durationMs:item.durationMs||0,path:'youtube:'+item.videoId}
}
function renderYouTubeResults(container,items,compact=false){
  for(const item of items){
    const box=row(container,item.title)
    box.classList.add('list-row','yt-result')
    box.title=item.title+(item.channel?' · '+item.channel:'')
    box.querySelector('strong').prepend(youtubeBadge())
    if(item.official&&!item.ageRestricted){
      const tag=document.createElement('small')
      tag.className='yt-audio'
      tag.textContent='Audio'
      tag.title='Official audio (YouTube Music art track)'
      box.querySelector('strong').after(tag)
    }
    if(item.ageRestricted){
      // YouTube does not play age-restricted videos in embedded players: shown, but not usable.
      const tag=document.createElement('small')
      tag.className='yt-age'
      tag.textContent='18+'
      tag.title='Age-restricted on YouTube: it cannot play outside youtube.com'
      box.querySelector('strong').after(tag)
      box.classList.add('yt-blocked')
      box.title='Age-restricted on YouTube: it cannot play in Pinkie Studio'
      const length=document.createElement('time')
      length.className='length'
      length.textContent=item.durationMs?formatTime(item.durationMs/1000):'—'
      box.append(length)
      continue
    }
    const length=document.createElement('time')
    length.className='length'
    length.textContent=item.durationMs?formatTime(item.durationMs/1000):'—'
    box.append(length)
    makeDraggable(box,youtubeEntry(item))
    button(box,'+',()=>enqueue(youtubeEntry(item))).setAttribute('aria-label','Queue '+item.title)
    if(!compact)for(const deck of decks)button(box,deck.name.at(-1),async()=>{if(autoAllowsLoad(deck))await loadYouTubeDeck(deck,youtubeEntry(item))})
  }
}
async function searchYouTube(query){
  $('yt-status').textContent='Searching YouTube…'
  $('yt-results').replaceChildren()
  try{
    const items=await api['youtube-search'](query)
    $('yt-status').textContent=items.length?items.length+' results on YouTube for “'+query+'”':'Nothing found on YouTube.'
    renderYouTubeResults($('yt-results'),items)
    return items
  }catch(error){
    $('yt-status').textContent=error.message.replace(/^Error invoking remote method '[^']+': Error: /,'')
    return []
  }
}
async function renderYouTubeAccount(){
  try{
    const {signedIn}=await api['youtube-account']()
    $('yt-account-state').textContent=signedIn?'YouTube account: signed in (players use it)':'YouTube account: not signed in (players are anonymous, with ads)'
    $('yt-signin').hidden=signedIn
    $('yt-signout').hidden=!signedIn
  }catch(error){logError(error.message)}
}
bind($('yt-signin'),()=>api['youtube-signin']())
bind($('yt-signout'),async()=>{if(confirm('Sign the YouTube players out?')){await api['youtube-signout']();await renderYouTubeAccount()}})
api.onYouTubeAccount(()=>void renderYouTubeAccount())
void renderYouTubeAccount()
$('yt-search-form').onsubmit=event=>{event.preventDefault();const q=$('yt-query').value.trim();if(q)void searchYouTube(q)}
let youtubeFallbackTimer=null, youtubeFallbackQuery=''
function scheduleYouTubeFallback(query){
  clearTimeout(youtubeFallbackTimer)
  // Wait for typing to stop: each search costs YouTube API quota.
  youtubeFallbackTimer=setTimeout(async()=>{
    if($('query').value.trim()!==query||youtubeFallbackQuery===query)return
    youtubeFallbackQuery=query
    if(!settings.YouTube?.apiKey){$('catalog-status').textContent='Not in the SAM library. Add a YouTube Data API key in Settings → YouTube to search YouTube.';return}
    $('catalog-status').textContent='Not in the SAM library · searching YouTube…'
    let items=[]
    try{items=await api['youtube-search'](query)}catch(error){$('catalog-status').textContent=error.message.replace(/^Error invoking remote method '[^']+': Error: /,'');return}
    if($('query').value.trim()!==query)return
    $('tracks').replaceChildren()
    renderYouTubeResults($('tracks'),items,true)
    $('catalog-status').textContent=items.length?'Not in the SAM library · '+items.length+' results from YouTube':'Not found in the SAM library or on YouTube.'
    $('yt-query').value=query
  },900)
}
$('query').addEventListener('input',()=>{youtubeFallbackQuery=''})

// ---------------------------------------------------------------------------
// Keep N upcoming tracks in the queue from the SAM rotation while Auto DJ runs (0 = off).
let filling=false
async function fillQueue(){
  const wanted=Number(mixSettings.queueAhead)||0
  if(wanted<1||!$('sam-rotation').checked||!settings.sam?.host||filling||queue.length>=wanted)return
  filling=true
  try{
    const exclude=[...recentIDs,...queue.map(entry=>entry.songID),...decks.map(deck=>deck.track?.songID)].filter(id=>Number.isSafeInteger(id)&&id>0)
    const tracks=await api['sam-rotation'](exclude,Number($('rotation-category').value)||0)
    const artists=new Set(queue.map(entry=>(entry.artist||'').toLowerCase()).filter(Boolean))
    for(const track of tracks){
      if(queue.length>=wanted)break
      const artist=(track.artist||'').toLowerCase()
      if(recentPaths.includes(track.path)||queue.some(entry=>entry.path===track.path)||(artist&&artists.has(artist)))continue
      artists.add(artist)
      enqueue({name:track.name,path:track.path,durationMs:track.durationMs,songID:track.id,songtype:'S',artist:track.artist,auto:true})
    }
  }catch(error){logError(error.message)}
  finally{filling=false}
}
setInterval(()=>void fillQueue(),4000)
// The same value is in Auto DJ → Settings → Queue and in the Decks bar.
function syncQueueAhead(){$('queue-ahead').value=String(Number(mixSettings.queueAhead)||0)}
$('queue-ahead').onchange=()=>{
  const value=Math.max(0,Math.min(50,Math.round(Number($('queue-ahead').value)||0)))
  mixSettings.queueAhead=value
  try{localStorage.setItem('pinkie-mix-settings',JSON.stringify(mixSettings))}catch{}
  syncQueueAhead()
  void fillQueue()
}
$('sam-rotation').addEventListener('change',()=>void fillQueue())
$('rotation-category').addEventListener('change',()=>void fillQueue())
syncQueueAhead()

// ---------------------------------------------------------------------------
// Radio: encoders (program mix → FFmpeg → Icecast 2), statistic relays and their graph.
let radioConfig={encoders:[],relays:[]}, radioStatus=new Map(), radioCodecs=null, selectedEncoder='', selectedRelay='', radioStats={relays:[],current:0,peak:0,graph:[]}
var pcmNode=null, pcmSending=false, encoderInput=null
// Encoder source: '' = Program bus, or an output device id = whatever is routed to that device.
var encoderSource=''
try{encoderSource=localStorage.getItem('pinkie-encoder-source')||''}catch{}
function connectEncoderSource(){
  if(!encoderInput||!audio)return
  try{master.disconnect(encoderInput)}catch{}
  for(const bus of hardwareBuses.values())try{bus.mix.disconnect(encoderInput)}catch{}
  if(!encoderSource)master.connect(encoderInput)
  else hardwareBuses.get(encoderSource)?.mix.connect(encoderInput)
}
async function renderEncoderSource(){
  const select=$('encoder-source')
  let devices=[]
  try{devices=(await navigator.mediaDevices.enumerateDevices()).filter(device=>device.kind==='audiooutput'&&device.deviceId!=='default'&&device.deviceId!=='communications')}catch{}
  select.replaceChildren(new Option('Program',''),...devices.map(device=>new Option(device.label||'Output '+device.deviceId.slice(0,6),device.deviceId)))
  if(encoderSource&&!devices.some(device=>device.deviceId===encoderSource))select.append(new Option('Saved output (not connected)',encoderSource))
  select.value=encoderSource
}
$('engine-output').onchange=async()=>{
  try{await setEngineOutput($('engine-output').value)}
  catch(error){logError(error.message);alert(error.message);$('engine-output').value=engineOutput}
  renderMixer()
}
navigator.mediaDevices?.addEventListener?.('devicechange',()=>void renderEngineOutput())
void renderEngineOutput()
$('encoder-source').onchange=()=>{
  encoderSource=$('encoder-source').value
  try{localStorage.setItem('pinkie-encoder-source',encoderSource)}catch{}
  connectEncoderSource()
  renderEncoders()
}
navigator.mediaDevices?.addEventListener?.('devicechange',()=>void renderEncoderSource())
void renderEncoderSource()
async function setCapture(on){
  if(!on){pcmSending=false;return}
  await audioGraph()
  if(audio.state!=='running')await audio.resume().catch(()=>{})
  if(!pcmNode){
    // The module holds both pcm-capture and pcm-player: it may be added only once per context.
    await pcmWorklet()
    if(pcmNode)return void(pcmSending=true)
    pcmNode=new AudioWorkletNode(audio,'pcm-capture',{numberOfInputs:1,numberOfOutputs:1,channelCount:2,channelCountMode:'explicit'})
    const silent=audio.createGain()
    silent.gain.value=0
    encoderInput=audio.createGain()
    encoderInput.connect(pcmNode)
    connectEncoderSource()
    pcmNode.connect(silent).connect(audio.destination)
    pcmNode.port.onmessage=({data})=>{
      if(!pcmSending)return
      const pcm=new Int16Array(data.length)
      for(let i=0;i<data.length;i++){const v=Math.max(-1,Math.min(1,data[i]));pcm[i]=v<0?v*32768:v*32767}
      void api['radio-pcm'](pcm).catch(()=>{})
    }
    // Ask for the direct port: from now on the worklet sends PCM straight to the main process.
    await api['radio-port-open']()
    // Safety net: if no audio reaches the encoders through the direct port, use the window path.
    setTimeout(async()=>{
      const status=await api['radio-status']().catch(()=>[])
      if(status.some(item=>item.state!=='idle')&&status.every(item=>!item.bytesIn)){
        logError('Encoders: no audio through the direct port, switching to the window path.')
        pcmNode.port.postMessage('legacy')
      }
    },3000)
  }
  pcmSending=true
}
const encoderFormat=item=>({mp3:'MP3',aac:'AAC',opus:'Opus'}[item.format]||item.format)+': '+item.bitrate+'kb/s, '+(item.format==='opus'?48:item.sampleRate/1000)+'kHz, '+(item.channels===1?'Mono':'Stereo')
function renderEncoders(){
  const body=$('encoders-table').tBodies[0]
  body.replaceChildren()
  radioConfig.encoders.forEach((item,index)=>{
    const status=radioStatus.get(item.id)||{state:'idle'}
    const tr=body.insertRow()
    tr.classList.toggle('selected',item.id===selectedEncoder)
    tr.classList.add('state-'+status.state)
    const time=status.state==='idle'?'':formatTotal(0,status.seconds*1000).replace(/^0 tracks /,'')
    const target=item.host+':'+item.port+item.mount
    const kb=value=>value>=1048576?(value/1048576).toFixed(1)+' MB':Math.round(value/1024)+' KB'
    const detail=status.state==='idle'?(status.message||'Encoder not started')+' · '+target
      :status.state==='connecting'?(status.bytesIn?'Connecting to '+target+'…':audio?.state==='running'?'Waiting for program audio…':'Audio engine is suspended: press Play on a deck once.')
      :'Encoded '+time+', streamed '+kb(status.bytesOut||0)+' → '+target+(status.dropped?' · audio dropped (slow link)':'')
    const cells=[String(index+1),encoderFormat(item),{idle:'Idle',connecting:'Connecting',encoding:'Encoding'}[status.state]||status.state,detail]
    for(const value of cells)tr.insertCell().textContent=value
    tr.title=item.name
    tr.onclick=()=>{selectedEncoder=item.id;renderEncoders()}
    tr.ondblclick=()=>openEncoder(item)
  })
  if(!radioConfig.encoders.length){const tr=body.insertRow(),td=tr.insertCell();td.colSpan=4;td.className='radio-empty';td.textContent='No encoders. Press + to add an Icecast 2 encoder.'}
  const running=[...radioStatus.values()].filter(item=>item.state!=='idle').length
  const sourceName=$('encoder-source').selectedOptions[0]?.textContent||'Program'
  const silentSource=encoderSource&&!hardwareBuses.has(encoderSource)
  $('encoders-note').textContent=radioCodecs&&!radioCodecs.available?'The bundled FFmpeg was not found: encoders cannot start.'
    :(running?running+' encoder(s) on air · source: '+sourceName:'Source: '+sourceName)+(silentSource?' · nothing is routed to this output yet':'')
}
function openEncoder(item={}){
  const form=$('encoder-form')
  form.reset()
  form.dataset.id=item.id||''
  for(const input of form.elements){
    if(!input.name)continue
    if(input.type==='checkbox')input.checked=Boolean(item[input.name])
    else if(input.name==='password'){input.value='';input.placeholder=item.hasPassword?'Unchanged':'Source password'}
    else if(item[input.name]!==undefined)input.value=String(item[input.name])
  }
  if(!item.id){form.elements.name.value='Encoder '+(radioConfig.encoders.length+1)}
  const note=radioCodecs?.formats?Object.entries(radioCodecs.formats).filter(([,ok])=>!ok).map(([key])=>key.toUpperCase()):[]
  $('encoder-codec-note').textContent=note.length?'Not available in the bundled FFmpeg: '+note.join(', ')+'.':''
  showDialog('encoder-dialog')
}
$('encoder-form').onsubmit=async event=>{
  event.preventDefault()
  const form=event.currentTarget, data={}
  for(const input of form.elements){if(!input.name)continue;data[input.name]=input.type==='checkbox'?input.checked:input.value}
  for(const key of ['bitrate','sampleRate','channels','port'])data[key]=Number(data[key])
  const id=form.dataset.id
  const list=id?radioConfig.encoders.map(item=>item.id===id?{...item,...data,id}:item):[...radioConfig.encoders,{...data}]
  try{radioConfig=await api['radio-save'](list,radioConfig.relays);$('encoder-dialog').close();renderEncoders()}
  catch(error){logError(error.message);alert(error.message.replace(/^Error invoking remote method '[^']+': Error: /,''))}
}
bind($('encoder-add'),()=>openEncoder())
bind($('encoder-edit'),()=>{const item=radioConfig.encoders.find(e=>e.id===selectedEncoder);if(item)openEncoder(item)})
bind($('encoder-remove'),async()=>{
  const item=radioConfig.encoders.find(e=>e.id===selectedEncoder)
  if(!item||!confirm('Remove encoder '+item.name+'?'))return
  radioConfig=await api['radio-save'](radioConfig.encoders.filter(e=>e.id!==item.id),radioConfig.relays)
  selectedEncoder='';renderEncoders()
})
async function startEncoder(id){await setCapture(true);await api['radio-start'](id)}
bind($('encoder-start'),()=>selectedEncoder&&startEncoder(selectedEncoder))
bind($('encoder-stop'),()=>selectedEncoder&&api['radio-stop'](selectedEncoder))
bind($('encoder-start-all'),async()=>{for(const item of radioConfig.encoders)await startEncoder(item.id).catch(error=>logError(error.message))})
bind($('encoder-stop-all'),async()=>{for(const item of radioConfig.encoders)await api['radio-stop'](item.id)})
api.onRadioStatus(({encoders,running})=>{
  radioStatus=new Map(encoders.map(item=>[item.id,item]))
  void setCapture(running>0)
  renderEncoders()
})
api.onRadioExit(({name,message})=>{logError('Encoder '+name+': '+message);$('encoders-note').textContent=name+': '+message})
setInterval(async()=>{
  if(![...radioStatus.values()].some(item=>item.state!=='idle'))return
  try{radioStatus=new Map((await api['radio-status']()).map(item=>[item.id,item]))}catch{}
  if(windowVisible('encoders'))renderEncoders()
},1000)
// Statistic relays
function renderRelays(){
  const body=$('relays-table').tBodies[0]
  body.replaceChildren()
  const states=new Map((radioStats.relays||[]).map(item=>[item.id,item]))
  radioConfig.relays.forEach((relay,index)=>{
    const state=states.get(relay.id)||{}
    const tr=body.insertRow()
    tr.classList.toggle('selected',relay.id===selectedRelay)
    const check=document.createElement('input')
    check.type='checkbox';check.checked=relay.enabled;check.title='Enabled'
    check.onclick=async event=>{event.stopPropagation();radioConfig=await api['radio-save'](radioConfig.encoders,radioConfig.relays.map(r=>r.id===relay.id?{...r,enabled:check.checked}:r));renderRelays()}
    tr.insertCell().append(check)
    for(const value of [String(index+1),String(state.listeners??0),String(state.peak??0),state.format||'',state.bitrate||'',state.server||(relay.type==='shoutcast2'?'Shoutcast2':'Icecast2'),state.status||'Waiting…',state.details||relay.url])tr.insertCell().textContent=value
    tr.onclick=()=>{selectedRelay=relay.id;renderRelays()}
    tr.ondblclick=()=>openRelay(relay)
  })
  if(!radioConfig.relays.length){const tr=body.insertRow(),td=tr.insertCell();td.colSpan=9;td.className='radio-empty';td.textContent='No statistic relays. Press + to add your Icecast or Shoutcast server.'}
  $('viewers-current').textContent=String(radioStats.current||0)
  $('viewers-peak').textContent=String(radioStats.peak||0)
}
function openRelay(item={}){
  const form=$('relay-form')
  form.reset()
  form.dataset.id=item.id||''
  for(const input of form.elements){if(!input.name)continue;if(input.type==='checkbox')input.checked=item.id?Boolean(item[input.name]):true;else if(item[input.name]!==undefined)input.value=String(item[input.name])}
  showDialog('relay-dialog')
}
$('relay-form').onsubmit=async event=>{
  event.preventDefault()
  const form=event.currentTarget, data={}
  for(const input of form.elements){if(!input.name)continue;data[input.name]=input.type==='checkbox'?input.checked:input.value.trim()}
  const id=form.dataset.id
  const list=id?radioConfig.relays.map(item=>item.id===id?{...item,...data,id}:item):[...radioConfig.relays,data]
  radioConfig=await api['radio-save'](radioConfig.encoders,list)
  $('relay-dialog').close();renderRelays()
}
bind($('relay-add'),()=>openRelay())
bind($('relay-edit'),()=>{const item=radioConfig.relays.find(r=>r.id===selectedRelay);if(item)openRelay(item)})
bind($('relay-remove'),async()=>{
  const item=radioConfig.relays.find(r=>r.id===selectedRelay)
  if(!item||!confirm('Remove this statistic relay?'))return
  radioConfig=await api['radio-save'](radioConfig.encoders,radioConfig.relays.filter(r=>r.id!==item.id))
  selectedRelay='';renderRelays()
})
bind($('relay-refresh'),()=>api['radio-refresh']())
api.onRadioStats(stats=>{radioStats=stats;renderRelays();drawRelayGraph()})
// Relay graph: current and peak listeners over time.
function drawRelayGraph(){
  const canvas=$('relays-graph')
  if(!canvas.isConnected||!windowVisible('graph'))return
  const rect=canvas.getBoundingClientRect(), ratio=devicePixelRatio||1
  if(rect.width<20||rect.height<20)return
  canvas.width=Math.round(rect.width*ratio);canvas.height=Math.round(rect.height*ratio)
  const g=canvas.getContext('2d')
  g.scale(ratio,ratio)
  const w=rect.width,h=rect.height,left=34,bottom=18,top=8,right=8
  const points=radioStats.graph||[]
  const max=Math.max(10,...points.map(p=>p.peak))
  const scaleMax=Math.ceil(max/5)*5
  g.clearRect(0,0,w,h)
  g.font='10px system-ui';g.fillStyle='#9fa3b6';g.strokeStyle='#30344a';g.lineWidth=1
  for(let i=0;i<=4;i++){
    const y=top+(h-top-bottom)*i/4
    g.beginPath();g.moveTo(left,y+.5);g.lineTo(w-right,y+.5);g.stroke()
    g.fillText(String(Math.round(scaleMax*(1-i/4))),4,y+3)
  }
  const now=Date.now(), first=points.length?points[0].t:now-3600000, span=Math.max(60000,now-first)
  const x=t=>left+(w-left-right)*(t-first)/span, y=v=>top+(h-top-bottom)*(1-v/scaleMax)
  for(let i=0;i<=4;i++){const t=first+span*i/4;g.fillText(new Date(t).toLocaleTimeString('ro-RO',{hour:'2-digit',minute:'2-digit'}),Math.min(w-34,x(t)-12),h-4)}
  for(const [key,color] of [['peak','#c97fa8'],['current','#7fd0a8']]){
    if(!points.length)continue
    g.strokeStyle=color;g.lineWidth=1.6;g.beginPath()
    points.forEach((p,i)=>{const px=x(p.t),py=y(p[key]);i?g.lineTo(px,py):g.moveTo(px,py)})
    g.stroke()
  }
  $('graph-current').textContent=String(radioStats.current||0)
  $('graph-peak').textContent=String(radioStats.peak||0)
}
new ResizeObserver(()=>drawRelayGraph()).observe($('relays-graph'))
async function startRadio(){
  try{
    radioConfig=await api['radio-config']()
    radioStats=await api['radio-stats']()
    radioStatus=new Map((await api['radio-status']()).map(item=>[item.id,item]))
    renderEncoders();renderRelays()
    radioCodecs=await api['radio-codecs']()
    renderEncoders()
    if(radioConfig.encoders.some(item=>item.autoStart)){await setCapture(true);await api['radio-autostart']()}
  }catch(error){logError(error.message)}
}
// ---------------------------------------------------------------------------
// Desktops A/B/C with free windows, like SAM Broadcaster: drag the title to move, drag an edge or
// corner to resize, edges snap to the desktop and to other windows. Windows → add/remove components.
// ---- YouTube Video window: the picture of the deck whose YouTube song is playing ----
// Main sends frames here while this window is on any desktop. Only if it is on none (and Studio is
// on screen) does the picture go to a floating window, so the player is never hidden altogether.
let videoEmbed=null
const videoSlots=[] // slots playing, most recent last
function syncVideoEmbed(){
  // On any desktop counts: like a YouTube tab in a browser, the player is there when you switch to it.
  const on=Boolean(layout?.windows?.ytvideo)
  if(on===videoEmbed)return
  videoEmbed=on
  void api['youtube-video-embed'](on).catch(error=>logError(error.message))
}
function renderVideoIdle(){
  const idle=$('yt-video-idle'),canvas=$('yt-video')
  if(!idle||!canvas)return
  idle.hidden=videoSlots.length>0
  canvas.hidden=!videoSlots.length
  if(videoSlots.length)idle.textContent=''
  else idle.textContent='No YouTube video playing.'
}
api.onYouTubeVideo(({slot,on})=>{
  const index=videoSlots.indexOf(slot)
  if(index>=0)videoSlots.splice(index,1)
  if(on)videoSlots.push(slot)
  renderVideoIdle()
})
let videoBusy=false
api.onYouTubeFrame(async({slot,bytes})=>{
  if(videoBusy||slot!==videoSlots.at(-1))return
  const canvas=$('yt-video')
  if(!canvas)return
  videoBusy=true
  try{
    const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/jpeg'}))
    if(canvas.width!==bitmap.width||canvas.height!==bitmap.height){canvas.width=bitmap.width;canvas.height=bitmap.height}
    canvas.getContext('2d').drawImage(bitmap,0,0)
    bitmap.close()
  }catch{}
  videoBusy=false
})
const windowDefs=[
  ['decks','Decks & Auto DJ','.deck-dock'],
  ['fx','Special FX','#fx-deck'],
  ['library','SAM Library','.catalog-panel'],
  ['queue','Queue','.queue-panel'],
  ['history','History','.history-panel'],
  ['now','Now playing','.playback-status'],
  ['preview','Program preview','.program'],
  ['sources','Sources','.docks .sources'],
  ['scene','Scene','.scene-card'],
  ['mixer','Audio mixer','#mixer-dialog'],
  ['encoders','Encoders','.encoders-panel'],
  ['relays','Statistic Relays','.relays-panel'],
  ['graph','Statistic Relays Graph','.graph-panel'],
  ['youtube','YouTube Player','.youtube-panel'],
  ['ytvideo','YouTube Video','.ytvideo-panel'],
  ['alerts','Stream Alerts','#alerts-panel'],
  // Live chat: one window per desktop, so it can be open on A, B and C at the same time.
  ['chat-A','Live chat','#chat-A'],
  ['chat-B','Live chat','#chat-B'],
  ['chat-C','Live chat','#chat-C']
]
const desktopNames=['A','B','C']
const defaultDesktops={
  A:{decks:[0,0,.62,.3],fx:[.62,0,.38,.3],library:[0,.3,.4,.7],queue:[.4,.3,.3,.7],now:[.7,.3,.3,.12],history:[.7,.42,.3,.58]},
  B:{preview:[0,0,.62,1],sources:[.62,0,.38,.55],scene:[.62,.55,.38,.45]},
  C:{encoders:[0,0,.6,.3],relays:[0,.3,.6,.25],graph:[0,.55,.6,.45],mixer:[.6,0,.4,1]}
}
// Windows added after a layout was saved go to desktop C (if C is still empty there).
const laterWindows=['mixer','encoders','relays','graph']
const layoutKey='pinkie-desktops'
const windowsById=new Map()
let layout=null, topZ=10
function defaultLayout(){
  const windows={}
  for(const name of desktopNames)for(const [id,[x,y,w,h]] of Object.entries(defaultDesktops[name]))windows[id]={desktop:name,x,y,w,h,z:1}
  return {active:'A',windows}
}
function loadLayout(){
  try{
    const saved=JSON.parse(localStorage.getItem(layoutKey)||'null')
    if(saved&&typeof saved.windows==='object'&&desktopNames.includes(saved.active)){
      if(!saved.migrated13&&!Object.values(saved.windows).some(place=>place.desktop==='C'))
        for(const id of laterWindows)if(!saved.windows[id]){const [x,y,w,h]=defaultDesktops.C[id];saved.windows[id]={desktop:'C',x,y,w,h,z:1}}
      saved.migrated13=true
      return saved
    }
  }catch(error){logError('Could not read the desktop layout: '+error.message)}
  return defaultLayout()
}
function saveLayout(){try{localStorage.setItem(layoutKey,JSON.stringify(layout))}catch(error){logError(error.message)}syncVideoEmbed()}
const desktopElement=name=>document.querySelector('.desktop[data-desktop="'+name+'"]')
function windowVisible(id){
  const place=layout?.windows[id]
  return Boolean(place&&place.desktop===layout.active)
}
function placeWindow(id){
  const win=windowsById.get(id), place=layout.windows[id]
  if(!win)return
  if(!place){$('parking').append(win);return}
  const target=desktopElement(place.desktop)
  if(win.parentElement!==target)target.append(win)
  Object.assign(win.style,{left:place.x*100+'%',top:place.y*100+'%',width:place.w*100+'%',height:place.h*100+'%',zIndex:String(place.z||1)})
  topZ=Math.max(topZ,place.z||1)
}
function showDesktop(name){
  layout.active=name
  for(const element of document.querySelectorAll('.desktop'))element.classList.toggle('active',element.dataset.desktop===name)
  for(const control of document.querySelectorAll('.desktop-switch button'))control.setAttribute('aria-selected',String(control.dataset.desktop===name))
  saveLayout()
  renderWindowsMenu()
  if(windowVisible('history'))void loadHistory()
  if(windowVisible('queue'))updateQueueEta()
  if(windowVisible('graph'))requestAnimationFrame(drawRelayGraph)
}
function bringToFront(id){
  const place=layout.windows[id]
  if(!place||place.z===topZ)return
  place.z=++topZ
  windowsById.get(id).style.zIndex=String(place.z)
  saveLayout()
}
function addWindow(id){
  const current=layout.windows[id]
  const preset=defaultDesktops[layout.active][id]||Object.values(defaultDesktops).map(desk=>desk[id]).find(Boolean)||[.3,.2,.4,.45]
  const [x,y,w,h]=current&&current.desktop!==layout.active?[current.x,current.y,current.w,current.h]:preset
  layout.windows[id]={desktop:layout.active,x,y,w,h,z:++topZ}
  placeWindow(id)
  saveLayout()
  renderWindowsMenu()
  if(id==='history')void loadHistory()
  if(id==='graph')requestAnimationFrame(drawRelayGraph)
  if(id==='mixer')void Promise.all(decks.map(deck=>deckAudio(deck))).then(renderMixer).catch(error=>logError(error.message))
  if(id==='youtube')renderYouTubeNow()
}
function closeWindow(id){
  delete layout.windows[id]
  placeWindow(id)
  saveLayout()
  renderWindowsMenu()
}
function renderWindowsMenu(){
  const menu=$('windows-menu')
  menu.replaceChildren()
  const heading=document.createElement('h3')
  heading.textContent='Desktop '+layout.active+' · windows'
  menu.append(heading)
  for(const [id,title] of windowDefs){
    // Live chat: each desktop has its own window; the menu shows the one of this desktop.
    if(id.startsWith('chat-')&&id!=='chat-'+layout.active)continue
    const place=layout.windows[id]
    const item=document.createElement('button')
    item.type='button'
    item.className='windows-item'
    const here=place?.desktop===layout.active
    item.setAttribute('aria-pressed',String(here))
    const check=document.createElement('span'),name=document.createElement('span'),where=document.createElement('small')
    check.textContent=here?'✓':''
    name.textContent=title
    where.textContent=here?'':id.startsWith('chat-')?desktopNames.filter(name=>layout.windows['chat-'+name]).join(', ').replace(/^(.+)$/,'also on $1'):place?'on '+place.desktop:''
    item.append(check,name,where)
    item.title=here?'Remove from this desktop':id.startsWith('chat-')?'Add to desktop '+layout.active+' (stays on the other desktops too)':place?'Move to desktop '+layout.active:'Add to desktop '+layout.active
    item.onclick=()=>{here?closeWindow(id):addWindow(id)}
    menu.append(item)
  }
  const reset=document.createElement('button')
  reset.type='button'
  reset.className='windows-reset'
  reset.textContent='Restore the default layout (all desktops)'
  reset.onclick=()=>{
    if(!confirm('Restore the default windows on desktops A, B and C?'))return
    const active=layout.active
    layout=defaultLayout()
    layout.active=active
    for(const [id] of windowDefs)placeWindow(id)
    showDesktop(active)
  }
  menu.append(reset)
}
// Snapping: move an edge to a nearby desktop edge or window edge (within 8 px).
function snapEdges(id,rect,area,edges){
  const lines={x:[0,area.width],y:[0,area.height]}
  for(const [other,place] of Object.entries(layout.windows)){
    if(other===id||place.desktop!==layout.active)continue
    lines.x.push(place.x*area.width,(place.x+place.w)*area.width)
    lines.y.push(place.y*area.height,(place.y+place.h)*area.height)
  }
  const near=(value,axis)=>{let best=null;for(const line of lines[axis])if(Math.abs(line-value)<=8&&(best===null||Math.abs(line-value)<Math.abs(best-value)))best=line;return best}
  if(edges.move){
    const left=near(rect.left,'x'),right=near(rect.left+rect.width,'x'),top=near(rect.top,'y'),bottom=near(rect.top+rect.height,'y')
    if(left!==null)rect.left=left;else if(right!==null)rect.left=right-rect.width
    if(top!==null)rect.top=top;else if(bottom!==null)rect.top=bottom-rect.height
    return rect
  }
  if(edges.e){const v=near(rect.left+rect.width,'x');if(v!==null)rect.width=v-rect.left}
  if(edges.s){const v=near(rect.top+rect.height,'y');if(v!==null)rect.height=v-rect.top}
  if(edges.w){const v=near(rect.left,'x');if(v!==null){rect.width+=rect.left-v;rect.left=v}}
  if(edges.n){const v=near(rect.top,'y');if(v!==null){rect.height+=rect.top-v;rect.top=v}}
  return rect
}
function startWindowDrag(event,id,mode){
  if(event.button!==0)return
  const win=windowsById.get(id), place=layout.windows[id], desk=win.parentElement
  if(!place||!desk.classList.contains('desktop'))return
  event.preventDefault()
  bringToFront(id)
  const area=desk.getBoundingClientRect()
  const start={x:event.clientX,y:event.clientY,left:place.x*area.width,top:place.y*area.height,width:place.w*area.width,height:place.h*area.height}
  const edges=mode==='move'?{move:true}:{n:mode.includes('n'),s:mode.includes('s'),e:mode.includes('e'),w:mode.includes('w')}
  const minW=Math.min(150,area.width), minH=Math.min(70,area.height)
  // Every window touching the dragged edge's line moves with it, like one separator between cards
  // (single-edge drags only; hold Alt to resize just this window).
  const linked=[]
  const single=['n','s','e','w'].includes(mode)
  if(single){
    const horizontal=mode==='n'||mode==='s'
    const line=mode==='e'?start.left+start.width:mode==='w'?start.left:mode==='s'?start.top+start.height:start.top
    const rects=Object.entries(layout.windows).filter(([other,o])=>other!==id&&o.desktop===layout.active)
      .map(([other,o])=>({id:other,r:{left:o.x*area.width,top:o.y*area.height,width:o.w*area.width,height:o.h*area.height}}))
    const span=r=>horizontal?[r.left,r.left+r.width]:[r.top,r.top+r.height]
    const near=(a,b)=>Math.abs(a-b)<=4
    const edgeOf=r=>horizontal?(near(r.top,line)?'top':near(r.top+r.height,line)?'bottom':''):(near(r.left,line)?'left':near(r.left+r.width,line)?'right':'')
    const spans=[span(start)]
    let added=true
    while(added){
      added=false
      for(const item of rects){
        if(linked.some(n=>n.id===item.id))continue
        const edge=edgeOf(item.r), [a,b]=span(item.r)
        if(!edge||!spans.some(([c,d])=>a<d-2&&b>c+2))continue
        linked.push({...item,edge});spans.push([a,b]);added=true
      }
    }
  }
  const target=event.currentTarget
  target.setPointerCapture(event.pointerId)
  win.classList.add('dragging')
  target.onpointermove=move=>{
    const dx=move.clientX-start.x, dy=move.clientY-start.y
    let rect={left:start.left,top:start.top,width:start.width,height:start.height}
    if(edges.move){rect.left+=dx;rect.top+=dy}
    if(edges.e)rect.width=start.width+dx
    if(edges.s)rect.height=start.height+dy
    if(edges.w){rect.width=start.width-dx;rect.left=start.left+dx}
    if(edges.n){rect.height=start.height-dy;rect.top=start.top+dy}
    if(!move.altKey)rect=snapEdges(id,rect,area,edges)
    // Keep a usable size and keep the window inside the desktop.
    if(rect.width<minW){if(edges.w)rect.left-=minW-rect.width;rect.width=minW}
    if(rect.height<minH){if(edges.n)rect.top-=minH-rect.height;rect.height=minH}
    rect.width=Math.min(rect.width,area.width);rect.height=Math.min(rect.height,area.height)
    rect.left=Math.max(0,Math.min(area.width-rect.width,rect.left))
    rect.top=Math.max(0,Math.min(area.height-rect.height,rect.top))
    if(!move.altKey&&linked.length){
      // Clamp the shared line so every linked window keeps its minimum size.
      const min=mode==='n'||mode==='s'?minH:minW
      let line=mode==='e'?rect.left+rect.width:mode==='w'?rect.left:mode==='s'?rect.top+rect.height:rect.top
      for(const n of linked){
        if(n.edge==='left')line=Math.min(line,n.r.left+n.r.width-min)
        if(n.edge==='top')line=Math.min(line,n.r.top+n.r.height-min)
        if(n.edge==='right')line=Math.max(line,n.r.left+min)
        if(n.edge==='bottom')line=Math.max(line,n.r.top+min)
      }
      if(mode==='e')rect.width=line-rect.left
      if(mode==='w'){rect.width+=rect.left-line;rect.left=line}
      if(mode==='s')rect.height=line-rect.top
      if(mode==='n'){rect.height+=rect.top-line;rect.top=line}
      for(const n of linked){
        const o=layout.windows[n.id], r={...n.r}
        if(n.edge==='left'){r.left=line;r.width=n.r.left+n.r.width-line}
        if(n.edge==='right')r.width=line-n.r.left
        if(n.edge==='top'){r.top=line;r.height=n.r.top+n.r.height-line}
        if(n.edge==='bottom')r.height=line-n.r.top
        Object.assign(o,{x:r.left/area.width,y:r.top/area.height,w:r.width/area.width,h:r.height/area.height})
        placeWindow(n.id)
      }
    }else for(const n of linked){
      const o=layout.windows[n.id]
      Object.assign(o,{x:n.r.left/area.width,y:n.r.top/area.height,w:n.r.width/area.width,h:n.r.height/area.height})
      placeWindow(n.id)
    }
    Object.assign(place,{x:rect.left/area.width,y:rect.top/area.height,w:rect.width/area.width,h:rect.height/area.height})
    placeWindow(id)
  }
  target.onlostpointercapture=()=>{
    target.onpointermove=null
    target.onlostpointercapture=null
    win.classList.remove('dragging')
    saveLayout()
  }
}
function buildWindows(){
  layout=loadLayout()
  for(const [id,title,selector] of windowDefs){
    const content=document.querySelector(selector)
    if(!content){logError('Missing window content: '+id);continue}
    const win=document.createElement('section'), bar=document.createElement('header'), label=document.createElement('span'), close=document.createElement('button'), body=document.createElement('div')
    win.className='win'
    win.dataset.win=id
    bar.className='win-title'
    label.textContent=title
    close.type='button'
    close.className='win-close'
    close.textContent='×'
    close.title='Close (Windows menu adds it back)'
    close.setAttribute('aria-label','Close '+title)
    close.onclick=()=>closeWindow(id)
    close.onpointerdown=event=>event.stopPropagation()
    bar.append(label,close)
    body.className='win-body'
    body.append(content)
    win.append(bar,body)
    for(const edge of ['n','s','e','w','ne','nw','se','sw']){
      const handle=document.createElement('div')
      handle.className='win-edge win-'+edge
      handle.onpointerdown=event=>startWindowDrag(event,id,edge)
      win.append(handle)
    }
    bar.onpointerdown=event=>startWindowDrag(event,id,'move')
    bar.ondblclick=()=>{
      // Double-click the title: maximise on this desktop, or restore.
      const place=layout.windows[id]
      if(!place)return
      if(place.restore){Object.assign(place,place.restore);delete place.restore}
      else{place.restore={x:place.x,y:place.y,w:place.w,h:place.h};Object.assign(place,{x:0,y:0,w:1,h:1})}
      placeWindow(id);saveLayout()
    }
    win.addEventListener('pointerdown',()=>bringToFront(id))
    windowsById.set(id,win)
    placeWindow(id)
  }
  // Old fixed-layout containers are no longer used.
  for(const selector of ['.audio-dock','.docks'])document.querySelector(selector)?.remove()
  for(const control of document.querySelectorAll('.desktop-switch button'))control.onclick=()=>showDesktop(control.dataset.desktop)
  showDesktop(layout.active)
}
buildWindows()
// The Windows menu opens under its button.
$('windows-menu').addEventListener('beforetoggle',event=>{
  if(event.newState!=='open')return
  renderWindowsMenu()
  const rect=$('windows-open').getBoundingClientRect()
  Object.assign($('windows-menu').style,{position:'fixed',left:rect.left+'px',top:(rect.bottom+4)+'px'})
})
// ---- Windows volume (toolbar): default microphone and speakers, as in the Windows Volume Mixer ----
{
  const strips={}
  for(const box of document.querySelectorAll('#win-volume .win-vol')){
    const flow=box.dataset.flow
    const strip={box,input:box.querySelector('input'),mute:box.querySelector('.win-mute'),bar:box.querySelector('.win-meter i'),level:0,dragging:false,state:null,sent:0}
    strips[flow]=strip
    strip.input.addEventListener('pointerdown',()=>{strip.dragging=true})
    window.addEventListener('pointerup',()=>{strip.dragging=false})
    strip.input.addEventListener('input',()=>{
      const now=performance.now()
      if(now-strip.sent>40){strip.sent=now;void api['windows-volume-set'](flow,'volume',Number(strip.input.value)/100)}
      strip.box.title=tooltip(flow,strip.state,Number(strip.input.value))
    })
    strip.input.addEventListener('change',()=>{void api['windows-volume-set'](flow,'volume',Number(strip.input.value)/100)})
    strip.input.addEventListener('wheel',event=>{
      event.preventDefault()
      strip.input.value=String(Math.max(0,Math.min(100,Number(strip.input.value)-Math.sign(event.deltaY)*2)))
      void api['windows-volume-set'](flow,'volume',Number(strip.input.value)/100)
    },{passive:false})
    strip.mute.onclick=()=>{if(strip.state)void api['windows-volume-set'](flow,'mute',!strip.state.mute)}
  }
  function tooltip(flow,state,volume){
    if(!state)return (flow==='render'?'Speakers':'Microphone')+': no Windows device'
    return (flow==='render'?'Speakers':'Microphone')+' · '+state.name+' · '+Math.round(volume)+'%'+(state.mute?' · muted':'')+'\nWindows volume (same as the Windows Volume Mixer). Click the icon to mute.'
  }
  let seen=false
  api.onWindowsVolume?.(data=>{
    seen=true
    for(const flow of ['render','capture']){
      const strip=strips[flow], state=data?.[flow]||null
      strip.state=state
      strip.box.classList.toggle('muted',Boolean(state?.mute))
      strip.box.classList.toggle('missing',!state)
      if(state&&!strip.dragging&&performance.now()-strip.sent>400)strip.input.value=String(Math.round(state.volume*100))
      // Peak meter: quick attack, slow release; dB-like scale.
      const peak=state&&!state.mute?state.peak:0
      const target=peak>0?Math.max(0,1+Math.log10(peak)/3):0
      strip.level=target>strip.level?target:Math.max(target,strip.level-.06)
      strip.bar.style.transform='scaleX('+strip.level.toFixed(3)+')'
      strip.box.title=tooltip(flow,state,Number(strip.input.value))
      strip.mute.setAttribute('aria-pressed',String(Boolean(state?.mute)))
    }
  })
  api['windows-volume-start']?.().catch(()=>{})
  setTimeout(()=>{if(!seen)$('win-volume').classList.add('unavailable')},6000)
}
bind($('mixer-settings'),()=>showSettings('Audio'))
// ---- Live chat (YouTube, Twitch, Kick), one window per desktop, all showing the same flow ----
{
  const chatIcons={youtube:'YouTube',twitch:'Twitch',kick:'Kick',tiktok:'TikTok'}
  const chatNames={youtube:'YouTube',twitch:'Twitch',kick:'Kick',tiktok:'TikTok'}
  const panels=['A','B','C'].map(name=>$('chat-'+name))
  const palette=['#ff8fb1','#8fd3ff','#ffd27a','#b9a2ff','#7fe0b0','#ffa77a','#f0b59f','#9ee6ff']
  const colorFor=name=>{let hash=0;for(const char of name)hash=(hash*31+char.charCodeAt(0))|0;return palette[Math.abs(hash)%palette.length]}
  const time=ts=>{const date=new Date(ts);return String(date.getHours()).padStart(2,'0')+':'+String(date.getMinutes()).padStart(2,'0')}
  const errors={no_username:'enter your TikTok @username in Settings → Accounts → TikTok (or reconnect the account)',signing_limit:'TikTok signing limit reached, retrying in 5 minutes',connection_error:'could not connect, retrying',connector_missing:'TikTok support is missing from this build',no_live:'connected · waiting for a live broadcast on your channel (checked every minute)',no_channel:'channel not found yet',account_check_failed:'could not check the account (reconnect it in Settings → Accounts)',no_video:'waiting for a YouTube live',stream_ended:'live ended',offline:'offline',channel_not_found:'channel not found',
    chatroom_lookup_failed:'Kick did not answer, retrying',chat_disabled:'chat is disabled on this live',chat_unavailable:'chat not available yet',
    disconnected:'reconnecting…',poll_failed:'reconnecting…',pusher_error:'reconnecting…',channel_unavailable:'channel unavailable',websocket_missing:'not supported in this build'}
  function line(item){
    const row=document.createElement('div')
    row.className='chat-line kind-'+item.kind+(item.history?' history':'')
    const icon=document.createElement('span')
    icon.className='chat-icon'
    icon.title=chatIcons[item.platform]||item.platform
    icon.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true">'+(platformIcons[chatIcons[item.platform]]||'')+'</svg>'
    const when=document.createElement('time')
    when.textContent=time(item.ts)
    const author=document.createElement('b')
    author.textContent=item.author
    author.style.color=item.color||colorFor(item.author)
    const text=document.createElement('span')
    text.className='chat-text'
    text.textContent=item.text
    row.append(icon,when,author)
    if(item.amount){const amount=document.createElement('em');amount.textContent=item.amount;row.append(amount)}
    row.append(text)
    return row
  }
  function atBottom(list){return list.scrollHeight-list.scrollTop-list.clientHeight<40}
  function add(items){
    for(const panel of panels){
      const list=panel.querySelector('.chat-list'), stick=atBottom(list)
      list.querySelector('.chat-empty')?.remove()
      for(const item of items)list.append(line(item))
      while(list.children.length>300)list.firstElementChild.remove()
      if(stick)list.scrollTop=list.scrollHeight
      else panel.querySelector('.chat-jump').hidden=false
    }
  }
  function renderStates(states){
    for(const panel of panels){
      const box=panel.querySelector('.chat-status')
      box.replaceChildren()
      const entries=Object.entries(states||{})
      if(!entries.length){
        const note=document.createElement('span')
        note.className='chat-hint'
        note.textContent='Connect YouTube, Twitch, TikTok or Kick (Settings → Accounts) to see their chat here.'
        box.append(note)
        continue
      }
      for(const [platform,info] of entries){
        const chip=document.createElement('span')
        chip.className='chat-chip state-'+info.state
        chip.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true">'+(platformIcons[chatIcons[platform]]||'')+'</svg><i></i>'
        chip.title=chatNames[platform]+': '+(info.state==='connected'?'connected'+(info.target&&platform!=='youtube'?' · '+info.target:''):errors[info.error]||info.state)+(info.detail?' · '+info.detail:'')
        box.append(chip)
      }
    }
  }
  for(const panel of panels){
    const list=panel.querySelector('.chat-list'), jump=panel.querySelector('.chat-jump')
    const empty=document.createElement('p')
    empty.className='chat-empty'
    empty.textContent='Chat messages from your live streams appear here.'
    list.append(empty)
    list.addEventListener('scroll',()=>{if(atBottom(list))jump.hidden=true})
    jump.onclick=()=>{list.scrollTop=list.scrollHeight;jump.hidden=true}
  }
  api.onChatMessage?.(item=>add([item]))
  api.onChatState?.(states=>renderStates(states))
  api['chat-start']?.().then(snapshot=>{
    if(snapshot?.messages?.length)add(snapshot.messages)
    renderStates(snapshot?.states)
  }).catch(error=>logError('Live chat: '+error.message))
}
loadWorkspace()
renderScenes()
void restoreVisualSources()
if(pendingAudio.length){
  void restoreAudioSources(true)
  document.addEventListener('pointerdown',()=>{if(audio?.state==='suspended')void audio.resume().catch(error=>logError(error.message))},{once:true})
}
Promise.all([devices(),refreshOutputs(),renderAccounts(),api.settings().then(value=>{settings=value;renderSettings();void renderAccounts();void loadCatalog();void startRadio();void recoverSession()})]).catch(error=>logError(error.message))
window.addEventListener('error',event=>logError(event.message))
window.addEventListener('unhandledrejection',event=>logError(event.reason?.message||event.reason))
window.addEventListener('beforeunload',()=>clearInterval(mixerTimer))

// ======================================================================= TikTok LIVE: TTS, alerts, Gift Jar, Top likes
// Ported from Pinkie LIVE 0.6. Speech and alert sounds play on the Special FX channel (its output, volume and ducker).
const TTS_DEFAULTS={enabled:false,voice:'F2',backend:'dml',deviceId:'0',threads:'4',steps:'4',rate:'1.2',volume:'100',maxChars:'150',cooldown:'1',readName:false,filterEnabled:true,filterMode:'remove',excludedPhrases:'',excludedCharacters:'()[]{}<>'}
const ALERT_SETTINGS_DEFAULTS={enabled:false,tiktok:true,youtube:true,counter:false,sounds:true,volume:'35',duration:'6'}
const TTS_VOICES=[['F1','F1 · Calm & clear'],['F2','F2 · Bright & cheerful'],['F3','F3 · Warm'],['F4','F4 · Soft'],['F5','F5 · Mature'],['M1','M1 · Calm & clear'],['M2','M2 · Deep'],['M3','M3 · Warm'],['M4','M4 · Bright'],['M5','M5 · Mature']]
const ttsOptions=(source=settings)=>{
  const raw={...TTS_DEFAULTS,...(source?.TTS||{})}
  return {...raw,enabled:raw.enabled===true,readName:raw.readName===true,filterEnabled:raw.filterEnabled!==false,
    excludedPhrases:String(raw.excludedPhrases||'').split('\n').map(line=>line.trim()).filter(Boolean),
    maxChars:Number(raw.maxChars)||150,cooldown:Number(raw.cooldown)||0,rate:Number(raw.rate)||1.05,volume:Math.max(0,Math.min(100,Number(raw.volume)))}
}
const alertOptions=()=>({...ALERT_SETTINGS_DEFAULTS,...(settings?.Alerts||{})})
// The same text rules as Pinkie LIVE.
function ttsFilterText(text,options){
  if(!options.filterEnabled)return String(text)
  let value=String(text)
  for(const entry of options.excludedPhrases){
    const phrase=String(entry).trim()
    if(!phrase)continue
    const pattern=new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu')
    if(options.filterMode==='skip'&&pattern.test(value))return null
    value=value.replace(pattern,' ')
  }
  for(const char of String(options.excludedCharacters||''))value=value.split(char).join(' ')
  return value.replace(/\s+([,.!?;:])/g,'$1').replace(/\s+/g,' ').trim()
}
function ttsText(message,options,checkMember=true){
  if(checkMember&&!message?.member)return null
  let text=String(message.text??'').trim()
  if(!text||text.startsWith('!'))return null
  text=text.replace(/https?:\/\/\S+|www\.\S+/gi,' ').replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}‍️]/gu,' ').replace(/\s+/g,' ').trim()
  text=ttsFilterText(text,options)
  if(!text||text.length<2)return null
  text=[...text].slice(0,Math.min(150,Math.max(20,options.maxChars||150))).join('')
  return options.readName?`${String(message.author).slice(0,40)} spune: ${text}`:text
}
const ttsState={items:[],recent:new Map(),skipped:0,members:0,unknown:0,paused:false,playing:false,engine:{state:'idle'}}
const ttsElement=new Audio(), alertElement=new Audio()
let ttsRouted=null
async function fxInput(){
  const player=await fxChannel()
  if(!ttsRouted){
    const input=player.channel.processing.input
    audio.createMediaElementSource(ttsElement).connect(input)
    audio.createMediaElementSource(alertElement).connect(input)
    ttsRouted=input
  }
  return ttsRouted
}
function ttsAccept(message){
  if(message?.platform!=='tiktok'||message.kind!=='chat')return
  if(message.member)ttsState.members++
  else if(['unknown','owner_unverified'].includes(message.evidence))ttsState.unknown++
  renderTTSCounters()
  const options=ttsOptions()
  if(!options.enabled||ttsState.paused)return
  const text=ttsText(message,options)
  const now=Date.now()/1000, at=(message.ts||Date.now())/1000
  if(!text||now-at>20)return
  const who=message.uid||message.author
  const previous=ttsState.recent.get(who)
  if(previous&&(now-previous.at<options.cooldown||(text===previous.text&&now-previous.at<30))){ttsState.skipped++;return}
  ttsState.recent.set(who,{text,at:now})
  if(ttsState.recent.size>1000)ttsState.recent.delete(ttsState.recent.keys().next().value)
  if(ttsState.items.length>=20){ttsState.skipped++;return}
  ttsState.items.push({...message,text,at})
  void ttsPump()
}
async function ttsPlay(text,options){
  const bytes=await api['tts-speak']({text,voice:options.voice,rate:options.rate,steps:Number(options.steps),backend:options.backend,deviceId:Number(options.deviceId),threads:Number(options.threads)})
  await fxInput()
  const url=URL.createObjectURL(new Blob([bytes],{type:'audio/wav'}))
  try{
    ttsElement.src=url
    ttsElement.volume=options.volume/100
    await new Promise((resolve,reject)=>{
      ttsElement.onended=resolve
      ttsElement.onerror=()=>reject(Error('The voice could not play.'))
      ttsElement.onabort=resolve
      ttsElement.play().catch(reject)
    })
  }finally{ttsElement.onended=ttsElement.onerror=ttsElement.onabort=null;URL.revokeObjectURL(url)}
}
async function ttsPump(){
  if(ttsState.playing||ttsState.paused)return
  let item=null
  while(ttsState.items.length){
    const next=ttsState.items.shift()
    if(Date.now()/1000-next.at<=20){item=next;break}
    ttsState.skipped++
  }
  if(!item)return
  ttsState.playing=true
  try{await ttsPlay(item.text,ttsOptions())}
  catch(error){if(!/speech_(cancelled|stopped|empty)/.test(error.message))logError('TTS: '+error.message.replace(/^Error invoking remote method '[^']+': Error: /,''))}
  finally{ttsState.playing=false}
  void ttsPump()
}
function ttsStop(){ttsElement.pause();ttsElement.removeAttribute('src');ttsElement.load();void api['tts-cancel']().catch(()=>{})}
function ttsEngineLine(state=ttsState.engine){
  const backend=String(state.backend||'').toUpperCase()
  if(state.state==='downloading')return 'SUPERTONIC 3 · DOWNLOADING THE VOICE MODEL · '+(state.progress||0)+'%'
  if(state.state==='loading')return 'SUPERTONIC 3 · LOADING'
  if(state.state==='error')return 'SUPERTONIC 3 · ERROR · '+(state.error||'')
  if(state.state==='ready'||state.state==='speaking')return 'SUPERTONIC 3 · '+(state.state==='speaking'?'SPEAKING':'READY')+' · '+backend+(state.fallback?' · CPU FALLBACK':'')
  return state.models===null?'SUPERTONIC 3 · THE VOICE MODEL (~400 MB) IS DOWNLOADED ON FIRST USE':'SUPERTONIC 3 · NOT LOADED'
}
function renderTTSCounters(){
  const box=document.getElementById('tts-counters')
  if(box)box.textContent=`Confirmed Fan Club messages: ${ttsState.members}. Unknown/unverified membership: ${ttsState.unknown} — skipped by TTS.`
}
api.onTTSState?.(state=>{
  ttsState.engine={...ttsState.engine,...state}
  const line=document.getElementById('tts-engine')
  if(line)line.textContent=ttsEngineLine()
})
api.onChatMessage?.(message=>ttsAccept(message))

// Alert sounds, as on pinkie.ro: subscribe.wav for every new alert, unsubscribe.wav when YouTube subscribers drop.
// They play on the Special FX channel, so they follow its routing (Program = on the live) and its Duck.
let alertSoundUrl=null
async function playAlertSound(data){
  if(!data?.sound)return
  await fxInput()
  if(alertSoundUrl)void api.release(alertSoundUrl).catch(()=>{})
  alertSoundUrl=await api.track(data.sound)
  alertElement.src=alertSoundUrl
  alertElement.volume=Math.max(0,Math.min(100,Number(data.volume)||0))/100
  await alertElement.play()
}
api.onLiveAlert?.(data=>{
  void playAlertSound(data).catch(error=>logError('Alert sound: '+error.message))
  streamAlertsSeen(data)
})

// Scene sources: local overlay pages served by Studio (127.0.0.1:17842).
const LIVE_OVERLAYS={alerts:['alerts.html','Alerts',660,220],jar:['jar.html','Gift Jar',480,640],likes:['likes.html','Top 5 likes',300,400]}
async function addLiveOverlay(kind){
  const [page,name,width,height]=LIVE_OVERLAYS[kind]
  const url=await api['overlay-url'](page)
  const id=await api.overlay(url,width,height)
  const image=new Image()
  overlays.set(id,image)
  layer(name,image,{overlay:id,descriptor:{kind:'overlay',url,width,height}})
}

// Settings tabs: TTS · Alerts · Gift Jar & Top likes (group "Boards").
function settingsField(parent,title,element,hint){
  const label=document.createElement('label')
  label.append(title,element)
  if(hint){const small=document.createElement('small');small.className='field-hint';small.textContent=hint;label.append(small)}
  parent.append(label)
  return element
}
function settingsInput(name,value,type='text',extra={}){
  const input=document.createElement('input')
  input.name=name;input.type=type
  // min/max/step first: a range input clamps its value to the limits it has when the value is set.
  Object.assign(input,extra)
  if(type==='checkbox')input.checked=value===true
  else input.value=value??''
  return input
}
function settingsSelect(name,choices,value){
  const select=document.createElement('select')
  select.name=name
  select.replaceChildren(...choices.map(([option,text])=>new Option(text,option)))
  select.value=choices.some(([option])=>option===String(value))?String(value):choices[0][0]
  return select
}
function settingsNote(parent,text,className='settings-help'){const p=document.createElement('p');p.className=className;p.textContent=text;parent.append(p);return p}
function liveSection(group){
  const details=document.createElement('details'), summary=document.createElement('summary')
  details.className='settings live-settings';details.dataset.group=group;summary.textContent=group
  details.append(summary)
  $('fields').append(details)
  return details
}
function renderLiveSettings(){
  for(const old of $('fields').querySelectorAll('.live-settings'))old.remove()
  const t=ttsOptions(), raw={...TTS_DEFAULTS,...(settings?.TTS||{})}
  // ---- TTS
  const tts=liveSection('TTS')
  const enabled=settingsInput('TTS.enabled',t.enabled,'checkbox')
  settingsField(tts,'Read the TikTok LIVE chat aloud (TTS)',enabled)
  settingsField(tts,'Voice',settingsSelect('TTS.voice',TTS_VOICES,raw.voice))
  settingsNote(tts,'10 local neural voices · CPU or DirectML GPU processing · automatic CPU fallback. No cloud API.')
  const engine=settingsNote(tts,ttsEngineLine(),'tts-engine');engine.id='tts-engine'
  const rate=settingsInput('TTS.rate',raw.rate,'range',{min:'0.75',max:'1.5',step:'0.05'})
  const rateLabel=settingsField(tts,'Speed · '+Number(raw.rate).toFixed(2)+'×',rate)
  rate.oninput=()=>{rateLabel.parentElement.firstChild.textContent='Speed · '+Number(rate.value).toFixed(2)+'×'}
  const volume=settingsInput('TTS.volume',raw.volume,'range',{min:'0',max:'100',step:'1'})
  const volumeLabel=settingsField(tts,'Volume · '+raw.volume,volume)
  volume.oninput=()=>{volumeLabel.parentElement.firstChild.textContent='Volume · '+volume.value}
  const sample=document.createElement('textarea')
  sample.rows=2;sample.value='Bună seara, Pink Family! Bine ați venit pe live. Muzica ne aduce împreună.'
  settingsField(tts,'Test phrase',sample)
  const listen=button(tts,'Listen to this voice',async()=>{
    listen.disabled=true
    try{const options=ttsOptions(readSettings());await ttsPlay(sample.value,options)}
    catch(error){if(!/speech_(cancelled|stopped)/.test(error.message))throw error}
    finally{listen.disabled=false}
  })
  settingsField(tts,'Neural processing',settingsSelect('TTS.backend',[['dml','GPU · DirectML · experimental'],['cpu','CPU']],raw.backend))
  settingsField(tts,'GPU adapter index',settingsInput('TTS.deviceId',raw.deviceId,'number',{min:'0',max:'15',step:'1'}))
  settingsField(tts,'CPU threads · also used for GPU fallback',settingsSelect('TTS.threads',[['1','1 · lowest CPU use'],['2','2 · balanced'],['4','4 · higher CPU budget']],raw.threads))
  settingsField(tts,'Neural refinement',settingsSelect('TTS.steps',[['2','2 steps · fastest'],['4','4 steps · fast'],['8','8 steps · better'],['16','16 steps · best']],raw.steps))
  settingsNote(tts,'Fewer steps reduce computation and may change voice quality. GPU fallback is reported by the engine.')
  const heading=document.createElement('h3');heading.textContent='TTS Text Filtering';tts.append(heading)
  settingsField(tts,'Enable text filtering',settingsInput('TTS.filterEnabled',t.filterEnabled,'checkbox'))
  const phrases=document.createElement('textarea')
  phrases.name='TTS.excludedPhrases';phrases.rows=6;phrases.value=raw.excludedPhrases||''
  settingsField(tts,'Excluded phrases · one per line',phrases)
  settingsField(tts,'When a phrase matches',settingsSelect('TTS.filterMode',[['remove','Remove only the phrase'],['skip','Skip the whole message']],raw.filterMode))
  settingsField(tts,'Characters to remove',settingsInput('TTS.excludedCharacters',raw.excludedCharacters))
  const preview=document.createElement('textarea')
  preview.rows=2;preview.placeholder='Type a sample LIVE comment'
  settingsField(tts,'Filter preview',preview)
  const previewOut=settingsNote(tts,'Nothing to read','tts-preview')
  const updatePreview=()=>{const text=ttsText({text:preview.value,author:'Viewer'},ttsOptions(readSettings()),false);previewOut.textContent=text||'Nothing to read'}
  preview.oninput=updatePreview;phrases.addEventListener('input',updatePreview)
  settingsField(tts,'Maximum message length',settingsInput('TTS.maxChars',raw.maxChars,'number',{min:'20',max:'150',step:'1'}))
  settingsField(tts,'Cooldown per member · seconds',settingsInput('TTS.cooldown',raw.cooldown,'number',{min:'0',max:'120',step:'1'}))
  settingsField(tts,'Read the sender\'s name',settingsInput('TTS.readName',t.readName,'checkbox'))
  const rules=document.createElement('ul');rules.className='tts-rules'
  for(const text of ['♡ Confirmed Fan Club only, including inactive hearts.','→ Commands such as !rq and !tombola are skipped.','→ Links and pictographic emoji are removed.','→ Old messages are discarded after 20 seconds.','→ Queue is capped at 20 messages. No replay after reconnecting.']){const li=document.createElement('li');li.textContent=text;rules.append(li)}
  tts.append(rules)
  const controls=document.createElement('div');controls.className='tts-controls';tts.append(controls)
  const pause=button(controls,ttsState.paused?'Resume TTS':'Pause & clear queue',()=>{
    ttsState.paused=!ttsState.paused
    if(ttsState.paused){ttsState.items=[];ttsStop()}else void ttsPump()
    pause.textContent=ttsState.paused?'Resume TTS':'Pause & clear queue'
  })
  button(controls,'Skip current',()=>ttsStop())
  const counters=settingsNote(tts,'','tts-counters');counters.id='tts-counters';renderTTSCounters()
  void api['tts-status']().then(state=>{ttsState.engine={...ttsState.engine,...state};engine.textContent=ttsEngineLine()}).catch(()=>{})
  // ---- Alerts
  const a=alertOptions()
  const alerts=liveSection('Alerts')
  settingsNote(alerts,'The Stream Alerts from pinkie.ro/overlay/youtube: TikTok follow, Heart Me and gifts (with the gift picture) and the YouTube subscriber counter (+/−). Add them to a scene with + Add source → Stream Alerts; the sounds play on the Special FX channel. Watch them yourself in Windows → Stream Alerts.')
  settingsField(alerts,'Show alerts',settingsInput('Alerts.enabled',a.enabled===true,'checkbox'))
  settingsField(alerts,'TikTok alerts · follow, Heart Me, gifts',settingsInput('Alerts.tiktok',a.tiktok!==false,'checkbox'))
  settingsField(alerts,'YouTube subscribers · +/− (needs YouTube in Accounts)',settingsInput('Alerts.youtube',a.youtube!==false,'checkbox'),'Read every 30 seconds. The first reading is the reference: no alert at start. YouTube rounds the number to three significant digits.')
  settingsField(alerts,'Also show the permanent counter',settingsInput('Alerts.counter',a.counter===true,'checkbox'))
  settingsField(alerts,'Play the sounds',settingsInput('Alerts.sounds',a.sounds!==false,'checkbox'))
  const alertVolume=settingsInput('Alerts.volume',a.volume??35,'range',{min:'0',max:'100',step:'1'})
  const alertVolumeLabel=settingsField(alerts,'Volume · '+(a.volume??35),alertVolume).parentElement
  alertVolume.addEventListener('input',()=>{alertVolumeLabel.firstChild.textContent='Volume · '+alertVolume.value})
  const duration=document.createElement('select');duration.name='Alerts.duration'
  for(const value of [4,6,8,10])duration.add(new Option(value+' seconds',String(value)))
  duration.value=String([4,6,8,10].includes(Number(a.duration))?Number(a.duration):6)
  settingsField(alerts,'Alert duration',duration)
  const tests=document.createElement('div');tests.className='tts-controls';alerts.append(tests)
  for(const [type,label] of [['increase','↑ Test subscriber'],['decrease','↓ Test unsubscribe'],['follow','Test follow'],['heartme','Test Heart-Me'],['gift','Test gift ×5']])button(tests,label,()=>api['live-test'](type))
  settingsNote(alerts,'Tests always show, even with alerts off. Save settings first to test a new volume or duration.')
  // ---- Gift Jar & Top likes
  const b={heartMeNames:'Heart Me',...(settings?.Boards||{})}
  const boards=liveSection('Boards')
  settingsNote(boards,'The Gift Jar and the Top 5 likes fill from your TikTok LIVE (the TikTok @username in Accounts). Both start empty on every new LIVE. Add them to a scene with + Add source → Gift Jar / Top 5 likes.')
  settingsField(boards,'Heart Me gift names (comma separated)',settingsInput('Boards.heartMeNames',b.heartMeNames),'These gifts count as Heart Me: jar artwork and the Pink Family alert.')
  const boardButtons=document.createElement('div');boardButtons.className='tts-controls';boards.append(boardButtons)
  button(boardButtons,'Empty the jar and likes now',async()=>{if(confirm('Empty the Gift Jar and the Top 5 likes?'))await api['live-reset']()})
}

// Stream Alerts window: what the control panel on pinkie.ro showed, for you only (it is not part of any scene).
// The preview is the same page as the scene source, so you see each alert exactly as the viewers do.
const streamAlertLog=[]
function streamAlertsSeen(data){
  if(!data?.text)return
  streamAlertLog.unshift({...data,at:new Date()})
  streamAlertLog.length=Math.min(streamAlertLog.length,30)
  const list=$('sa-log')
  if(!list)return
  list.replaceChildren(...streamAlertLog.map(item=>{
    const row=document.createElement('li')
    const time=document.createElement('time');time.textContent=item.at.toLocaleTimeString('ro-RO')
    const platform=document.createElement('small');platform.textContent=(item.platform==='youtube'?'YouTube':'TikTok')+(item.test?' · test':'')
    const text=document.createElement('span');text.textContent=item.text
    row.className=item.type==='decrease'?'down':''
    row.append(time,platform,text)
    return row
  }))
}
function buildStreamAlerts(){
  const panel=$('alerts-panel')
  if(!panel||panel.dataset.ready)return
  panel.dataset.ready='1'
  const tests=panel.querySelector('.sa-tests')
  for(const [type,label] of [['increase','↑ Test'],['decrease','↓ Test'],['follow','Follow'],['heartme','Heart-Me'],['gift','Gift ×5']])
    button(tests,label,()=>void api['live-test'](type))
  const labels={live:'LIVE · connected',offline:'Not LIVE',reconnecting:'Reconnecting…',waiting:'Waiting'}
  async function refresh(){
    try{
      const state=await api['alerts-status']()
      const frame=$('sa-preview')
      if(!frame.src)frame.src=state.url
      const yt=state.youtube
      $('sa-yt-handle').textContent=yt.channel?.handle||'YouTube'
      $('sa-yt-count').textContent=yt.counter===null?'—':Number(yt.counter).toLocaleString('ro-RO')
      $('sa-yt-status').textContent=yt.error?.message||(yt.checked_at?'Read at '+new Date(yt.checked_at*1000).toLocaleTimeString('ro-RO')+' · next in '+yt.next_check_in+' s':'Waiting for the first reading')
      const tt=state.tiktok
      $('sa-tt-handle').textContent=tt.handle.length>1?tt.handle:'@username in Accounts'
      $('sa-tt-likes').textContent=tt.likes===null?'—':Number(tt.likes).toLocaleString('ro-RO')
      $('sa-tt-status').textContent=(labels[tt.status]||tt.status)+' · '+Number(tt.ranked_users||0).toLocaleString('ro-RO')+' in the likes ranking'
      const off=settings?.Alerts?.enabled!==true
      $('sa-off').hidden=!off
    }catch(error){$('sa-yt-status').textContent=error.message}
  }
  void refresh();setInterval(()=>void refresh(),3000)
}
buildStreamAlerts()
