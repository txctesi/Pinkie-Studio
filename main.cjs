const {app,BrowserWindow,Menu,ipcMain,protocol,net,dialog,safeStorage,desktopCapturer,shell,session,MessageChannelMain,powerSaveBlocker}=require('electron')
const {readFileSync,writeFileSync,renameSync,existsSync}=require('node:fs')
const {join,basename,extname}=require('node:path')
const {pathToFileURL}=require('node:url')
const {randomUUID}=require('node:crypto')
const {createStreamHub}=require('./stream-hub.cjs')
const {prepareVideo}=require('./video-prepare.cjs')
const {outputProfile}=require('./output-profile.cjs')
const {execFile,spawn}=require('node:child_process')
const {promisify}=require('node:util')
const {mkdtemp,rm,open,appendFile}=require('node:fs/promises')
const {serveMedia}=require('./media.cjs')
const temporaryMedia=new Map()
const loopback=require('./loopback.cjs')
const samCatalog=require('./sam.cjs')
const {createRequestServer}=require('./req-server.cjs')
const {createRadio,cleanEncoder,cleanRelay}=require('./radio.cjs')
const {createYouTube}=require('./youtube.cjs')
const {createGameWatcher}=require('./game.cjs')
const {createVolume}=require('./volume.cjs')
const {login,streamCredentials,twitchCategories,kickCategories,updateLive,builtIn,chatTarget}=require('./oauth.cjs')
const {createChat}=require('./chat.cjs')
protocol.registerSchemesAsPrivileged([{scheme:'studio',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true}}])
const media=new Map(), overlays=new Map(), starting=new Set()
let window, config={}, accounts={}, encryptedPath, requestsReady=false
const providers=new Set(['YouTube','Twitch','TikTok','Kick'])
const signingIn=new Set()
function save(nextConfig,nextAccounts){
  const bytes=safeStorage.encryptString(JSON.stringify({config:nextConfig,accounts:nextAccounts}))
  writeFileSync(encryptedPath+'.tmp',bytes)
  renameSync(encryptedPath+'.tmp',encryptedPath)
  config=nextConfig
  accounts=nextAccounts
}
function handle(name,fn){
  ipcMain.handle(name,(event,...args)=>{
    if(event.sender!==window?.webContents || event.senderFrame?.url!=='studio://local/index.html') throw Error('Invalid request origin.')
    return fn(...args)
  })
}
function mediaURL(path){
  if(!/^(?:[a-z]:[\\/]|\\\\)/i.test(path) || !existsSync(path)) throw Error('This file is unavailable on this PC.')
  const id=randomUUID()
  media.set(id,path)
  return 'studio://local/media/'+id
}
function send(channel,value){if(window && !window.isDestroyed())window.webContents.send(channel,value)}
const games=createGameWatcher(send)
const windowsVolume=createVolume(send)
// Live chat from the connected accounts (YouTube, Twitch, Kick). Targets are checked every minute:
// a new YouTube live, a renamed channel or a removed account is picked up by itself.
const chat=createChat({send,fetch:(url,options)=>net.fetch(url,options)})
const chatTargets={}
let chatTimer=null, chatRunning=false
async function refreshChat(){
  clearTimeout(chatTimer)
  const targets={}, waiting={}
  for(const [name,key] of [['YouTube','youtube'],['Twitch','twitch'],['Kick','kick'],['TikTok','tiktok']]){
    if(!accounts[name]){delete chatTargets[key];continue}
    // Twitch login and Kick slug rarely change: ask again every 30 minutes; YouTube every minute.
    const cached=chatTargets[key]
    if(cached&&key!=='youtube'&&key!=='tiktok'&&Date.now()-cached.at<30*60000){targets[key]=cached.value;continue}
    // A YouTube live started from Studio: its broadcast is known, no need to wait for YouTube to list it as active.
    if(key==='youtube'&&liveBroadcasts.get('YouTube')){targets[key]=liveBroadcasts.get('YouTube');chatTargets[key]={value:targets[key],at:Date.now()};continue}
    try{
      const value=await chatTarget(name,config[name]||{},accounts[name],next=>save(config,{...accounts,[name]:next}))
      chatTargets[key]={value,at:Date.now()}
      targets[key]=value
    }catch(error){targets[key]=cached?.value||null;if(!targets[key])waiting[key]={state:'error',error:'account_check_failed',detail:String(error.message||'').slice(0,160)}}
    if(!targets[key]&&!waiting[key])waiting[key]={state:'waiting',error:key==='youtube'?'no_live':key==='tiktok'?'no_username':'no_channel'}
  }
  chat.sync(targets,waiting)
  if(chatRunning)chatTimer=setTimeout(()=>void refreshChat(),60000)
}
app.commandLine.appendSwitch('disable-renderer-backgrounding')
// Live audio must not slow down when the studio window is minimised, covered or unfocused.
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,UseEcoQoSForBackgroundProcess')
app.whenReady().then(()=>{
  // Windows must not suspend or power-throttle a live studio.
  powerSaveBlocker.start('prevent-app-suspension')
  encryptedPath=join(app.getPath('userData'),'studio-settings.bin')
  if(existsSync(encryptedPath)){
    try{({config,accounts}=JSON.parse(safeStorage.decryptString(readFileSync(encryptedPath))))}
    catch{dialog.showErrorBox('Pinkie Studio','Settings could not be decrypted for this Windows user.');app.quit();return}
  }
  protocol.handle('studio',request=>{
    const url=new URL(request.url)
    if(url.hostname!=='local')return new Response(null,{status:404})
    const name=url.pathname.slice(1)
    const path=media.get(name.slice(6))
    if(name.startsWith('media/') && path)return serveMedia(path,request)
    if(['dynamics-worklet.js','pcm-worklet.js'].includes(name))return new Response(readFileSync(join(__dirname,name)),{headers:{'Content-Type':'text/javascript'}})
    if(['index.html','studio.css','studio.js','pink-family.png'].includes(name))return net.fetch(pathToFileURL(join(__dirname,name)).href)
    return new Response(null,{status:404})
  })
  session.defaultSession.setPermissionRequestHandler((contents,permission,reply)=>reply(contents===window?.webContents && ['media','speaker-selection','display-capture'].includes(permission)))
  session.defaultSession.setPermissionCheckHandler((contents,permission,origin)=>contents===window?.webContents && origin.startsWith('studio://local') && ['media','speaker-selection','display-capture'].includes(permission))
  session.defaultSession.setDisplayMediaRequestHandler(async (request,callback)=>{
    if(request.frame?.url!=='studio://local/index.html'){callback({});return}
    try{
      const sources=await desktopCapturer.getSources({types:['screen','window'],thumbnailSize:{width:0,height:0}})
      const visible=sources.slice(0,25)
      const {response}=await dialog.showMessageBox(window,{message:'Choose a display or window',buttons:['Cancel',...visible.map(source=>source.name)],cancelId:0})
      callback(response?{video:visible[response-1],...(request.audioRequested?{audio:'loopback'}:{})}:{})
    }catch{callback({})}
  })
  window=new BrowserWindow({width:1460,height:960,minWidth:940,minHeight:680,backgroundColor:'#171319',title:'Pinkie Studio',icon:join(__dirname,existsSync(join(__dirname,'icon.png'))?'icon.png':'pink-family.png'),webPreferences:{preload:join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}})
  window.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  applyCaptureProtection()
  // Hidden player/overlay windows must not keep the app alive after the studio window closes.
  window.on('closed',()=>{games.reset();windowsVolume.stop();chatRunning=false;clearTimeout(chatTimer);chat.stopAll();youtube.closeAll();for(const view of overlays.values())if(!view.isDestroyed())view.destroy()})
  window.webContents.on('will-navigate',event=>event.preventDefault())
  const item=(label,page)=>({label,click:()=>send('menu',page)})
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label:'File',submenu:[{role:'quit',label:'Exit'}]},
    {label:'Broadcast',submenu:['YouTube','Twitch','TikTok','Kick'].map(name=>item(name,'broadcast:'+name))},
    {label:'Player',submenu:[item('Decks & SAM library','player')]},
    {label:'Tools',submenu:[item('Settings','settings:General'),item('Audio devices','settings:Audio'),item('Hotkeys','settings:Hotkeys'),item('SAM Broadcaster','settings:sam'),item('Accounts','settings:Accounts')]},
    {label:'Help',submenu:[{label:'Source code (AGPL-3.0)',click:()=>shell.openExternal('https://github.com/txctesi/Pinkie-Studio')},{label:'pinkie-studio.eu',click:()=>shell.openExternal('https://pinkie-studio.eu/')},{type:'separator'},{label:'About Pinkie Studio',click:()=>dialog.showMessageBox(window,{title:'Pinkie Studio',message:'Pinkie Studio '+app.getVersion(),detail:'© 2026 DJ Pinkie\nFree software under the GNU Affero General Public License v3.0.\nSource code: https://github.com/txctesi/Pinkie-Studio\nThird-party licenses: THIRD-PARTY-NOTICES.md in the program folder.'})}]}
  ]))
  window.webContents.on('did-start-loading',()=>{requestsReady=false;games.reset()})
  window.webContents.on('render-process-gone',()=>{requestsReady=false})
  window.loadURL('studio://local/index.html')
})
handle('chat-start',async()=>{if(!chatRunning){chatRunning=true;await refreshChat()}return chat.snapshot()})
handle('chat-refresh',async()=>{for(const key of Object.keys(chatTargets))delete chatTargets[key];await refreshChat();return chat.snapshot()})
handle('windows-volume-start',()=>{windowsVolume.start();return true})
handle('windows-volume-set',(flow,kind,value)=>windowsVolume.set(flow,kind,value))
handle('game-watch',active=>games.watch(Boolean(active)))
handle('game-list',()=>games.list())
handle('game-source',target=>games.source(target))
handle('file',async type=>{
  const extensions=type==='image'?['png','jpg','jpeg','webp']:['mp3','wav','flac','ogg','m4a','mp4','webm','mkv','mov','m4v']
  const {filePaths}=await dialog.showOpenDialog(window,{properties:['openFile'],filters:[{name:'Media',extensions}]})
  return filePaths[0]?{name:basename(filePaths[0]),path:filePaths[0],url:mediaURL(filePaths[0])}:null
})
handle('release',async url=>{
  const prefix='studio://local/media/'
  if(typeof url!=='string'||!url.startsWith(prefix))return
  media.delete(url.slice(prefix.length))
  const folder=temporaryMedia.get(url)
  if(folder){
    await rm(folder,{recursive:true,force:true,maxRetries:4,retryDelay:150})
    temporaryMedia.delete(url)
  }
})
handle('log-error',async message=>{
  if(typeof message!=='string')return
  let line=message.slice(0,12000)
  const credentials=[...Object.values(config),...Object.values(accounts)]
  for(const entry of credentials){
    if(!entry||typeof entry!=='object')continue
    for(const key of ['clientSecret','password','key','access_token','refresh_token']){
      const secret=entry[key]
      if(typeof secret==='string'&&secret){
        for(const variant of new Set([secret,encodeURIComponent(secret),new URLSearchParams({v:secret}).toString().slice(2)])){
          line=line.split(variant).join('[redacted]')
        }
      }
    }
  }
  line=line.replace(/https?:\/\/[^\s]*[?&](?:code|access_token|client_secret)=[^\s]*/gi,'[redacted URL]')
    .replace(/[\x00-\x1f\x7f]/g,' ').slice(0,4000)
  await appendFile(join(app.getPath('userData'),'error_log.txt'),'['+new Date().toISOString()+'] '+line+'\n','utf8')
})
handle('settings',()=>config)
// Settings → General: keep Pinkie Studio out of display / game (monitor) captures.
function applyCaptureProtection(){try{if(window&&!window.isDestroyed())window.setContentProtection(Boolean(config.General?.hideFromCapture))}catch{}}
handle('save',async next=>{save({...next,encoders:config.encoders||[],relays:config.relays||[]},accounts);applyCaptureProtection();if(chatRunning)void refreshChat();await configureRequests()})
// Radio encoders and statistic relays (stored with the encrypted settings; passwords never leave main).
const radio=createRadio({ffmpeg:()=>join(process.resourcesPath,'encoder','ffmpeg.exe'),send,
  log:line=>void appendFile(join(app.getPath('userData'),'error_log.txt'),'['+new Date().toISOString()+'] Radio: '+line+'\n','utf8').catch(()=>{})})
