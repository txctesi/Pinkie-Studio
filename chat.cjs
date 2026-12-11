const {randomUUID}=require('node:crypto')
// Live chat: read-only chat from the streamer's own channels (YouTube, Twitch, Kick, TikTok), merged into one flow.
// Adapted from Pink Live Chat (same author). No API quota for YouTube (the page's own live chat feed),
// anonymous IRC for Twitch, Kick's public Pusher socket for Kick, TikTok-Live-Connector (AGPL-3.0) for TikTok.
const {EventEmitter}=require('node:events')

const UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
const YT_HEADERS={'User-Agent':UA,'Accept-Language':'en-US,en;q=0.9',Cookie:'SOCS=CAI; CONSENT=YES+cb'}
const COLOR=/^#[0-9a-fA-F]{6}$/
let sequence=0

function cleanText(value,max=500){
  return String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,'').replace(/\s+/g,' ').trim().slice(0,max)
}
function message(platform,author,text,{color=null,kind='chat',amount=null,id=null}={}){
  const body=cleanText(text), name=cleanText(author,64)
  if(!body||!name)return null
  return {id:id?platform+':'+id:platform+':local:'+Date.now()+':'+(++sequence),platform,author:name,text:body,
    color:color&&COLOR.test(color)?color:null,kind,amount:amount?cleanText(amount,32):null,ts:Date.now()}
}

// ---------------------------------------------------------------- base connector
class Connector extends EventEmitter{
  constructor(platform,target,options={}){
    super()
    Object.assign(this,{platform,target,options,state:'stopped',error:null,stopped:true,failures:0,timer:null})
  }
  setState(state,error=null){this.state=state;this.error=error;this.emit('state',{platform:this.platform,state,error})}
  start(){if(!this.stopped)return;this.stopped=false;this.failures=0;this.run()}
  stop(){this.stopped=true;clearTimeout(this.timer);this.timer=null;try{this.close()}catch{};this.setState('stopped')}
  retry(seconds=null,state='error',error=null){
    if(this.stopped)return
    try{this.close()}catch{}
    const delay=seconds??Math.min(120,3*2**Math.min(this.failures++,5))
    this.setState(state,error)
    clearTimeout(this.timer)
    this.timer=setTimeout(()=>{this.timer=null;if(!this.stopped)this.run()},(delay+Math.random()*2)*1000)
  }
  connected(){this.failures=0;this.setState('connected')}
  push(item){if(item&&!this.stopped)this.emit('message',item)}
  run(){}
  close(){}
}
function socket(url){
  if(typeof WebSocket!=='function')throw Error('websocket_missing')
  return new WebSocket(url)
}

// ---------------------------------------------------------------- Twitch (anonymous IRC)
const TAG_ESCAPES={':':';',s:' ','\\':'\\',r:'\r',n:'\n'}
function parseIrcLine(line){
  let rest=line, tags={}, prefix=null
  if(rest.startsWith('@')){
    const space=rest.indexOf(' ')
    for(const part of rest.slice(1,space).split(';')){
      const index=part.indexOf('=')
      const key=index<0?part:part.slice(0,index)
      if(key)tags[key]=index<0?'':part.slice(index+1).replace(/\\(.)/g,(_,c)=>TAG_ESCAPES[c]??c)
    }
    rest=rest.slice(space+1)
  }
  if(rest.startsWith(':')){const space=rest.indexOf(' ');prefix=rest.slice(1,space);rest=rest.slice(space+1)}
  let trailing=null
  const index=rest.indexOf(' :')
  if(index>=0){trailing=rest.slice(index+2);rest=rest.slice(0,index)}
  const parts=rest.split(' ').filter(Boolean)
  return {tags,prefix,command:(parts.shift()||'').toUpperCase(),params:parts,trailing}
}
function twitchMessage(parsed){
  if(parsed.command!=='PRIVMSG'||parsed.trailing==null)return null
  let text=parsed.trailing
  const action=/^\u0001ACTION (.*)\u0001$/.exec(text)
  if(action)text=action[1]
  const bits=Number(parsed.tags.bits||0)
  return message('twitch',parsed.tags['display-name']||(parsed.prefix||'').split('!')[0],text,{
    color:parsed.tags.color||null,id:parsed.tags.id||null,kind:bits>0?'super':'chat',amount:bits>0?bits+' bits':null})
}
function twitchNotice(parsed){
  if(parsed.command!=='USERNOTICE')return null
  const system=parsed.tags['system-msg']
  if(!system)return null
  return message('twitch',parsed.tags['display-name']||parsed.tags.login||'Twitch',system+(parsed.trailing?' · '+parsed.trailing:''),{id:parsed.tags.id||null,kind:'event'})
}
class TwitchChat extends Connector{
  constructor(target,options){super('twitch',target,options);this.ws=null;this.ping=null}
  run(){
    this.setState('connecting')
    let ws
    try{ws=this.ws=socket('wss://irc-ws.chat.twitch.tv:443')}catch(error){this.retry(600,'error',error.message);return}
    const send=line=>{if(ws.readyState===1)ws.send(line)}
    ws.addEventListener('open',()=>{
      send('CAP REQ :twitch.tv/tags twitch.tv/commands')
      send('PASS SCHMOOPIIE')
      send('NICK justinfan'+(10000+Math.floor(Math.random()*80000)))
      send('JOIN #'+this.target)
      clearInterval(this.ping)
      this.ping=setInterval(()=>send('PING :pinkie'),240000)
    })
    ws.addEventListener('message',event=>{
      if(ws!==this.ws)return
      for(const line of String(event.data).split('\r\n')){
        if(!line)continue
        if(line.startsWith('PING')){send(line.replace('PING','PONG'));continue}
        const parsed=parseIrcLine(line)
        if(parsed.command==='JOIN'||parsed.command==='ROOMSTATE'){if(this.state!=='connected')this.connected();continue}
        if(parsed.command==='RECONNECT'){this.retry(1,'connecting');return}
        if(parsed.command==='NOTICE'&&/suspended|banned|does not exist/i.test(parsed.trailing||'')){this.retry(300,'error','channel_unavailable');return}
        this.push(twitchMessage(parsed)||twitchNotice(parsed))
      }
    })
    ws.addEventListener('close',()=>{if(ws===this.ws)this.retry(null,'error','disconnected')})
  }
  close(){
    clearInterval(this.ping);this.ping=null
    const ws=this.ws;this.ws=null
    if(ws)try{ws.close()}catch{}
  }
}

