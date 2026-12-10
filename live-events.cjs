'use strict'
// TikTok LIVE events for the viewer overlays: Gift Jar, Top 5 likes and alerts (follow, Heart Me, gift).
// Ported from the Pinkie TikTok agent (same author): the same de-duplication, streak and Heart Me rules,
// fed by Studio's own TikTok connection instead of the server.
const {randomBytes,createHash}=require('node:crypto')

const normalize=value=>String(value??'').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g,'')
const integer=value=>{
  if(value===null||value===undefined||value===''||typeof value==='boolean')return null
  const parsed=Number(value)
  return Number.isSafeInteger(parsed)&&parsed>=0?parsed:null
}
const cleanText=(value,length=80)=>typeof value==='string'?[...value.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g,'').trim()].slice(0,length).join(''):''
const validRoom=room=>typeof room==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(room)&&!['0','undefined','null'].includes(room)
function safeUrl(value){
  if(typeof value!=='string'||value.length>4096)return ''
  try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password?url.href:''}catch{return ''}
}
const cleanAvatarUrls=values=>[...new Set((Array.isArray(values)?values:[]).map(safeUrl).filter(Boolean))].slice(0,3)
function actorFrom(user){
  const username=cleanText(user?.displayId||user?.uniqueId,32).replace(/^@/,'')
  const candidates=[user?.avatarThumb,user?.avatarMedium,user?.avatarLarge,user?.avatar_thumb,user?.avatar_medium,user?.avatar_large,
    user?.profilePictureUrl,user?.userDetails?.profilePictureUrls].flatMap(image=>
    typeof image==='string'?[image]:Array.isArray(image)?image:image?.urlList||image?.url_list||[])
  const avatarUrls=cleanAvatarUrls(candidates)
  return {username:/^[A-Za-z0-9._]{1,32}$/.test(username)?username:'',displayName:cleanText(user?.nickname),avatar:avatarUrls[0]||'',avatarUrls}
}
const mergeActor=(actor,previous={})=>{
  const avatarUrls=cleanAvatarUrls([actor.avatar,...(actor.avatarUrls||[]),previous.avatar,...(previous.avatarUrls||[])])
  return {username:actor.username||previous.username||'',displayName:actor.displayName||previous.displayName||'',avatar:avatarUrls[0]||'',avatarUrls}
}
const userKey=user=>{
  const id=[user?.id,user?.idStr,user?.userId].map(value=>String(value??'')).find(value=>value&&value!=='0'&&value.length<100)
  if(id)return 'id:'+id
  const actor=actorFrom(user);return actor.username?'handle:'+actor.username.toLowerCase():null
}
const imageFrom=image=>(Array.isArray(image?.urlList)?image.urlList:Array.isArray(image?.url_list)?image.url_list:[]).map(safeUrl).find(Boolean)||''
function giftMeta(id,...sources){
  const result={id,name:'',type:null,unitCoins:null,image:''}
  for(const source of sources){
    if(!source||typeof source!=='object')continue
    if(!result.name)result.name=cleanText(source.name??source.giftName,80)
    const sourceType=integer(source.type??source.giftType)
    if(sourceType===1||result.type===null)result.type=sourceType
    const price=integer(source.unitCoins??source.diamondCount??source.diamond_count)
    if(result.unitCoins===null&&price!==null&&price>0)result.unitCoins=price
    if(!result.image)result.image=safeUrl(source.image)||imageFrom(source.image)||imageFrom(source.icon)||imageFrom(source.giftImage)||imageFrom(source.previewImage??source.preview_image)||safeUrl(source.giftPictureUrl)
  }
  return result
}

