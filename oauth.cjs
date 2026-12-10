const {createServer}=require('node:http')
const {createHash,randomBytes}=require('node:crypto')
const {setTimeout:wait}=require('node:timers/promises')
const googleToken='https://oauth2.googleapis.com/token'
const twitchToken='https://id.twitch.tv/oauth2/token'
const tiktokToken='https://open.tiktokapis.com/v2/oauth/token/'
const kickToken='https://id.kick.com/oauth/token'
const kick='https://api.kick.com/public/v1/'
const yt='https://www.googleapis.com/youtube/v3/'
const {readFileSync}=require('node:fs')
const {join}=require('node:path')
// Pinkie Studio's own OAuth apps (oauth-apps.json), shipped with the installer: users only press
// Connect. Settings → Advanced can still use their own client IDs.
function builtIn(){
  try{
    const apps=JSON.parse(readFileSync(join(__dirname,'oauth-apps.json'),'utf8'))
    return {Twitch:{clientId:String(apps.twitch?.clientId||'').trim()},
      YouTube:{clientId:String(apps.youtube?.clientId||'').trim(),clientSecret:String(apps.youtube?.clientSecret||'').trim()},
      Kick:{clientId:String(apps.kick?.clientId||'').trim(),clientSecret:String(apps.kick?.clientSecret||'').trim()},
      TikTok:{clientId:String(apps.tiktok?.clientKey||apps.tiktok?.clientId||'').trim(),clientSecret:String(apps.tiktok?.clientSecret||'').trim()}}
  }catch{return {Twitch:{clientId:''},YouTube:{clientId:'',clientSecret:''},Kick:{clientId:'',clientSecret:''},TikTok:{clientId:'',clientSecret:''}}}
}
function client(name,config){
  const own=String(config.clientId||'').trim()
  if(own)return {clientId:own,clientSecret:String(config.clientSecret||'').trim(),own:true}
  return builtIn()[name]||{}
}
function clientFor(name,config,account){
  const own=String(config.clientId||'').trim()
  if(own&&account?.client===own)return {clientId:own,clientSecret:String(config.clientSecret||'').trim()}
  const app=builtIn()[name]||{}
  if(account?.client&&app.clientId===account.client)return app
  return null
}
class ProviderError extends Error{constructor(message,status,reason){super(message);this.status=status;this.reason=reason}}
async function json(url, options={}){
  const response=await fetch(url,{signal:AbortSignal.timeout(15000),...options})
  const value=response.status===204?{}:await response.json().catch(()=>({}))
  if(!response.ok||(url===tiktokToken&&!value?.access_token)){
    if(url===tiktokToken){
      const code=typeof value?.error==='string'?value.error:value?.error?.code
      const logId=value?.log_id??value?.error?.log_id
      const errorCode=typeof code==='string'&&/^[a-z_]{1,64}$/i.test(code)?' · '+code:''
      const reference=typeof logId==='string'&&/^[0-9a-f]{8,64}$/i.test(logId)?' · Log ID '+logId:''
      const rawDescription=value?.error_description??value?.error?.error_description??value?.error?.message
      const secrets=['client_key','client_secret','code','code_verifier','access_token','refresh_token']
        .flatMap(key=>[options.body?.get(key),value?.[key],value?.error?.[key]])
        .filter(secret=>typeof secret==='string'&&secret.length)
      let description=typeof rawDescription==='string'?rawDescription:''
      for(const secret of secrets){
        const encoded=new URLSearchParams({value:secret}).toString().slice(6)
        for(const variant of new Set([secret,encodeURIComponent(secret),encoded])){
          description=description.split(variant).join('[redacted]')
        }
      }
      description=description.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,500)
      throw Error('TikTok token exchange failed (HTTP '+response.status+')'+errorCode+reference+
        (description?' · '+description:'.'))
    }
    const reason=value?.error?.errors?.[0]?.reason||value?.error?.status||(typeof value?.error==='string'?value.error:'')
    const message=typeof value?.message==='string'?value.message:typeof value?.error?.message==='string'?value.error.message:''
    throw new ProviderError('The provider returned HTTP '+response.status+(message?': '+message.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,240):'.'),response.status,String(reason))
  }
  return value
}
function send(method,url,token,body,headers={}){
  return json(url,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',...headers},body:JSON.stringify(body)})
}
function form(url,fields){
  const body=new URLSearchParams(fields)
  if(url===tiktokToken){
    return json(url,{
      method:'POST',
      headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body
    })
  }
  return json(url,{method:'POST',body})
}
function get(url,token,headers={}){
  return json(url,{headers:{Authorization:'Bearer '+token,...headers}})
}
async function loopback(port,makeURL,open){
  const state=randomBytes(32).toString('hex')
  const verifier=randomBytes(48).toString('base64url')
  let finish
  const code=new Promise(resolve=>{finish=resolve})
  const server=createServer((req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1')
    if(url.pathname!=='/oauth' || url.searchParams.get('state')!==state){
      res.writeHead(404).end();return
    }
    res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'}).end('Return to Pinkie Studio.')
    finish(url.searchParams.get('code'))
  })
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve)})
  const redirect='http://127.0.0.1:'+server.address().port+'/oauth'
  const timer=setTimeout(()=>finish(null),180000)
  try{
    await open(makeURL(redirect,state,verifier))
    const value=await code
    if(!value)throw Error('Authorization was canceled or expired.')
    return {code:value,redirect_uri:redirect,code_verifier:verifier}
  }finally{clearTimeout(timer);server.closeAllConnections();server.close()}
}
async function login(name,config,open,notice){
  const app=client(name,config)
  const clientId=app.clientId
  if(!clientId)throw Error('Pinkie Studio has no built-in '+name+' app yet (oauth-apps.json). Enter your own client ID in Settings → '+name+' → Advanced.')
  const client_=clientId
  if(name==='Twitch'){
    // Stream key + channel title/category/tags/language.
    const device=await form('https://id.twitch.tv/oauth2/device',{client_id:client_,scopes:'channel:read:stream_key channel:manage:broadcast'})
    const verification=new URL(device.verification_uri)
    if(verification.protocol!=='https:'||!['www.twitch.tv','twitch.tv','id.twitch.tv'].includes(verification.hostname))throw Error('Invalid Twitch verification address.')
    notice(device.user_code)
    await open(verification.href)
    const deadline=Date.now()+Number(device.expires_in)*1000
    let interval=Number(device.interval||5)
    while(Date.now()<deadline){
      await wait(interval*1000)
      const response=await fetch(twitchToken,{method:'POST',signal:AbortSignal.timeout(15000),body:new URLSearchParams({client_id:client_,device_code:device.device_code,grant_type:'urn:ietf:params:oauth:grant-type:device_code'})})
      const token=await response.json()
      if(token.access_token){
        const {data}=await get('https://api.twitch.tv/helix/users',token.access_token,{'Client-Id':client_})
        if(!data?.[0])throw Error('Twitch channel not found.')
        return {...token,label:data[0].display_name,id:data[0].id,login:data[0].login,client:client_,obtained:Date.now()}
      }
      if(token.message==='slow_down'||token.error==='slow_down'){interval+=5;continue}
      if(token.message!=='authorization_pending'&&token.error!=='authorization_pending')throw Error('Twitch closed the authorization request.')
    }
    throw Error('Codul Twitch a expirat.')
  }
  if(name==='Kick')return kickLogin(app,config,open)
  const tik=name==='TikTok'
  const secret=app.clientSecret
  if(!secret)throw Error(tik?'TikTok: the app has no Client Secret (oauth-apps.json or Settings → TikTok → Advanced).':'The YouTube app has no client secret (oauth-apps.json or Settings → YouTube → Advanced).')
  const params=await loopback(tik?Number(config.callbackPort||17856):0,(redirect,state,verifier)=>{
    const url=new URL(tik?'https://www.tiktok.com/v2/auth/authorize/':'https://accounts.google.com/o/oauth2/v2/auth')
    url.search=new URLSearchParams({
      [tik?'client_key':'client_id']:client_,redirect_uri:redirect,state,response_type:'code',
      scope:tik?'user.info.basic,user.info.profile':'https://www.googleapis.com/auth/youtube',
      code_challenge:createHash('sha256').update(verifier).digest(tik?'hex':'base64url'),code_challenge_method:'S256',
      ...(tik?{}:{access_type:'offline',prompt:'consent'})
    })
    return url.href
  },open)
  const token=await form(tik?tiktokToken:googleToken,{...params,[tik?'client_key':'client_id']:client_,client_secret:secret,grant_type:'authorization_code'})
  if(!token.access_token)throw Error('The provider did not return an access token.')
  if(tik){
    // username (@handle) is needed for the live chat; it comes with the user.info.profile permission.
    let data
    try{({data}=await get('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,username',token.access_token))}
    catch{({data}=await get('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name',token.access_token))}
    if(!data?.user)throw Error('TikTok profile not found.')
    return {...token,label:data.user.display_name,id:data.user.open_id,username:data.user.username||'',client:client_}
  }
  const {items}=await get(yt+'channels?part=snippet&mine=true',token.access_token)
  if(!items?.[0])throw Error('YouTube channel not found.')
  return {...token,label:items[0].snippet.title,id:items[0].id,client:client_,obtained:Date.now()}
}
// Fresh access token (refreshing and persisting when needed).
async function accessToken(name,config,account,update){
  const app=clientFor(name,config,account)
  if(!app)throw Error('Connect your '+name+' account again (the app it was authorized with changed).')
  const age=(Date.now()-(account.obtained||0))/1000
  if(account.access_token&&account.expires_in&&age<Number(account.expires_in)-120)return {token:account.access_token,app,account}
  if(!account.refresh_token)return {token:account.access_token,app,account}
  const refreshed=name==='YouTube'
    ?await form(googleToken,{client_id:app.clientId,client_secret:app.clientSecret,refresh_token:account.refresh_token,grant_type:'refresh_token'})
    :name==='Kick'
    ?await form(kickToken,{client_id:app.clientId,client_secret:app.clientSecret,refresh_token:account.refresh_token,grant_type:'refresh_token'})
    :await form(twitchToken,{client_id:app.clientId,refresh_token:account.refresh_token,grant_type:'refresh_token'})
  const next={...account,...refreshed,refresh_token:refreshed.refresh_token||account.refresh_token,obtained:Date.now()}
  update?.(next)
  return {token:next.access_token,app,account:next}
}
const tags=value=>String(value||'').split(',').map(tag=>tag.trim()).filter(Boolean)
const text=(value,max)=>String(value||'').replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,max)