// ---------------------------------------------------------------- Kick (Pusher)
function kickMessage(frame){
  if(!frame||frame.event!=='App\\Events\\ChatMessageEvent')return null
  let data=frame.data
  if(typeof data==='string')try{data=JSON.parse(data)}catch{return null}
  if(!data||typeof data!=='object')return null
  const sender=data.sender||{}
  return message('kick',sender.username||sender.slug,String(data.content??'').replace(/\[emote:\d+:([^\]]+)\]/g,'$1'),{
    color:sender.identity?.color||null,id:data.id||null})
}
function kickEvent(frame){
  let data=frame?.data
  if(typeof data==='string')try{data=JSON.parse(data)}catch{return null}
  if(!data||typeof data!=='object')return null
  if(frame.event==='App\\Events\\SubscriptionEvent')return message('kick',data.username||'Kick','subscribed'+(data.months>1?' · '+data.months+' months':''),{kind:'event'})
  if(frame.event==='App\\Events\\GiftedSubscriptionsEvent')return message('kick',data.gifter_username||'Kick','gifted '+((data.gifted_usernames||[]).length||1)+' subs',{kind:'super'})
  if(frame.event==='KicksGifted'||frame.event==='App\\Events\\KicksGifted'){
    const amount=data.gift?.amount||data.amount
    return message('kick',data.sender?.username||data.username||'Kick',data.message||data.gift?.name||'sent Kicks',{kind:'super',amount:amount?amount+' Kicks':null})
  }
  return null
}
// Kick retired its Pusher key 32cbd69e4b950bf97679 in October 2026 (Pusher answers 4001). kick.com's web client
// now asks web.kick.com which realtime provider and key to use; we accept only Pusher. If the question fails,
// the key Kick gave in October 2026 is used, and Kick is asked again on the next reconnect.
const KICK_FALLBACK={appKey:'34bf7a0ff419a2a775b9',cluster:'us2'}
async function kickRealtime(fetch){
  const response=await fetch('https://web.kick.com/api/v1/realtime/connection',{method:'POST',
    headers:{'Content-Type':'application/json',Accept:'application/json'},
    body:JSON.stringify({client:{id:randomUUID(),type:'web'},capabilities:{accepted_providers:['pusher']}})})
  if(!response.ok)throw Error('HTTP '+response.status)
  const body=await response.json()
  const pusher=(body?.data?.connections||[]).find(item=>item?.provider==='pusher')
  const appKey=String(pusher?.app_key||''), cluster=String(pusher?.cluster||'')
  // Both end up in the WebSocket address: accept only the plain shapes Pusher uses.
  if(!/^[a-f0-9]{16,40}$/i.test(appKey)||!/^[a-z0-9-]{2,20}$/.test(cluster))throw Error('no pusher connection')
  return {appKey,cluster}
}
class KickChat extends Connector{
  constructor(target,options){super('kick',target,options);this.ws=null;this.chatroom=null;this.channelId=null;this.realtime=null}
  async run(){
    this.setState('connecting')
    if(!this.chatroom){
      try{
        const response=await this.options.fetch('https://kick.com/api/v2/channels/'+encodeURIComponent(this.target),{headers:{Accept:'application/json'}})
        if(response.status===404){this.retry(600,'error','channel_not_found');return}
        if(!response.ok)throw Error('HTTP '+response.status)
        const info=await response.json()
        const id=Number(info?.chatroom?.id??info?.chatroom_id)
        this.chatroom=Number.isSafeInteger(id)&&id>0?id:null
        this.channelId=Number.isSafeInteger(Number(info?.id))?Number(info.id):null
        if(!this.chatroom)throw Error('no chatroom')
      }catch{if(!this.stopped)this.retry(null,'error','chatroom_lookup_failed');return}
    }
    if(!this.realtime){try{this.realtime=await kickRealtime(this.options.fetch)}catch{this.realtime=KICK_FALLBACK}}
    if(this.stopped)return
    const {appKey,cluster}=this.realtime
    let ws
    try{ws=this.ws=socket('wss://ws-'+cluster+'.pusher.com/app/'+appKey+'?protocol=7&client=js&version=8.4.0&flash=false')}
    catch(error){this.retry(600,'error',error.message);return}
    const send=object=>{if(ws.readyState===1)ws.send(JSON.stringify(object))}
    ws.addEventListener('message',event=>{
      if(ws!==this.ws)return
      let frame
      try{frame=JSON.parse(String(event.data))}catch{return}
      if(frame.event==='pusher:connection_established'){
        for(const channel of ['chatrooms.'+this.chatroom+'.v2','chatroom_'+this.chatroom,...(this.channelId?['channel.'+this.channelId]:[])])
          send({event:'pusher:subscribe',data:{auth:'',channel}})
      }else if(frame.event==='pusher_internal:subscription_succeeded'){if(this.state!=='connected')this.connected()}
      else if(frame.event==='pusher:ping')send({event:'pusher:pong',data:{}})
      else if(frame.event==='pusher:error'){
        // 4001/4003: this key is no longer Kick's; ask Kick for the current one on the next try.
        let code=null
        try{code=Number((typeof frame.data==='string'?JSON.parse(frame.data):frame.data)?.code)}catch{}
        if(code===4001||code===4003){this.realtime=null;this.retry(5,'error','key_rotated')}
        else if(code>=4000&&code<4100)this.retry(null,'error','pusher_error')
      }
      else this.push(kickMessage(frame)||kickEvent(frame))
    })
    ws.addEventListener('close',()=>{if(ws===this.ws){if(this.state!=='connected')this.realtime=null;this.retry(null,'error','disconnected')}})
  }
  close(){const ws=this.ws;this.ws=null;if(ws)try{ws.close()}catch{}}
}