// Fan Club membership, exactly as in the agent: room badges first, never inferred from follows or gifts.
const positiveLevel=v=>(typeof v==='number'||typeof v==='string')&&Number.isFinite(Number(v))&&Number(v)>0
const fanBadge=b=>b&&[b.sceneType,b.badgeSceneType].some(v=>v===10||v==='10'||v==='FANS')
function fanClub(user,ownerId=''){
  if(positiveLevel(user?.fansClubInfo?.fansLevel))return {member:true,evidence:user.fansClubInfo.isSleeping?'room_club_sleeping':'room_club'}
  if(Array.isArray(user?.badgeList)&&user.badgeList.some(fanBadge))return {member:true,evidence:'room_fan_badge'}
  if(Array.isArray(user?.userBadges)&&user.userBadges.some(fanBadge))return {member:true,evidence:'legacy_fan_badge'}
  if(positiveLevel(user?.teamMemberLevel))return {member:true,evidence:'legacy_team_level'}
  const data=user?.fansClub?.data
  if(data){
    const owner=String(data.anchorId??'');const status=({ACTIVE:1,INACTIVE:2,NOT_JOINED:0})[data.userFansClubStatus]??Number(data.userFansClubStatus)
    if(owner&&owner!=='0'&&(!ownerId||owner!==String(ownerId)))return {member:false,evidence:'owner_unverified'}
    if([1,2].includes(status))return {member:true,evidence:status===1?'club_active':'club_inactive'}
    if(status===0)return {member:false,evidence:'not_joined'}
  }
  return {member:false,evidence:'unknown'}
}

class GiftJar{
  constructor(clock){this.clock=clock;this.reset()}
  reset(){this.epoch=randomBytes(12).toString('hex');this.seq=0;this.stocks=new Map();this.events=[]}
  record(gift,count,kind='gift'){
    const id=String(gift.id??'');count=integer(count)||0
    if(!/^\d{1,20}$/.test(id)||id==='0'||!count)return false
    const key=this.stocks.has(id)||this.stocks.size<255?id:'other'
    const previous=this.stocks.get(key)
    if(!Number.isSafeInteger((previous?.count||0)+count))return false
    const price=Number.isSafeInteger(gift.unitCoins)&&gift.unitCoins>0?gift.unitCoins:null
    const coins=price===null?0:price*count
    this.stocks.set(key,{key,id:key,name:key==='other'?'Gifts':cleanText(gift.name)||previous?.name||'Gift',
      image:key==='other'?'':safeUrl(gift.image)||previous?.image||'',kind:kind==='heartme'?'heartme':previous?.kind||'gift',
      count:(previous?.count||0)+count,known_coins:(previous?.known_coins||0)+(Number.isSafeInteger(coins)?coins:0),
      unknown_value_count:(previous?.unknown_value_count||0)+(price===null||!Number.isSafeInteger(coins)?count:0)})
    this.events.push({seq:++this.seq,key,count,at:this.clock()});this.events=this.events.slice(-80)
    return true
  }
  metadata(gift,kind='gift'){
    const stock=this.stocks.get(String(gift.id));if(!stock)return false
    this.stocks.set(stock.key,{...stock,name:cleanText(gift.name)||stock.name,image:safeUrl(gift.image)||stock.image,kind:kind==='heartme'?'heartme':stock.kind})
    return true
  }
  snapshot(){
    const stocks=[...this.stocks.values()]
    return {epoch:this.epoch,seq:this.seq,total_gifts:stocks.reduce((sum,stock)=>sum+stock.count,0),stocks,events:this.events}
  }
}