// Live details for Twitch: title, category, tags, language (also while live).
async function twitchInfo(config,account,update,session){
  // A refreshed Twitch refresh token is single-use: reuse the session from the caller when given.
  const {token,app}=session||await accessToken('Twitch',config,account,update)
  const body={}
  if(text(config.liveTitle,140))body.title=text(config.liveTitle,140)
  if(/^\d+$/.test(String(config.liveCategoryId||'')))body.game_id=String(config.liveCategoryId)
  if(/^[a-z]{2}$|^other$/.test(String(config.liveLanguage||'')))body.broadcaster_language=config.liveLanguage
  const list=tags(config.liveTags).map(tag=>tag.replace(/[^\p{L}\p{N}]/gu,'').slice(0,25)).filter(Boolean).slice(0,10)
  if(list.length||config.liveTags==='')body.tags=list
  if(!Object.keys(body).length)return
  try{await send('PATCH','https://api.twitch.tv/helix/channels?broadcaster_id='+encodeURIComponent(account.id),token,body,{'Client-Id':app.clientId})}
  catch(error){
    if(error.status===401)throw Error('Twitch: reconnect the account to allow title and category changes.')
    throw Error('Twitch could not update the live details: '+error.message)
  }
}
async function twitchCategories(config,account,query,update){
  const q=text(query,80)
  if(q.length<2)return []
  const {token,app}=await accessToken('Twitch',config,account,update)
  const {data}=await get('https://api.twitch.tv/helix/search/categories?first=10&query='+encodeURIComponent(q),token,{'Client-Id':app.clientId})
  return (data||[]).map(item=>({id:String(item.id),name:text(item.name,120)}))
}

