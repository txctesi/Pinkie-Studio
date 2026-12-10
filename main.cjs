const {app,BrowserWindow,Menu,ipcMain,protocol,net,dialog,safeStorage,desktopCapturer,shell,session,MessageChannelMain,powerSaveBlocker}=require('electron')
const {readFileSync,writeFileSync,renameSync,existsSync}=require('node:fs')
const {join,basename,extname}=require('node:path')
const {pathToFileURL}=require('node:url')
const {randomUUID}=require('node:crypto')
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
const {youtubeSubscribers,login,streamCredentials,twitchCategories,kickCategories,updateLive,builtIn,chatTarget}=require('./oauth.cjs')
const {createChat}=require('./chat.cjs')
const {createLiveEvents}=require('./live-events.cjs')
const {createOverlayServer}=require('./overlay-server.cjs')
const {createTTS}=require('./tts.cjs')
protocol.registerSchemesAsPrivileged([{scheme:'studio',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true}}])
const media=new Map(), overlays=new Map(), encoders=new Map()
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
// Viewer overlays (Gift Jar, Top 5 likes, alerts) from the TikTok LIVE events, as in Pinkie LIVE.
// Stream Alerts, as on pinkie.ro/overlay/youtube: TikTok follow / Heart Me / gift and the YouTube subscriber counter (+/−).
// The alerts page keeps its own look and queue; here are only the two event feeds it reads and the sounds for Special FX.
const ALERT_DEFAULTS={enabled:false,tiktok:true,youtube:true,counter:false,sounds:true,volume:35,duration:6}
const alertSettings=()=>({...ALERT_DEFAULTS,...(config.Alerts||{})})
const alertEpoch=randomUUID()
const feeds={tiktok:{seq:0,events:[]},youtube:{seq:0,events:[]}}
const now=()=>Math.floor(Date.now()/1000)
function feedPush(name,event){
  const feed=feeds[name]
  feed.events=[...feed.events.filter(item=>now()-item.at<90),{...event,seq:++feed.seq,at:now()}].slice(-30)
  const down=event.delta<0
  const options=alertSettings()
  send('live-alert',{platform:event.platform,type:event.type||(down?'decrease':'increase'),text:alertText(event),test:event.test===true,
    sound:options.sounds===false?null:join(__dirname,'overlays','assets',down?'unsubscribe.wav':'subscribe.wav'),volume:Number(options.volume)})
}
// One line for the Stream Alerts window, with the same wording as the alert itself.
function alertText(event){
  const who=event.actor?.displayName||(event.actor?.username?'@'+event.actor.username:'Someone')
  if(event.platform==='youtube'){const n=Math.abs(event.delta);return (event.delta<0?'−':'+')+n+' '+(n===1?'subscriber':'subscribers')}
  if(event.type==='gift')return (event.gift?.count||1)+' × '+(event.gift?.name||'Gift')+' · '+who+(Number.isSafeInteger(event.gift?.unitCoins)?' · '+(event.gift.count||1)*event.gift.unitCoins+' coins':'')
  return (event.type==='heartme'?'Heart Me!':'New follower')+' · '+who
}
const feedSnapshot=name=>({epoch:alertEpoch+'-'+name,seq:feeds[name].seq,server_time:now(),events:feeds[name].events})
function liveAlert(event){
  const options=alertSettings()
  if(!['follow','heartme','gift'].includes(event.type))return
  if(!event.test&&(options.enabled!==true||options.tiktok===false))return
  feedPush('tiktok',{platform:'tiktok',type:event.type,delta:1,actor:event.actor||{},gift:event.gift,test:event.test===true})
}
// YouTube subscribers: read every 30 s while YouTube is connected. The first reading is the reference: no alert at start.
const ytState={counter:null,status:'waiting',checked:0,error:null,channel:null,timer:null}
const YT_INTERVAL=30
let ytBusy=null
// One reading at a time: two at once would compare against the same old number and alert twice.
function youtubeCheck(){return ytBusy??=youtubeRead().finally(()=>{ytBusy=null})}
async function youtubeRead(){
  clearTimeout(ytState.timer)
  try{
    const options=alertSettings()
    if(!accounts.YouTube){Object.assign(ytState,{counter:null,status:'waiting',error:{message:'Connect YouTube in Settings → Accounts.'}});return}
    if(options.youtube===false){ytState.status='waiting';ytState.error={message:'YouTube alerts are off in Settings → Alerts.'};return}
    const result=await youtubeSubscribers(config.YouTube||{},accounts.YouTube,next=>save(config,{...accounts,YouTube:next}))
    ytState.channel={title:result.title,handle:result.handle||'YouTube'}
    if(result.counter!==null&&ytState.counter!==null&&result.counter!==ytState.counter&&options.enabled===true)
      feedPush('youtube',{platform:'youtube',delta:result.counter-ytState.counter})
    Object.assign(ytState,{counter:result.counter,status:'ready',checked:now(),
      error:result.hidden?{message:'The subscriber count is hidden on this YouTube channel.'}:null})
  }catch(error){ytState.status='error';ytState.error={message:'YouTube: '+error.message}}
  finally{ytState.timer=setTimeout(()=>void youtubeCheck(),YT_INTERVAL*1000)}
}
function youtubeSnapshot(){
  return {ok:true,...feedSnapshot('youtube'),counter:ytState.counter,status:ytState.status,interval:YT_INTERVAL,
    checked_at:ytState.checked||null,next_check_in:ytState.checked?Math.max(0,YT_INTERVAL-(now()-ytState.checked)):YT_INTERVAL,
    channel:ytState.channel,error:ytState.error}
}
const live=createLiveEvents({onEvent:liveAlert})
const overlayServer=createOverlayServer({root:join(__dirname,'overlays'),live,
  feeds:{tiktok:()=>feedSnapshot('tiktok'),youtube:youtubeSnapshot},
  alertParams:()=>{const o=alertSettings();return {volume:String(Math.max(0,Math.min(100,Number(o.volume)||0))),
    duration:String([4,6,8,10].includes(Number(o.duration))?Number(o.duration):6),...(o.counter===true?{counter:'1'}:{}),...(o.tiktok===false?{tiktok:'0'}:{})}}})