let radioReady=false
function radioPublic(){return radio.configure(config.encoders||[],config.relays||[])}
handle('radio-config',()=>{if(!radioReady){radioReady=true}return radioPublic()})
handle('radio-save',(nextEncoders,nextRelays)=>{
  const old=new Map((config.encoders||[]).map(item=>[item.id,item]))
  const encoders=(Array.isArray(nextEncoders)?nextEncoders:[]).slice(0,12).map(item=>{
    // An empty password keeps the stored one.
    const previous=old.get(item?.id)
    return cleanEncoder({...item,password:item?.password||previous?.password||''})
  })
  const relays=(Array.isArray(nextRelays)?nextRelays:[]).slice(0,12).map(cleanRelay)
  save({...config,encoders,relays},accounts)
  return radioPublic()
})
handle('radio-codecs',()=>{if(!existsSync(join(process.resourcesPath,'encoder','ffmpeg.exe')))return {available:false,formats:{}};return radio.codecs()})
handle('radio-start',id=>{
  if(!existsSync(join(process.resourcesPath,'encoder','ffmpeg.exe')))throw Error('The bundled encoder is missing. Extract the full Pinkie Studio package again.')
  radio.start(String(id))
})
handle('radio-stop',id=>radio.stop(String(id)))
handle('radio-autostart',()=>{for(const item of radio.encoders)if(item.autoStart){try{radio.start(item.id)}catch(error){send('radio-exit',{id:item.id,name:item.name,message:error.message})}}})
// Direct audio path for the encoders: Studio's audio thread → this process (no window thread).
let radioPort=null
handle('radio-port-open',()=>{
  radioPort?.close()
  const {port1,port2}=new MessageChannelMain()
  radioPort=port1
  port1.on('message',({data})=>{
    if(data&&ArrayBuffer.isView(data))radio.pcm(new Uint8Array(data.buffer,data.byteOffset,data.byteLength))
    else if(data instanceof ArrayBuffer)radio.pcm(new Uint8Array(data))
  })
  port1.start()
  window.webContents.postMessage('radio-port',null,[port2])
})
handle('radio-pcm',data=>{if(data instanceof ArrayBuffer||ArrayBuffer.isView(data))radio.pcm(data.buffer?new Uint8Array(data.buffer,data.byteOffset,data.byteLength):new Uint8Array(data))})
handle('radio-title',song=>radio.nowPlaying(String(song||'')))
handle('radio-stats',()=>radio.stats())
handle('radio-status',()=>radio.status())
handle('radio-refresh',()=>radio.refresh())
// YouTube: search plus one hidden embed player per deck; audio comes back as PCM for the mixer.
const youtube=createYouTube({send,settings:()=>config.YouTube||{},studio:()=>window})
handle('youtube-search',query=>youtube.search(query))
handle('youtube-load',(slot,videoId)=>youtube.load(String(slot),String(videoId)))
handle('youtube-command',(slot,name,value)=>youtube.command(String(slot),String(name),value))
handle('youtube-signin',()=>youtube.signIn(window))
handle('youtube-account',()=>youtube.account())
handle('youtube-signout',()=>youtube.signOut())
handle('youtube-video-embed',on=>youtube.setEmbedded(on===true))
handle('sam-played-external',track=>samCatalog.playedExternal(config.sam,track||{}).catch(samError))
handle('accounts',()=>Object.fromEntries(Object.entries(accounts).map(([name,account])=>[name,account.label])))
handle('login',async name=>{
  if(!providers.has(name)||signingIn.has(name))throw Error('Authorization is unavailable or already in progress.')
  signingIn.add(name)
  try{
    const account=await login(name,config[name]||{},url=>shell.openExternal(url),code=>send('notice','Cod Twitch: '+code))
    save(config,{...accounts,[name]:account})
    if(chatRunning){delete chatTargets[name.toLowerCase()];void refreshChat()}
    return account.label
  }finally{signingIn.delete(name)}
})
const liveBroadcasts=new Map()
handle('oauth-builtin',()=>{const apps=builtIn();return {YouTube:Boolean(apps.YouTube.clientId&&apps.YouTube.clientSecret),Twitch:Boolean(apps.Twitch.clientId),Kick:Boolean(apps.Kick.clientId&&apps.Kick.clientSecret),TikTok:Boolean(apps.TikTok.clientId&&apps.TikTok.clientSecret)}})
handle('kick-categories',query=>{
  if(!accounts.Kick)throw Error('Connect Kick first to search categories.')
  return kickCategories(config.Kick||{},accounts.Kick,String(query||''),next=>save(config,{...accounts,Kick:next}))
})
handle('twitch-categories',query=>{
  if(!accounts.Twitch)throw Error('Authorize Twitch first to search categories.')
  return twitchCategories(config.Twitch||{},accounts.Twitch,String(query||''),next=>save(config,{...accounts,Twitch:next}))
})
handle('live-update',name=>{
  if(!providers.has(name)||!accounts[name])throw Error('Authorize '+name+' first.')
  return updateLive(name,config[name]||{},accounts[name],liveBroadcasts.get(name),next=>save(config,{...accounts,[name]:next}))
})
handle('logout',name=>{
  if(signingIn.has(name))throw Error('Wait for authorization to complete.')
  const next={...accounts}
  delete next[name]
  save(config,next)
  if(chatRunning){delete chatTargets[name.toLowerCase()];void refreshChat()}
})
function samError(error){
  const messages={ER_ACCESS_DENIED_ERROR:'MySQL rejected authentication. Check the credentials and access from this PC.',ER_BAD_DB_ERROR:'The selected server does not have this SAM database.',ECONNREFUSED:'MySQL refused the connection. Check the host and port.',ETIMEDOUT:'The MySQL connection timed out.',ENOTFOUND:'The MySQL hostname could not be resolved.'}
  throw Error(messages[error.code] || (error.code ? 'MySQL error ('+error.code+').' : error.message))
}
handle('loopback-list',loopback.list)
handle('loopback-start',endpoint=>loopback.start(endpoint,send))
handle('loopback-ready',loopback.resume)
handle('loopback-stop',loopback.stop)
handle('sam',()=>samCatalog.catalog(config.sam).catch(samError))
handle('sam-rotation',(exclude,categoryID)=>samCatalog.rotation(config.sam,exclude,categoryID).catch(samError))
handle('sam-categories',()=>samCatalog.categories(config.sam).catch(samError))
handle('sam-types',()=>samCatalog.types(config.sam).catch(samError))
handle('sam-category',categoryID=>{
  if(!Number.isSafeInteger(categoryID)||categoryID<1)throw Error('Invalid category.')
  return samCatalog.categorySongs(config.sam,categoryID).catch(samError)
})
handle('sam-history',limit=>samCatalog.history(config.sam,limit).catch(samError))
// Library editing: categories, removal from the SAM library (the file stays), tags (database + file).
handle('sam-category-add',(songID,categoryID)=>samCatalog.categoryAdd(config.sam,songID,categoryID).catch(samError))
handle('sam-category-remove',(songID,categoryID)=>samCatalog.categoryRemove(config.sam,songID,categoryID).catch(samError))
handle('sam-song-delete',songID=>samCatalog.songDelete(config.sam,songID).catch(samError))
handle('sam-song-info',songID=>samCatalog.songInfo(config.sam,songID).catch(samError))
handle('sam-song-stats',songID=>samCatalog.songStats(config.sam,songID).catch(samError))
handle('sam-song-update',async(songID,tags,writeFile)=>{
  const clean={}
  for(const key of ['artist','title','album','albumyear','genre','composer','label','comments'])if(typeof tags?.[key]==='string')clean[key]=tags[key]
  // Weight goes only to the SAM library (songlist), never into the file's tags.
  const weight=tags?.weight!==undefined&&tags.weight!==''?{weight:Number(tags.weight)}:{}
  await samCatalog.songUpdate(config.sam,songID,{...clean,...weight}).catch(samError)
  if(!writeFile)return {file:false}
  const info=await samCatalog.songInfo(config.sam,songID).catch(samError)
  const path=info.path
  if(!path||!existsSync(path))throw Error('The database was updated, but the file was not found: '+(path||'no path'))
  const ffmpeg=join(process.resourcesPath,'encoder','ffmpeg.exe')
  if(!existsSync(ffmpeg))throw Error('The database was updated; the bundled encoder (needed for the file tags) is missing.')
  const ext=extname(path), temporary=path.slice(0,path.length-ext.length)+'.pinkie-tags'+ext
  const names={artist:'artist',title:'title',album:'album',albumyear:'date',genre:'genre',composer:'composer',label:'publisher',comments:'comment'}
  const metadata=[]
  for(const [key,name] of Object.entries(names))if(key in clean)metadata.push('-metadata',name+'='+clean[key].replace(/[\u0000-\u001f]/g,' ').trim())
  const extra=/\.mp3$/i.test(path)?['-id3v2_version','3']:[]
  try{
    await promisify(execFile)(ffmpeg,['-nostdin','-hide_banner','-y','-i',path,'-map','0','-c','copy','-map_metadata','0',...metadata,...extra,temporary],{windowsHide:true,timeout:60000,maxBuffer:1024*1024})
    renameSync(temporary,path)
  }catch(error){
    try{require('node:fs').rmSync(temporary,{force:true})}catch{}
    throw Error(/EBUSY|EPERM|EACCES/.test(String(error.code||error.message))
      ?'The database was updated, but the file is in use (on a deck?) or read-only: the file tags were not changed.'
      :'The database was updated, but the file tags could not be written: '+String(error.message).split('\n')[0])
  }
  return {file:true}
})
handle('sam-type',type=>samCatalog.byType(config.sam,type).catch(samError))
handle('sam-queue',items=>{
  if(config.sam?.queuePublish===false)return 0
  const text=(value,max)=>String(value??'').replace(/[\u0000-\u001f]/g,' ').trim().slice(0,max)
  const list=(Array.isArray(items)?items:[]).slice(0,100).map(item=>{
    const songID=Number.isSafeInteger(item?.songID)&&item.songID>0?item.songID:0
    const videoId=/^[A-Za-z0-9_-]{11}$/.test(item?.videoId||'')?item.videoId:''
    return {songID,requestID:Number.isSafeInteger(item?.requestID)&&item.requestID>0?item.requestID:0,requested:item?.requested===true,
      source:videoId?'youtube':'sam',artist:text(item?.artist,255),title:text(item?.title,255),
      durationMs:Math.max(0,Math.min(86400000,Math.round(Number(item?.durationMs)||0))),
      picture:videoId?'https://i.ytimg.com/vi/'+videoId+'/mqdefault.jpg':'',requester:text(item?.requester,100)}
  }).filter(item=>item.songID>0||item.source==='youtube')
  return samCatalog.syncQueue(config.sam,list).catch(samError)
})
handle('sam-played',(songID,requestID)=>{
  if(!Number.isSafeInteger(songID)||songID<1)return false
  return samCatalog.played(config.sam,songID,Number.isSafeInteger(requestID)&&requestID>0?requestID:0).catch(samError)
})
handle('sam-request-status',(requestID,status)=>{
  if(!Number.isSafeInteger(requestID)||requestID<1)return
  return samCatalog.requestStatus(config.sam,requestID,status).catch(samError)
})
handle('youtube-requests',startup=>config.sam?.reqEnabled===true&&config.sam?.host?samCatalog.youtubeRequests(config.sam,startup===true).catch(samError):[])
handle('youtube-request-status',(id,status)=>{
  if(!Number.isSafeInteger(id)||id<1)return
  return samCatalog.youtubeRequestStatus(config.sam,id,status).catch(samError)
})
handle('sam-request-name',requestID=>Number.isSafeInteger(requestID)&&requestID>0?samCatalog.requestName(config.sam,requestID).catch(()=>''):'')
handle('requests-ready',async()=>{
  const pending=config.sam?.reqEnabled===true?await samCatalog.pending(config.sam).catch(()=>[]):[]
  requestsReady=true
  await configureRequests()
  return pending
})
const requestServer=createRequestServer({
  log:code=>{if(code!=='request_accepted')void appendFile(join(app.getPath('userData'),'error_log.txt'),'['+new Date().toISOString()+'] Requests: '+code+'\n','utf8').catch(()=>{})},
  accept:async(songID,host)=>{
    if(!requestsReady||!window||window.isDestroyed())return {code:503,message:'Pinkie Studio nu este pregatit pentru cereri.'}
    const result=await samCatalog.request(config.sam,songID,host)
    if(result.code===200)send('request',result.track)
    return result
  }
})
async function configureRequests(){
  try{
    const state=await requestServer.configure(config.sam||{})
    if(state==='listening')send('notice','SAM-compatible requests: listening on port '+config.sam.reqPort+'.')
  }catch(error){
    send('notice','The request port could not open'+(error.code==='EADDRINUSE'?': it is already used (is SAM Broadcaster running?).':'.'))
  }
}
handle('sam-test',settings=>samCatalog.test(settings).catch(samError))
handle('audio-convert',async url=>{
  const prefix='studio://local/media/'
  const path=typeof url==='string'&&url.startsWith(prefix)&&media.get(url.slice(prefix.length))
  if(!path)throw Error('The audio file is no longer available.')
  const folder=await mkdtemp(join(app.getPath('temp'),'pinkie-audio-'))
  try{
    const output=join(folder,'track.wav')
    await promisify(execFile)(join(process.resourcesPath,'encoder','ffmpeg.exe'),
      ['-nostdin','-v','error','-i',path,'-map','0:a:0','-ac','2','-ar','48000','-c:a','pcm_s16le',output],
      {windowsHide:true,timeout:30000})
    const converted=mediaURL(output)
    temporaryMedia.set(converted,folder)
    return converted
  }catch{
    await rm(folder,{recursive:true,force:true})
    throw Error('FFmpeg could not decode the audio file.')
  }
})
// Processing presets: JSON text chosen by the window, saved where the user picks (Save as dialog).
handle('preset-save',async(name,text)=>{
  if(typeof text!=='string'||text.length>262144)throw Error('Invalid preset.')
  JSON.parse(text)
  const base=String(name||'Processing').replace(/[^\p{L}\p{N} _.-]/gu,'').trim().slice(0,80)||'Processing'
  const result=await dialog.showSaveDialog(window,{defaultPath:base+' preset.json',filters:[{name:'Pinkie Studio processing preset',extensions:['json']}]})
  if(result.canceled||!result.filePath)return false
  await appendFile(result.filePath,'',{flag:'w'})
  await appendFile(result.filePath,text)
  return true
})
let recordingFile
handle('record-start',async()=>{
  if(recordingFile)throw Error('A recording is already open.')
  const result=await dialog.showSaveDialog(window,{defaultPath:'Pinkie Studio Recording.webm',filters:[{name:'WebM video',extensions:['webm']}]})
  if(result.canceled||!result.filePath)return false
  recordingFile=await open(result.filePath,'w')
  return true
})
handle('record-write',async data=>{
  if(!recordingFile||!(data instanceof ArrayBuffer)||data.byteLength>16*1024*1024)throw Error('Invalid recording chunk.')
  await recordingFile.writeFile(Buffer.from(data))
})
handle('record-stop',async()=>{
  const file=recordingFile
  recordingFile=null
  await file?.close()
})
handle('track-tail',async(url,duration,threshold)=>{
  const prefix='studio://local/media/'
  const path=typeof url==='string'&&url.startsWith(prefix)&&media.get(url.slice(prefix.length))
  if(!path||!Number.isFinite(duration)||duration<=0||!Number.isFinite(threshold)||threshold < -90||threshold > -20)return null
  const start=Math.max(0,duration-120)
  const {stderr,stdout}=await promisify(execFile)(join(process.resourcesPath,'encoder','ffmpeg.exe'),
    ['-nostdin','-hide_banner','-nostats','-progress','pipe:1','-ss',String(start),'-i',path,
      '-map','0:a:0','-vn','-af','silencedetect=n='+threshold+'dB:d=0.5','-f','null','-'],
    {windowsHide:true,timeout:15000,maxBuffer:1024*1024})
  const times=[...stdout.matchAll(/^out_time_us=(\d+)\s*$/gm)]
  const decodedEnd=Number(times.at(-1)?.[1])/1e6
  const silences=[...stderr.matchAll(/silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/g)]
  const last=silences.at(-1)
  if(!last||!Number.isFinite(decodedEnd)||Math.abs(decodedEnd-Number(last[1]))>.15)return null
  const end=start+Number(last[1])-Number(last[2])
  return end>.1&&end<duration-.35?end:null
})
// Leading silence: where the first sound starts, within the first 30 s (FFmpeg silencedetect).
// Only silence that starts at 0:00 counts; more than 15 s of it is left alone (a deliberate intro).
handle('track-head',async(url,threshold)=>{
  const prefix='studio://local/media/'
  const path=typeof url==='string'&&url.startsWith(prefix)&&media.get(url.slice(prefix.length))
  if(!path||!Number.isFinite(threshold)||threshold < -90||threshold > -20)return null
  const {stderr}=await promisify(execFile)(join(process.resourcesPath,'encoder','ffmpeg.exe'),
    ['-nostdin','-hide_banner','-nostats','-t','30','-i',path,
      '-map','0:a:0','-vn','-af','silencedetect=n='+threshold+'dB:d=0.2','-f','null','-'],
    {windowsHide:true,timeout:15000,maxBuffer:1024*1024})
  const start=stderr.match(/silence_start:\s*(-?[\d.]+)/)
  const end=stderr.match(/silence_end:\s*([\d.]+)/)
  if(!start||!end||Number(start[1])>.05)return null
  const sound=Number(end[1])-.05 // a few milliseconds early: never clip the attack
  return sound>.15&&sound<15?sound:null
})
handle('track',path=>mediaURL(path))
// A video file ready for playback: .mov is checked and, when Chromium can't play it, converted once (cached).
handle('video-prepare',async path=>{
  if(typeof path!=='string'||!/^(?:[a-z]:[\\/]|\\\\)/i.test(path)||!existsSync(path))throw Error('This file is unavailable on this PC.')
  const ready=await prepareVideo({ffmpeg:join(process.resourcesPath,'encoder','ffmpeg.exe'),cacheDir:join(app.getPath('userData'),'video-cache'),path,notify:message=>send('notice',message)})
  return mediaURL(ready)
})
handle('overlay',async(raw,width,height)=>{
  const url=new URL(raw)
  if(!['http:','https:'].includes(url.protocol))throw Error('Overlay URLs must use HTTP or HTTPS.')
  if(overlays.size>=5)throw Error('Maximum cinci overlay-uri web.')
  const id=randomUUID()
  const view=new BrowserWindow({show:false,width:Math.min(1920,Math.max(64,Number(width)||640)),height:Math.min(1920,Math.max(64,Number(height)||360)),transparent:true,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true,nodeIntegration:false,partition:'pinkie-overlays'}})
  view.webContents.session.setPermissionRequestHandler((_contents,_permission,reply)=>reply(false))
  view.webContents.session.setPermissionCheckHandler(()=>false)
  view.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  view.webContents.on('will-navigate',(event,next)=>{if(!/^https?:/i.test(next))event.preventDefault()})
  view.webContents.on('will-redirect',(event,next)=>{if(!/^https?:/i.test(next))event.preventDefault()})
  view.webContents.setFrameRate(15)
  overlays.set(id,view)
  let awaitingFrame=false
  view.webContents.on('paint',(_event,_dirty,image)=>{
    if(awaitingFrame)return
    awaitingFrame=true
    send('overlay-frame',{id,data:image.toPNG()})
  })
  view.on('closed',()=>overlays.delete(id))
  view.loadURL(url.href).catch(()=>{send('notice','The web overlay could not load.');if(!view.isDestroyed())view.destroy()})
  view.ackFrame=()=>{awaitingFrame=false}
  return id
})
handle('overlay-ack',id=>overlays.get(id)?.ackFrame())
handle('overlay-stop',id=>overlays.get(id)?.destroy())
// Live output: the studio window sends one program feed per orientation; every platform encodes it in its own FFmpeg.
const encoderPath=()=>join(process.resourcesPath,'encoder','ffmpeg.exe')
const hub=createStreamHub({encoder:encoderPath(),send})
handle('output-profiles',format=>Object.fromEntries([...providers].map(name=>[name,outputProfile(name,config[name]||{},format)])))
handle('feed-start',id=>hub.feedStart(String(id)))
handle('feed-data',(id,data)=>{
  if(data.byteLength>16*1024*1024)throw Error('Pachet video prea mare.')
  hub.feedData(String(id),data)
})
handle('feed-stop',id=>hub.feedStop(String(id)))
// Kick gives "rtmps://….global-contribute.live-video.net" without the port and application: add ":443/app".
function ingestUrl(name,raw){
  const endpoint=new URL(raw)
  if(name==='Kick'&&endpoint.protocol==='rtmps:'){
    if(!endpoint.port)endpoint.port='443'
    if(!endpoint.pathname||endpoint.pathname==='/')endpoint.pathname='/app'
  }
  return endpoint.toString().replace(/\/$/,'')
}
handle('stream-start',async(name,feed,format)=>{
  if(!providers.has(name)||hub.active(name)||starting.has(name))throw Error('This destination is already active.')
  if(!existsSync(encoderPath()))throw Error('The bundled encoder is missing. Extract the full Pinkie Studio package again.')
  const target=config[name]||{}
  starting.add(name)
  try{
    // Manual URL+key (Advanced) wins; otherwise the authorized account provides them (and the live details).
    const keepAccount=next=>{save(config,{...accounts,[name]:next})}
    const {url,key,broadcastId}=target.url&&target.key?target:await streamCredentials(name,target,accounts[name],keepAccount)
    const endpoint=new URL(url)
    if(!['rtmp:','rtmps:'].includes(endpoint.protocol)||endpoint.username||endpoint.password||!key)throw Error('Enter the RTMP(S) URL and stream key.')
    if(broadcastId)liveBroadcasts.set(name,broadcastId)
    if(name==='YouTube'&&chatRunning)void refreshChat()
    await hub.start(name,String(feed),outputProfile(name,target,format),{url:ingestUrl(name,url),key})
  }finally{starting.delete(name)}
})
handle('stream-stop',name=>{hub.stop(name);liveBroadcasts.delete(name)})
app.on('before-quit',()=>{youtube.closeAll();radio.stopAll();void requestServer.stop();loopback.stopAll();for(const folder of temporaryMedia.values()){try{require('node:fs').rmSync(folder,{recursive:true,force:true})}catch{}}hub.killAll()})
app.on('window-all-closed',()=>app.quit())
