// What each platform receives: codec, size, frame rate, bitrates, sample rate. "auto" = the platform's
// recommended value. Twitch and Kick take only H.264 over RTMP (H.265 on Twitch needs Enhanced Broadcasting).
const HEVC_PLATFORMS=new Set(['YouTube','TikTok'])
const AUTO={
  YouTube:{codec:'h264',resolution:'1920x1080',fps:30,audioKbps:192,sampleRate:48000},
  Twitch:{codec:'h264',resolution:'1920x1080',fps:30,audioKbps:160,sampleRate:48000},
  Kick:{codec:'h264',resolution:'1920x1080',fps:30,audioKbps:160,sampleRate:48000},
  TikTok:{codec:'h265',resolution:'1080x1920',fps:60,audioKbps:256,sampleRate:48000}
}
const RESOLUTIONS=['1920x1080','1280x720','1080x1920','720x1280']
// Recommended video bitrate (kbps) for the chosen codec, size and frame rate.
function autoVideo(name,codec,[width,height],fps){
  const tall=Math.max(width,height)>=1920, high=fps>45
  if(name==='TikTok')return codec==='h265'?(high?12000:9000):(high?14000:10000)
  if(name==='YouTube')return codec==='h265'?(tall?(high?9000:6000):(high?6000:4000)):(tall?(high?12000:8000):(high?7500:5000))
  return tall?6000:(high?4500:3500)                       // Twitch, Kick
}
const pick=(value,list)=>list.includes(String(value))?String(value):'auto'
// format: the Studio's Landscape/Portrait switch; Resolution on Auto follows it on every platform.
function outputProfile(name,saved={},format){
  const base=AUTO[name]||AUTO.YouTube
  // Settings saved before 0.19 (a "hevc" checkbox and fixed numbers, no Auto) count as all Auto.
  const config=saved.codec===undefined?{}:saved
  let codec=pick(config.codec,['h264','h265'])
  if(codec==='auto'||!HEVC_PLATFORMS.has(name))codec=base.codec
  const auto=format==='vertical'?'1080x1920':format==='horizontal'?'1920x1080':base.resolution
  const resolution=pick(config.resolution,RESOLUTIONS)==='auto'?auto:String(config.resolution)
  const size=resolution.split('x').map(Number)
  const fps=pick(config.fps,['30','60'])==='auto'?base.fps:Number(config.fps)
  const video=Number(config.videoKbps)
  const audio=Number(config.audioKbps)
  const rate=Number(config.sampleRate)
  return {
    name,codec,width:size[0],height:size[1],vertical:size[1]>size[0],fps,
    videoKbps:Number.isFinite(video)&&video>=500?Math.min(50000,Math.round(video)):autoVideo(name,codec,size,fps),
    audioKbps:[96,128,160,192,256,320].includes(audio)?audio:base.audioKbps,
    sampleRate:[44100,48000].includes(rate)?rate:base.sampleRate,
    bFrames:name==='Kick'?0:2                              // Kick (Amazon IVS): no B-frames
  }
}
module.exports={outputProfile,HEVC_PLATFORMS}