let ttsEngine=null
const tts=()=>ttsEngine??=createTTS({userData:app.getPath('userData'),send,fetch:url=>net.fetch(url)})
const chat=createChat({send,fetch:(url,options)=>net.fetch(url,options),live})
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
  live.configure(config.Boards||{})
  void youtubeCheck()
  overlayServer.start().catch(error=>void appendFile(join(app.getPath('userData'),'error_log.txt'),'['+new Date().toISOString()+'] Overlays: port '+overlayServer.port+' unavailable ('+error.code+')\n','utf8').catch(()=>{}))
  // Hidden player/overlay windows must not keep the app alive after the studio window closes.
  window.on('closed',()=>{games.reset();windowsVolume.stop();chatRunning=false;clearTimeout(chatTimer);chat.stopAll();clearTimeout(ytState.timer);ttsEngine?.stop();overlayServer.stop();youtube.closeAll();for(const view of overlays.values())if(!view.isDestroyed())view.destroy()})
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
  const extensions=type==='image'?['png','jpg','jpeg','webp']:['mp3','wav','flac','ogg','m4a','mp4','webm','mkv']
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
handle('save',async next=>{save({...next,encoders:config.encoders||[],relays:config.relays||[]},accounts);applyCaptureProtection();live.configure(config.Boards||{});reloadAlertOverlays();void youtubeCheck();if(chatRunning)void refreshChat();await configureRequests()})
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
    if(name==='YouTube')void youtubeCheck()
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
  if(name==='YouTube')void youtubeCheck()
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
handle('sam-song-update',async(songID,tags,writeFile)=>{
  const clean={}
  for(const key of ['artist','title','album','albumyear','genre','composer','label','comments'])if(typeof tags?.[key]==='string')clean[key]=tags[key]
  await samCatalog.songUpdate(config.sam,songID,clean).catch(samError)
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
// New Settings → Alerts values reach the alert sources on reload (the page reads them from its address).
function reloadAlertOverlays(){for(const view of overlays.values())if(!view.isDestroyed()&&view.webContents.getURL().includes('/alerts.html'))view.webContents.reload()}
handle('overlay-url',page=>{
  if(!['alerts.html','jar.html','likes.html'].includes(page))throw Error('Unknown overlay.')
  return overlayServer.url(page)
})
handle('live-test',type=>{
  if(['follow','heartme','gift'].includes(type))live.test(type)
  else if(type==='increase'||type==='decrease')feedPush('youtube',{platform:'youtube',delta:type==='increase'?1:-1,test:true})
})
// For the Stream Alerts window: the same numbers as the control panel on pinkie.ro.
handle('alerts-status',()=>{
  const likes=live.likesSnapshot()
  return {youtube:youtubeSnapshot(),tiktok:{status:likes.status,likes:likes.likes,ranked_users:likes.ranked_users,
    handle:'@'+String(config.TikTok?.chatUser||accounts.TikTok?.username||'').replace(/^.*tiktok\.com\/@?|^@/i,'').split(/[/?#]/)[0]},
    url:overlayServer.url('alerts.html')}
})
handle('live-reset',()=>live.reset())
// Text to speech: Supertonic 3 in a worker thread; the WAV comes back to be played on the Special FX channel.
handle('tts-status',()=>tts().status())
handle('tts-download',async()=>{await tts().download();return tts().status()})
handle('tts-speak',async options=>new Uint8Array(await tts().speak(options||{})))
handle('tts-cancel',()=>tts().cancelAll())
handle('overlay-ack',id=>overlays.get(id)?.ackFrame())
handle('overlay-stop',id=>overlays.get(id)?.destroy())
handle('stream-start',async(name,profile)=>{
  if(!providers.has(name)||encoders.has(name))throw Error('This destination is already active.')
  const target=config[name]||{}
  const encoder=join(process.resourcesPath,'encoder','ffmpeg.exe')
  if(!existsSync(encoder))throw Error('The bundled encoder is missing. Extract the full Pinkie Studio package again.')
  encoders.set(name,null)
  try{
    // Manual URL+key (Advanced) wins; otherwise the authorized account provides them (and the live details).
    const keepAccount=next=>{save(config,{...accounts,[name]:next})}
    const {url,key,broadcastId}=target.url&&target.key?target:await streamCredentials(name,target,accounts[name],keepAccount)
    if(broadcastId)liveBroadcasts.set(name,broadcastId)
    const endpoint=new URL(url)
    if(!['rtmp:','rtmps:'].includes(endpoint.protocol)||endpoint.username||endpoint.password||!key)throw Error('Enter the RTMP(S) URL and stream key.')
    const destination=url.replace(/\/$/,'')+'/'+key
    const hevc=Boolean(target.hevc??(name==='TikTok'))
    const bitrate=Math.min(50000,Math.max(1000,Number(target.videoKbps)||(name==='TikTok'?12000:6000)))
    const audio=Math.min(320,Math.max(96,Number(target.audioKbps)||(name==='TikTok'?256:192)))
    const child=spawn(encoder,['-hide_banner','-loglevel','error','-f','webm','-i','pipe:0','-c:v',hevc?'hevc_nvenc':'h264_nvenc','-pix_fmt','yuv420p','-rc','cbr','-b:v',bitrate+'k','-maxrate',bitrate+'k','-bufsize',bitrate*2+'k','-g',String(profile.fps*2),'-c:a','aac','-b:a',audio+'k','-f','flv',destination],{windowsHide:true,stdio:['pipe','ignore','pipe']})
    encoders.set(name,child)
    let diagnostic=''
    const redact=value=>value.split(destination).join('[destination]').split(url).join('[server]').split(key).join('[key]')
    child.stderr.on('data',data=>{diagnostic=(diagnostic+data.toString()).slice(-4000)})
    child.stdin.on('error',()=>{})
    child.on('close',code=>{
      if(encoders.get(name)!==child)return
      encoders.delete(name)
      liveBroadcasts.delete(name)
      send('stream-exit',{name,message:code===0?'Encoder oprit.':redact(diagnostic)||'FFmpeg s-a oprit.'})
    })
    await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject)})
  }catch(error){encoders.delete(name);throw error}
})
handle('stream-data',async(name,data)=>{
  const child=encoders.get(name)
  if(!child)throw Error('Encoderul nu este activ.')
  if(data.byteLength>12*1024*1024)throw Error('Pachet video prea mare.')
  await new Promise((resolve,reject)=>child.stdin.write(Buffer.from(data),error=>error?reject(Error('The encoder closed its input.')):resolve()))
})
handle('stream-stop',name=>{const child=encoders.get(name);if(child){child.stdin.end();const timer=setTimeout(()=>child.kill(),3000);child.once('close',()=>clearTimeout(timer))}})
app.on('before-quit',()=>{youtube.closeAll();radio.stopAll();void requestServer.stop();loopback.stopAll();for(const folder of temporaryMedia.values()){try{require('node:fs').rmSync(folder,{recursive:true,force:true})}catch{}}for(const child of encoders.values())child?.kill()})
app.on('window-all-closed',()=>app.quit())