// YouTube: a reusable "Pinkie Studio" stream key, found or created once, then one broadcast per start.
async function youtubeStream(token,config,account,update){
  // `account` is the current one (after any token refresh), so saving the stream id keeps the new token.
  if(config.streamId){
    const {items}=await get(yt+'liveStreams?part=cdn&id='+encodeURIComponent(config.streamId),token)
    if(items?.[0])return items[0]
  }
  if(account.streamId){
    const {items}=await get(yt+'liveStreams?part=cdn&id='+encodeURIComponent(account.streamId),token)
    if(items?.[0])return items[0]
  }
  const {items}=await get(yt+'liveStreams?part=snippet,cdn,contentDetails&mine=true&maxResults=50',token)
  let stream=(items||[]).find(item=>item.snippet?.title==='Pinkie Studio'&&item.contentDetails?.isReusable!==false)
  if(!stream)stream=await send('POST',yt+'liveStreams?part=snippet,cdn,contentDetails',token,{
    snippet:{title:'Pinkie Studio'},cdn:{ingestionType:'rtmp',resolution:'variable',frameRate:'variable'},contentDetails:{isReusable:true}})
  update?.({...account,streamId:stream.id})
  return stream
}
async function youtubeLive(config,account,update){
  const session=await accessToken('YouTube',config,account,update)
  const token=session.token
  try{
    const stream=await youtubeStream(token,config,session.account,update)
    const info=stream.cdn?.ingestionInfo
    if(!info?.streamName)throw Error('YouTube did not return a stream key.')
    const title=text(config.liveTitle,100)||'Live with Pinkie Studio'
    const privacy=['public','unlisted','private'].includes(config.livePrivacy)?config.livePrivacy:'public'
    const broadcast=await send('POST',yt+'liveBroadcasts?part=snippet,status,contentDetails',token,{
      snippet:{title,description:text(config.liveDescription,5000),scheduledStartTime:new Date().toISOString()},
      status:{privacyStatus:privacy,selfDeclaredMadeForKids:false},
      contentDetails:{enableAutoStart:true,enableAutoStop:true,enableDvr:true,latencyPreference:'normal'}})
    await json(yt+'liveBroadcasts/bind?part=id&id='+encodeURIComponent(broadcast.id)+'&streamId='+encodeURIComponent(stream.id),
      {method:'POST',headers:{Authorization:'Bearer '+token}})
    await youtubeDetails(token,broadcast.id,config)
    return {url:info.rtmpsIngestionAddress||info.ingestionAddress,key:info.streamName,broadcastId:broadcast.id}
  }catch(error){
    if(/liveStreamingNotEnabled|insufficientLivePermissions/.test(error.reason))throw Error('YouTube: live streaming is not enabled on this channel yet. Enable it at studio.youtube.com (it can take up to 24 hours).')
    throw error
  }
}
// Category and tags live on the video resource of the broadcast.
async function youtubeDetails(token,broadcastId,config){
  const categoryId=/^\d+$/.test(String(config.liveCategory||''))?String(config.liveCategory):'10'
  await send('PUT',yt+'videos?part=snippet',token,{id:broadcastId,snippet:{title:text(config.liveTitle,100)||'Live with Pinkie Studio',
    description:text(config.liveDescription,5000),categoryId,tags:tags(config.liveTags).slice(0,30)}})
}
async function updateLive(name,config,account,broadcastId,update){
  if(name==='Twitch'){
    await twitchInfo(config,account,update)
    return {applied:true,message:'Twitch updated: title, category, tags and language.'}
  }
  if(name==='YouTube'){
    const {token}=await accessToken('YouTube',config,account,update)
    // The live started from Studio, else the channel's live broadcast started elsewhere (YouTube Studio).
    let id=broadcastId
    if(!id){
      const {items}=await get(yt+'liveBroadcasts?part=id&broadcastStatus=active&broadcastType=all&maxResults=5',token)
      id=items?.[0]?.id
    }
    if(!id)return {applied:false,message:'Saved. There is no YouTube live right now: the details are applied when the live starts.'}
    await youtubeDetails(token,id,config)
    return {applied:true,message:'YouTube live updated: title, description, category and tags.'}
  }
  if(name==='Kick'){
    const {token}=await accessToken('Kick',config,account,update)
    await kickInfo(config,token)
    return {applied:true,message:'Kick updated: title, category and tags.'}
  }
  throw Error(name+' does not allow changing the live details from Pinkie Studio.')
}

