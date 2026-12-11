// One program feed per orientation (Matroska/WebM from the studio window), shared by every platform on it.
// Each platform has its own FFmpeg (its own codec, size, bitrates), so one platform failing or lagging never
// stops the others. A platform that starts while the feed already runs joins at the next Cluster
// (the window's recorder opens one on every key frame), after the stored header.
const {spawn}=require('node:child_process')
const CLUSTER=Buffer.from([0x1f,0x43,0xb6,0x75])
const MAX_BACKLOG=48*1024*1024            // ~15 s of a 24 Mbps feed waiting on one platform's network

function createStreamHub({encoder,send}){
  const feeds=new Map(), destinations=new Map()
  function feedStart(id){
    if(feeds.has(id))return
    feeds.set(id,{head:[],header:null})
  }
  function deliver(destination,chunk){
    const {child}=destination
    if(!child.stdin.writable)return
    if(child.stdin.writableLength>MAX_BACKLOG){fail(destination,'The connection to '+destination.name+' is too slow for this bitrate; the live was stopped. Lower the video bitrate.');return}
    child.stdin.write(chunk,()=>{})
  }
  function feedData(id,data){
    const feed=feeds.get(id)
    if(!feed)throw Error('The program feed is not active.')
    const chunk=Buffer.from(data)
    if(!feed.header){
      feed.head.push(chunk)
      const all=Buffer.concat(feed.head)
      const at=all.indexOf(CLUSTER)
      if(at>=0||all.length>4*1024*1024){feed.header=all.subarray(0,at>=0?at:all.length);feed.head=null}
    }
    for(const destination of destinations.values()){
      if(destination.feed!==id||destination.closed)continue
      if(destination.waiting){
        const at=chunk.indexOf(CLUSTER)
        if(at<0)continue
        destination.waiting=false
        deliver(destination,feed.header)
        deliver(destination,chunk.subarray(at))
      }else deliver(destination,chunk)
    }
  }
  function feedStop(id){
    feeds.delete(id)
    for(const destination of destinations.values())if(destination.feed===id)stop(destination.name)
  }
  function args(profile,destination){
    const hevc=profile.codec==='h265'
    const k=profile.videoKbps
    const scale=['-vf','scale='+profile.width+':'+profile.height+':flags=bicubic,format=yuv420p']
    return ['-hide_banner','-loglevel','error','-hwaccel','auto','-f','matroska','-i','pipe:0',
      ...scale,'-fps_mode','cfr','-r',String(profile.fps),
      '-c:v',hevc?'hevc_nvenc':'h264_nvenc','-preset','p5','-tune','hq',...(hevc?[]:['-profile:v','high']),
      '-rc','cbr','-b:v',k+'k','-maxrate',k+'k','-bufsize',k*2+'k',
      '-g',String(profile.fps*2),'-keyint_min',String(profile.fps*2),'-forced-idr','1','-bf',String(profile.bFrames),
      '-c:a','aac','-b:a',profile.audioKbps+'k','-ar',String(profile.sampleRate),'-ac','2',
      '-f','flv','-flvflags','no_duration_filesize',destination]
  }
  function start(name,feed,profile,{url,key}){
    if(destinations.has(name))throw Error('This destination is already active.')
    if(!feeds.has(feed))throw Error('The program feed is not active.')
    const destination=url.replace(/\/$/,'')+'/'+key
    const child=spawn(encoder,args(profile,destination),{windowsHide:true,stdio:['pipe','ignore','pipe']})
    const item={name,feed,child,closed:false,waiting:Boolean(feeds.get(feed).header),diagnostic:'',failure:null}
    destinations.set(name,item)
    const redact=value=>value.split(destination).join('[destination]').split(url).join('[server]').split(key).join('[key]')
    child.stderr.on('data',data=>{item.diagnostic=(item.diagnostic+data.toString()).slice(-4000)})
    child.stdin.on('error',()=>{})
    child.on('close',code=>{
      if(destinations.get(name)!==item)return
      destinations.delete(name)
      send('stream-exit',{name,message:item.failure||(item.stopping&&code!==null?'Encoder oprit.':redact(item.diagnostic).trim()||'FFmpeg s-a oprit (cod '+code+').')})
    })
    return new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',error=>{destinations.delete(name);reject(error)})})
  }
  function fail(item,message){
    if(item.closed)return
    item.failure=message;item.closed=true
    item.child.stdin.destroy();item.child.kill()
  }
  function stop(name){
    const item=destinations.get(name)
    if(!item||item.closed)return
    item.closed=true;item.stopping=true
    item.child.stdin.end()
    const timer=setTimeout(()=>item.child.kill(),3000)
    item.child.once('close',()=>clearTimeout(timer))
  }
  function killAll(){for(const item of destinations.values())item.child.kill();destinations.clear();feeds.clear()}
  return {feedStart,feedData,feedStop,start,stop,killAll,active:name=>destinations.has(name)}
}
module.exports={createStreamHub}