function createLiveEvents({onEvent=()=>{},clock=()=>Math.floor(Date.now()/1000)}={}){
  let heartNames=new Set(['heartme'])
  const ids=new Set(), seen=new Map(), users=new Map(), profiles=new Map()
  const catalogMap=new Map(), pendingGifts=new Map(), giftGroups=new Map()
  const jar=new GiftJar(clock)
  let status='offline', room=null, likes=null, seq=0, ownerId=''

  function duplicate(key,seconds=600){
    const now=clock()
    for(const [k,until] of seen)if(until<=now)seen.delete(k)
    if(seen.has(key))return true
    seen.set(key,now+seconds)
    if(seen.size>5000)seen.delete(seen.keys().next().value)
    return false
  }
  const messageKey=event=>{const id=event?.common?.msgId??event?.msgId;return id!==undefined&&id!==null&&String(id)!=='0'?'msg:'+String(id):null}
  function emit(type,fields){onEvent({...fields,seq:++seq,platform:'tiktok',type,at:clock()})}
  function learnHeartId(id){if(/^\d{1,20}$/.test(id)&&id!=='0')ids.add(id)}
  function clear(){
    likes=null;seen.clear();users.clear();profiles.clear();pendingGifts.clear();giftGroups.clear();jar.reset()
  }
  function profile(user){
    const key=userKey(user)
    if(!key)return
    const previous=users.get(key)
    const next=mergeActor(actorFrom(user),previous?.actor||profiles.get(key))
    profiles.delete(key);profiles.set(key,next)
    if(profiles.size>10000)profiles.delete(profiles.keys().next().value)
    if(previous)previous.actor=next
  }
  function emitHeart(actor,key){if(key&&duplicate('heartme:'+key))return;emit('heartme',{actor})}
  function flushGifts(){
    const now=clock()
    for(const [key,group] of giftGroups)if(group.until<=now)giftGroups.delete(key)
    while(giftGroups.size>5000)giftGroups.delete(giftGroups.keys().next().value)
    for(const [key,pending] of pendingGifts){
      if(pending.due>now&&pendingGifts.size<=1000)continue
      const gift=pending.gift, total=gift.unitCoins===null?null:gift.count*gift.unitCoins
      emit('gift',{actor:pending.actor,gift:{...gift,totalCoins:Number.isSafeInteger(total)?total:null}})
      pendingGifts.delete(key)
    }
  }
  const timer=setInterval(flushGifts,1000)
  timer.unref?.()

  return {
    fanClub:user=>fanClub(user,ownerId),
    configure(options={}){
      const names=String(options.heartMeNames??'Heart Me').split(/[,\n]/).map(normalize).filter(Boolean)
      heartNames=new Set(names.length?names:['heartme'])
    },
    // A new LIVE (a different room) starts an empty jar and ranking, like on the server.
    connected(nextRoom,owner=''){
      nextRoom=String(nextRoom??'')
      if(!validRoom(nextRoom))return
      if(room!==nextRoom)clear()
      room=nextRoom;ownerId=String(owner||'');status='live'
    },
    disconnected(){if(status==='live')status='reconnecting'},
    ended(){clear();status='offline';room=null},
    reset(){clear()},
    catalog(raw){
      const list=Array.isArray(raw)?raw:raw?.gifts||raw?.data?.gifts
      if(!Array.isArray(list))return
      for(const gift of list){
        const id=String(gift?.id??'')
        if(!/^\d{1,20}$/.test(id)||id==='0')continue
        const meta=giftMeta(id,gift);catalogMap.set(id,meta)
        if(heartNames.has(normalize(meta.name)))learnHeartId(id)
        jar.metadata(meta,ids.has(id)?'heartme':'gift')
      }
    },
    follow(event){
      if(status!=='live')return
      profile(event?.user)
      const key=messageKey(event)??(event?.user?.id||event?.user?.displayId?'follow:'+String(event.user.id||event.user.displayId):null)
      if(!key||!duplicate(key,messageKey(event)?600:30))emit('follow',{actor:actorFrom(event?.user)})
    },
    gift(event){
      if(status!=='live')return
      profile(event?.user)
      const id=[event?.giftId,event?.gift?.id,event?.extendedGiftInfo?.id,event?.giftDetails?.id].map(value=>String(value??'')).find(value=>/^\d{1,20}$/.test(value)&&value!=='0')||''
      if(!id)return
      const meta=giftMeta(id,event.gift,event.giftDetails,event.extendedGiftInfo,catalogMap.get(id))
      const heart=ids.has(id)||[event.gift,event.giftDetails,event.extendedGiftInfo,catalogMap.get(id)].some(gift=>heartNames.has(normalize(gift?.name??gift?.giftName)))
      if(heart)learnHeartId(id)
      const streakable=meta.type===1
      const group=event.groupId
      const sender=userKey(event.user)
      const recipient=userKey(event.toUser)||''
      const groupKey=group&&String(group)!=='0'?`gift:${sender}:${recipient}:${id}:${group}`:null
      const order=event.orderId&&String(event.orderId)!=='0'?'order:'+String(event.orderId):null
      const heartKey=groupKey??order??messageKey(event)??(sender?'sender:'+sender+':'+id+':'+Math.floor(clock()/3):null)
      if(heart){
        // Heart Me shows at once; a final streak message is not required.
        const quantity=integer(event.repeatCount)||1
        if(groupKey){
          const jarKey='jar-heart:'+groupKey, previous=giftGroups.get(jarKey)?.count||0
          giftGroups.set(jarKey,{count:Math.max(previous,quantity),until:clock()+600})
          if(quantity>previous)jar.record(meta,quantity-previous,'heartme')
        }else if(!heartKey||!duplicate('jar-heart:'+heartKey))jar.record(meta,quantity,'heartme')
        emitHeart(actorFrom(event.user),heartKey)
        return
      }
      if(streakable&&Number(event.repeatEnd)!==1)return
      const now=clock()
      const rawCount=integer(event.repeatCount)
      if(rawCount===null&&event.repeatCount!==undefined&&event.repeatCount!==null)return
      let count=rawCount||1
      if((streakable||meta.type===null)&&groupKey){
        // The final repeatCount is cumulative: later corrections only add the difference.
        const previous=giftGroups.get(groupKey)?.count||0
        giftGroups.set(groupKey,{count:Math.max(previous,count),until:now+600})
        count=Math.max(0,count-previous)
        if(!count)return
      }else{
        const key=order??messageKey(event)??groupKey
        if(key&&duplicate('paid:'+key))return
      }
      jar.record(meta,count)
      flushGifts()
      const identity=sender||messageKey(event)||randomBytes(8).toString('hex')
      const key=JSON.stringify([room,identity,recipient,id,meta.unitCoins])
      const pending=pendingGifts.get(key)
      if(pending){
        if(!Number.isSafeInteger(pending.gift.count+count))return
        pending.gift.count+=count
        if(meta.name)pending.gift.name=meta.name
        if(meta.image)pending.gift.image=meta.image
        pending.due=now+3
      }else pendingGifts.set(key,{actor:actorFrom(event.user),gift:{...meta,name:meta.name||'Gift',count},due:now+3})
    },
    like(event){
      if(status!=='live')return
      profile(event?.user)
      const id=messageKey(event)
      if(id&&duplicate('like:'+id))return
      const count=integer(event?.count??event?.likeCount), key=userKey(event?.user)
      if(count&&key&&(users.has(key)||users.size<50000)){
        const previous=users.get(key)
        const actor=profiles.get(key)||actorFrom(event.user)
        const sum=(previous?.likes||0)+count
        if(Number.isSafeInteger(sum))users.set(key,{key,actor:mergeActor(actor,previous?.actor),likes:sum})
      }
      const total=integer(event?.total??event?.totalLikeCount)
      if(total!==null)likes=likes===null?total:Math.max(likes,total)
    },
    test(type){
      const actor={username:'pinkie_test',displayName:'Pinkie Test'}
      if(type==='gift')emit('gift',{actor,gift:{id:'demo-rose',name:'Rose',count:5,unitCoins:1,totalCoins:5,image:''},test:true})
      else if(type==='heartme'||type==='follow')emit(type,{actor,test:true})
    },
    likesSnapshot(){
      const leaderboard=[...users.values()].sort((a,b)=>b.likes-a.likes||(a.actor.username||a.actor.displayName).localeCompare(b.actor.username||b.actor.displayName)||a.key.localeCompare(b.key)).slice(0,5)
        .map((entry,index)=>({rank:index+1,key:createHash('sha256').update(entry.key).digest('hex').slice(0,20),...entry.actor,likes:entry.likes}))
      return {ok:true,status,session_verified:status==='live',likes,ranked_users:users.size,leaderboard}
    },
    jarSnapshot(){return {ok:true,status,jar:jar.snapshot()}},
    close(){clearInterval(timer)}
  }
}
module.exports={createLiveEvents,fanClub,actorFrom}
