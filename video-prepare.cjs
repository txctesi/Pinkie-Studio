// .mov files: Chromium plays a QuickTime file only when it holds plain H.264. ProRes, HEVC and the like (often
// with transparency, for stream animations) are converted once with the bundled FFmpeg to WebM VP9 (alpha kept,
// audio as Opus) and cached by path, size and date, so later loads are instant.
const {execFile}=require('node:child_process')
const {stat,mkdir,rename,rm}=require('node:fs/promises')
const {existsSync}=require('node:fs')
const {join,basename}=require('node:path')
const {createHash}=require('node:crypto')

const ALPHA=/\b(yuva\w*|argb|rgba\w*|bgra|abgr|ya8|ya16\w*|gbrap\w*|pal8)\b/
function probe(ffmpeg,path){
  return new Promise(resolve=>{
    execFile(ffmpeg,['-hide_banner','-nostdin','-i',path],{windowsHide:true,timeout:20000,maxBuffer:4*1024*1024},(_error,_out,stderr)=>{
      const line=String(stderr||'').split(/\r?\n/).find(text=>/Stream #\d+:\d+.*Video:/.test(text))||''
      const codec=(line.match(/Video:\s*([\w-]+)/)||[])[1]||''
      resolve({codec,alpha:ALPHA.test(line),video:Boolean(line)})
    })
  })
}
async function prepareVideo({ffmpeg,cacheDir,path,notify}){
  if(!/\.(mov|qt|m4v)$/i.test(path))return path
  if(!existsSync(ffmpeg))return path
  const info=await probe(ffmpeg,path)
  if(!info.video)throw Error('No video stream in '+basename(path)+'.')
  if(info.codec==='h264'&&!info.alpha)return path
  const file=await stat(path)
  const key=createHash('sha1').update(path+'|'+file.size+'|'+file.mtimeMs).digest('hex').slice(0,24)
  await mkdir(cacheDir,{recursive:true})
  const target=join(cacheDir,key+'.webm')
  if(existsSync(target))return target
  notify?.('Converting '+basename(path)+' ('+info.codec+(info.alpha?', transparent':'')+') for playback. This is done once.')
  const temporary=target+'.part.webm'
  const args=['-hide_banner','-nostdin','-loglevel','error','-y','-i',path,
    '-c:v','libvpx-vp9','-row-mt','1','-deadline','good','-cpu-used','4','-b:v','0','-crf','26',
    ...(info.alpha?['-pix_fmt','yuva420p','-auto-alt-ref','0']:['-pix_fmt','yuv420p']),
    '-c:a','libopus','-b:a','160k',temporary]
  await new Promise((resolve,reject)=>execFile(ffmpeg,args,{windowsHide:true,timeout:30*60000,maxBuffer:4*1024*1024},error=>{
    if(error){void rm(temporary,{force:true});reject(Error('FFmpeg could not convert '+basename(path)+'.'))}else resolve()
  }))
  await rename(temporary,target)
  return target
}
module.exports={prepareVideo,probe}