// ---------------------------------------------------------------- YouTube (live_chat page + youtubei)
function firstMatch(pattern,text){const match=pattern.exec(text);return match?match[1]:null}
function youtubeConfig(page){
  const apiKey=firstMatch(/"INNERTUBE_API_KEY":"([^"]+)"/,page)
  const clientVersion=firstMatch(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/,page)||firstMatch(/"clientVersion":"([^"]+)"/,page)
  let continuation=null
  const menu=page.indexOf('"sortFilterSubMenuRenderer"')
  if(menu>=0){
    const reloads=[...page.slice(menu,menu+20000).matchAll(/"reloadContinuationData":\{"continuation":"([^"]+)"/g)]
    if(reloads.length>=2)continuation=reloads[1][1]
  }
  if(!continuation){const index=page.indexOf('"liveChatRenderer"');if(index>=0)continuation=firstMatch(/"continuation":"([^"]+)"/,page.slice(index))}
  if(!apiKey||!clientVersion||!continuation){
    const error=Error(/"conversationBar":\{"conversationBarRenderer"/.test(page)||/chat is disabled/i.test(page)?'chat_disabled':'chat_unavailable')
    error.code=error.message
    throw error
  }
  return {apiKey,clientVersion,continuation}
}
function ytRuns(runs){
  if(!Array.isArray(runs))return ''
  return runs.map(run=>{
    if(typeof run.text==='string')return run.text
    const emoji=run.emoji
    if(!emoji)return ''
    if(!emoji.isCustomEmoji&&emoji.emojiId)return emoji.emojiId
    return emoji.shortcuts?.[0]||emoji.searchTerms?.[0]||''
  }).join('')
}
function ytItem(item){
  const text=item.liveChatTextMessageRenderer
  if(text)return message('youtube',text.authorName?.simpleText,ytRuns(text.message?.runs),{id:text.id})
  const paid=item.liveChatPaidMessageRenderer
  if(paid)return message('youtube',paid.authorName?.simpleText,ytRuns(paid.message?.runs)||'💸',{id:paid.id,kind:'super',amount:paid.purchaseAmountText?.simpleText||null})
  const sticker=item.liveChatPaidStickerRenderer
  if(sticker)return message('youtube',sticker.authorName?.simpleText,'Super Sticker',{id:sticker.id,kind:'super',amount:sticker.purchaseAmountText?.simpleText||null})
  const member=item.liveChatMembershipItemRenderer
  if(member)return message('youtube',member.authorName?.simpleText,ytRuns(member.message?.runs)||ytRuns(member.headerSubtext?.runs)||'new member',{id:member.id,kind:'super'})
  return null
}
function youtubeChat(json){
  const chat=json?.continuationContents?.liveChatContinuation
  if(!chat)return {ended:true,messages:[],continuation:null,timeoutMs:0}
  const next=(chat.continuations||[])[0]||{}
  const data=next.invalidationContinuationData||next.timedContinuationData||next.reloadContinuationData||null
  const messages=[]
  for(const action of chat.actions||[]){
    const item=action.addChatItemAction?.item
    const parsed=item&&ytItem(item)
    if(parsed)messages.push(parsed)
  }
  return {ended:!data?.continuation,messages,continuation:data?.continuation||null,timeoutMs:data?.timeoutMs||0}
}
class YouTubeChat extends Connector{
  constructor(target,options){super('youtube',target,options);this.generation=0}
  async run(){
    const generation=++this.generation
    const alive=()=>!this.stopped&&generation===this.generation
    this.setState('connecting')
    if(!/^[A-Za-z0-9_-]{11}$/.test(this.target||'')){this.retry(60,'waiting','no_video');return}
    let config
    try{
      const response=await fetch('https://www.youtube.com/live_chat?is_popout=1&v='+this.target,{headers:YT_HEADERS})
      if(!response.ok)throw Error('HTTP '+response.status)
      config=youtubeConfig(await response.text())
    }catch(error){if(alive())this.retry(error.code==='chat_disabled'?300:null,'error',error.code||'chat_unavailable');return}
    let continuation=config.continuation, first=true
    const context={client:{clientName:'WEB',clientVersion:config.clientVersion,hl:'en',gl:'US'}}
    while(alive()){
      let result
      try{
        const response=await fetch('https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key='+config.apiKey+'&prettyPrint=false',{
          method:'POST',headers:{...YT_HEADERS,'Content-Type':'application/json',Origin:'https://www.youtube.com'},body:JSON.stringify({context,continuation})})
        if(!response.ok)throw Error('HTTP '+response.status)
        result=youtubeChat(await response.json())
      }catch{if(alive())this.retry(null,'error','poll_failed');return}
      if(!alive())return
      if(result.ended){this.retry(60,'waiting','stream_ended');return}
      if(this.state!=='connected')this.connected()
      // The first answer repeats recent history: shown too, so the window is not empty after a restart.
      for(const item of result.messages)this.push(first?{...item,history:true}:item)
      first=false
      continuation=result.continuation
      await new Promise(done=>{this.timer=setTimeout(done,Math.max(1000,Math.min(result.timeoutMs||2000,3000)))})
    }
  }
  close(){this.generation++}
}

// ---------------------------------------------------------------- TikTok (TikTok-Live-Connector, AGPL-3.0)
let tiktokLibrary=null
async function loadTikTok(){tiktokLibrary??=await import('tiktok-live-connector');return tiktokLibrary}
function tiktokUser(user){return user?.nickname||user?.uniqueId||user?.displayId||''}
class TikTokChat extends Connector{
  constructor(target,options){super('tiktok',target,options);this.connection=null;this.generation=0;this.gifts=new Map()}
  async run(){
    const generation=++this.generation
    const alive=()=>!this.stopped&&generation===this.generation
    this.setState('connecting')
    let library
    try{library=await loadTikTok()}catch{this.retry(600,'error','connector_missing');return}
    if(!alive())return
    const connection=this.connection=new library.TikTokLiveConnection(this.target,{processInitialData:false,enableExtendedGiftInfo:false,fetchRoomInfoOnConnect:true})
    const mine=()=>connection===this.connection
    connection.on(library.WebcastEvent.CHAT,event=>{
      if(!mine())return
      const id=event?.common?.msgId?String(event.common.msgId):event?.msgId?String(event.msgId):null
      this.push(message('tiktok',tiktokUser(event?.user),event?.content??event?.comment,{id}))
    })
    connection.on(library.WebcastEvent.GIFT,event=>{
      if(!mine())return
      const giftId=String(event?.giftId??event?.gift?.id??'')
      const meta=this.gifts.get(giftId)||{}
      const type=Number(event?.giftType??event?.gift?.type??meta.type)
      // Streak gifts repeat while the viewer taps: show only the end of the streak.
      if(type===1&&!event?.repeatEnd)return
      const count=Math.max(1,Math.floor(Number(event?.repeatCount)||1))
      const name=event?.gift?.name||event?.giftDetails?.giftName||meta.name||'Gift'
      const coins=Number(event?.gift?.diamondCount??event?.giftDetails?.diamondCount??meta.coins)||0
      const id=event?.common?.msgId?String(event.common.msgId):null
      this.push(message('tiktok',tiktokUser(event?.user),'sent '+name+(count>1?' ×'+count:''),{id,kind:'super',amount:coins?coins*count+' coins':null}))
    })
    connection.on(library.WebcastEvent.FOLLOW,event=>{if(mine())this.push(message('tiktok',tiktokUser(event?.user),'followed',{kind:'event'}))})
    connection.on(library.WebcastEvent.STREAM_END,()=>{if(mine())this.retry(120,'waiting','stream_ended')})
    connection.on(library.ControlEvent.DISCONNECTED,()=>{if(mine()&&this.state==='connected')this.retry(15,'connecting')})
    connection.on(library.ControlEvent.ERROR,()=>{})
    try{
      await connection.connect()
      if(alive()&&mine()){
        this.connected()
        connection.fetchAvailableGifts?.().then(raw=>{
          const list=Array.isArray(raw)?raw:raw?.gifts||raw?.data?.gifts||[]
          for(const gift of list)if(gift?.id!=null)this.gifts.set(String(gift.id),{name:gift.name,type:Number(gift.type),coins:Number(gift.diamondCount??gift.diamond_count)||0})
        }).catch(()=>{})
      }
    }catch(error){
      if(!alive()||!mine())return
      // Slow retries (like the Pinkie TikTok agent): they protect the free signing service.
      const name=error?.name||''
      if(name==='UserOfflineError')this.retry(120,'waiting','offline')
      else if(name==='SignatureRateLimitError')this.retry(300,'error','signing_limit')
      else this.retry(Math.min(300,30*2**Math.min(this.failures++,3)),'error','connection_error')
    }
  }
  close(){
    this.generation++
    const connection=this.connection
    this.connection=null
    if(connection)connection.disconnect().catch(()=>{})
  }
}

// ---------------------------------------------------------------- manager
const CLASSES={youtube:YouTubeChat,twitch:TwitchChat,kick:KickChat,tiktok:TikTokChat}
function createChat({send,fetch:kickFetch}){
  const active=new Map() // platform -> connector
  const seen=new Set(), recent=[]
  let idle={} // connected accounts with nothing to listen to yet (e.g. YouTube before the live starts)
  function emitMessage(item){
    if(seen.has(item.id))return
    seen.add(item.id)
    if(seen.size>4000){const keep=[...seen].slice(-2000);seen.clear();for(const id of keep)seen.add(id)}
    recent.push(item)
    if(recent.length>300)recent.splice(0,recent.length-300)
    send('chat-message',item)
  }
  function states(){
    const out={...idle}
    for(const [platform,connector] of active)out[platform]={state:connector.state,error:connector.error,target:connector.target}
    return out
  }
  return {
    // targets: {youtube: videoId|null, twitch: login|null, kick: slug|null}; null stops that platform.
    sync(targets,waiting={}){
      idle=waiting
      for(const platform of Object.keys(CLASSES)){
        const target=targets[platform]||null, current=active.get(platform)
        if(current&&current.target===target)continue
        if(current){current.stop();current.removeAllListeners();active.delete(platform)}
        if(!target)continue
        const connector=new CLASSES[platform](target,{fetch:kickFetch})
        connector.on('message',emitMessage)
        connector.on('state',()=>send('chat-state',states()))
        active.set(platform,connector)
        connector.start()
      }
      send('chat-state',states())
    },
    stopAll(){for(const connector of active.values()){connector.stop();connector.removeAllListeners()}active.clear()},
    snapshot(){return {messages:recent.slice(-200),states:states()}}
  }
}
module.exports={createChat,parseIrcLine,twitchMessage,kickMessage,youtubeChat,youtubeConfig}
