const {contextBridge,ipcRenderer}=require('electron')
const commands=['track-tail','track-head','log-error','record-start','record-write','record-stop','audio-convert','loopback-list','loopback-start','loopback-ready','loopback-stop','file','release','settings','save','accounts','login','logout','oauth-builtin','twitch-categories','kick-categories','live-update','sam','sam-test','sam-rotation','sam-type','sam-categories','sam-types','sam-category','sam-history','sam-category-add','sam-category-remove','sam-song-delete','sam-song-info','sam-song-update','sam-played','sam-request-status','sam-request-name','youtube-requests','youtube-request-status','requests-ready','youtube-search','youtube-load','youtube-command','youtube-signin','youtube-account','youtube-signout','youtube-video-embed','chat-start','chat-refresh','windows-volume-start','windows-volume-set','game-watch','game-list','game-source','sam-played-external','radio-config','radio-save','radio-codecs','radio-start','radio-stop','radio-autostart','radio-pcm','radio-port-open','radio-title','radio-stats','radio-status','radio-refresh','track','overlay','overlay-ack','overlay-url','live-test','live-reset','alert-sound-pick','tts-status','tts-download','tts-speak','tts-cancel','overlay-stop','stream-start','stream-data','stream-stop']
// Direct audio ports go to the page (and from there into AudioWorklets).
ipcRenderer.on('youtube-port',(event,data)=>window.postMessage({pinkie:'youtube-port',slot:data?.slot},'*',event.ports))
ipcRenderer.on('radio-port',event=>window.postMessage({pinkie:'radio-port'},'*',event.ports))
contextBridge.exposeInMainWorld('studio',{
  ...Object.fromEntries(commands.map(name=>[name,(...args)=>ipcRenderer.invoke(name,...args)])),
  onLoopback:callback=>ipcRenderer.on('loopback-data',(_event,data)=>callback(data)),
  onLoopbackExit:callback=>ipcRenderer.on('loopback-exit',(_event,data)=>callback(data)),
  onMenu:callback=>ipcRenderer.on('menu',(_event,data)=>callback(data)),
  onNotice:callback=>ipcRenderer.on('notice',(_event,data)=>callback(data)),
  onLiveAlert:callback=>ipcRenderer.on('live-alert',(_event,data)=>callback(data)),
  onTTSState:callback=>ipcRenderer.on('tts-state',(_event,data)=>callback(data)),
  onFrame:callback=>ipcRenderer.on('overlay-frame',(_event,data)=>callback(data)),
  onRadioStatus:callback=>ipcRenderer.on('radio-status',(_event,data)=>callback(data)),
  onRadioStats:callback=>ipcRenderer.on('radio-stats',(_event,data)=>callback(data)),
  onRadioExit:callback=>ipcRenderer.on('radio-exit',(_event,data)=>callback(data)),
  onYouTubePcm:callback=>ipcRenderer.on('youtube-pcm',(_event,data)=>callback(data)),
  onYouTubeState:callback=>ipcRenderer.on('youtube-state',(_event,data)=>callback(data)),
  onYouTubeFrame:callback=>ipcRenderer.on('youtube-frame',(_event,data)=>callback(data)),
  onYouTubeVideo:callback=>ipcRenderer.on('youtube-video',(_event,data)=>callback(data)),
  onYouTubeAccount:callback=>ipcRenderer.on('youtube-account',(_event,data)=>callback(data)),
  onRequest:callback=>ipcRenderer.on('request',(_event,data)=>callback(data)),
  onChatMessage:callback=>ipcRenderer.on('chat-message',(_event,data)=>callback(data)),
  onChatState:callback=>ipcRenderer.on('chat-state',(_event,data)=>callback(data)),
  onWindowsVolume:callback=>ipcRenderer.on('windows-volume',(_event,data)=>callback(data)),
  onGameEvent:callback=>ipcRenderer.on('game-event',(_event,data)=>callback(data)),
  onStreamExit:callback=>ipcRenderer.on('stream-exit',(_event,data)=>callback(data))
})