// ---- Kick: OAuth 2.1 with PKCE (id.kick.com), public API v1 ----
// The redirect URI registered in the Kick app must be exactly http://127.0.0.1:<port>/oauth (default port 17857).
const kickScopes='user:read channel:read channel:write streamkey:read'
async function kickLogin(app,config,open){
  if(!app.clientSecret)throw Error('Kick: the app has no Client Secret (oauth-apps.json or Settings → Kick → Advanced).')
  const params=await loopback(Number(config.callbackPort||17857),(redirect,state,verifier)=>{
    const url=new URL('https://id.kick.com/oauth/authorize')
    url.search=new URLSearchParams({client_id:app.clientId,response_type:'code',redirect_uri:redirect,state,scope:kickScopes,
      code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'})
    return url.href
  },open)
  const token=await form(kickToken,{...params,client_id:app.clientId,client_secret:app.clientSecret,grant_type:'authorization_code'})
  if(!token.access_token)throw Error('Kick did not return an access token.')
  const {data}=await get(kick+'users',token.access_token)
  const user=Array.isArray(data)?data[0]:data
  if(!user)throw Error('Kick account not found.')
  return {...token,label:text(user.name,60)||'Kick',id:String(user.user_id??''),client:app.clientId,obtained:Date.now()}
}
async function kickChannel(token){
  const {data}=await get(kick+'channels',token)
  const channel=Array.isArray(data)?data[0]:data
  if(!channel)throw Error('Kick channel not found.')
  return channel
}
async function kickInfo(config,token){
  const body={}
  if(text(config.liveTitle,140))body.stream_title=text(config.liveTitle,140)
  if(/^\d+$/.test(String(config.liveCategoryId||'')))body.category_id=Number(config.liveCategoryId)
  const list=tags(config.liveTags).map(tag=>tag.replace(/[^\p{L}\p{N} _-]/gu,'').trim().slice(0,20)).filter(Boolean).slice(0,10)
  if(list.length||config.liveTags==='')body.custom_tags=list
  if(!Object.keys(body).length)return
  try{await send('PATCH',kick+'channels',token,body)}
  catch(error){
    if(error.status===401||error.status===403)throw Error('Kick: reconnect the account to allow title and category changes.')
    throw Error('Kick could not update the live details: '+error.message)
  }
}
async function kickCategories(config,account,query,update){
  const q=text(query,80)
  if(q.length<2)return []
  const {token}=await accessToken('Kick',config,account,update)
  let data
  try{({data}=await get('https://api.kick.com/public/v2/categories?limit=10&name='+encodeURIComponent(q),token))}
  catch{({data}=await get(kick+'categories?q='+encodeURIComponent(q),token))}
  return (Array.isArray(data)?data:[]).slice(0,10).map(item=>({id:String(item.id),name:text(item.name,120)}))
}
async function kickStream(config,account,update){
  const {token}=await accessToken('Kick',config,account,update)
  await kickInfo(config,token)
  const channel=await kickChannel(token)
  const url=channel.stream?.url, key=channel.stream?.key
  if(!url||!key)throw Error('Kick did not return the stream URL and key. Reconnect the account (it needs the "stream key" permission), or enter them in Settings → Kick → Advanced.')
  return {url,key}
}
async function streamCredentials(name,config,account,update){
  if(name==='TikTok')throw Error('TikTok requires a LIVE server URL and stream key for direct broadcast.')
  if(!account)throw Error('Authorize your '+name+' account (or enter the stream URL and key under Advanced).')
  if(name==='YouTube')return youtubeLive(config,account,update)
  if(name==='Kick')return kickStream(config,account,update)
  const session=await accessToken('Twitch',config,account,update)
  await twitchInfo(config,session.account,update,session)
  const {token,app}=session
  try{
    const {data}=await get('https://api.twitch.tv/helix/streams/key?broadcaster_id='+encodeURIComponent(account.id),token,{'Client-Id':app.clientId})
    return {url:config.url||'rtmp://live.twitch.tv/app',key:data[0].stream_key}
  }catch{throw Error('Could not retrieve the Twitch stream key. Reconnect the account if authorization has expired.')}
}
// Live chat: what to listen to on each connected account (Twitch login, Kick slug, YouTube live video id).
async function chatTarget(name,config,account,update){
  if(name==='TikTok'){
    // Settings field first (accepts "name", "@name" or a tiktok.com/@name link), then the connected account.
    const clean=value=>{
      const text=String(value||'').trim()
      const match=/tiktok\.com\/@([A-Za-z0-9._]+)/i.exec(text)
      const handle=(match?match[1]:text).replace(/^@+/,'').replace(/\/.*$/,'').trim()
      return /^[A-Za-z0-9._]{2,30}$/.test(handle)?handle:null
    }
    const typed=clean(config.chatUser)
    if(typed)return typed
    if(clean(account.username))return clean(account.username)
    // Accounts connected before the username was requested: ask TikTok (works once user.info.profile is granted).
    try{
      const {data}=await get('https://open.tiktokapis.com/v2/user/info/?fields=open_id,username',account.access_token)
      const handle=clean(data?.user?.username)
      if(handle){update?.({...account,username:handle});return handle}
    }catch{}
    return null
  }
  if(name==='Twitch'){
    if(account.login)return String(account.login).toLowerCase()
    const {token,app}=await accessToken('Twitch',config,account,update)
    const {data}=await get('https://api.twitch.tv/helix/users',token,{'Client-Id':app.clientId})
    return data?.[0]?.login?String(data[0].login).toLowerCase():null
  }
  if(name==='Kick'){
    const {token}=await accessToken('Kick',config,account,update)
    const channel=await kickChannel(token)
    return channel.slug?String(channel.slug):null
  }
  if(name==='YouTube'){
    const {token}=await accessToken('YouTube',config,account,update)
    const {items}=await get(yt+'liveBroadcasts?part=id&broadcastStatus=active&broadcastType=all&maxResults=5',token)
    return items?.[0]?.id||null
  }
  return null
}
// YouTube subscriber count for the alerts (1 quota unit per call). YouTube rounds it to three significant digits.
async function youtubeSubscribers(config,account,update){
  const {token}=await accessToken('YouTube',config,account,update)
  const {items}=await get(yt+'channels?part=snippet,statistics&mine=true',token)
  const channel=items?.[0]
  if(!channel)throw Error('YouTube channel not found.')
  const hidden=channel.statistics?.hiddenSubscriberCount===true
  const count=Number(channel.statistics?.subscriberCount)
  return {counter:hidden||!Number.isSafeInteger(count)?null:count,hidden,title:channel.snippet?.title||'',handle:channel.snippet?.customUrl||''}
}
module.exports={youtubeSubscribers,login,streamCredentials,twitchCategories,kickCategories,updateLive,builtIn,chatTarget}
