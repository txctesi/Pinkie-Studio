const {open}=require('node:fs/promises')
const {extname}=require('node:path')
const {Readable}=require('node:stream')
const types={
  '.mp3':'audio/mpeg','.wav':'audio/wav','.flac':'audio/flac','.ogg':'audio/ogg',
  '.m4a':'audio/mp4','.aac':'audio/aac','.opus':'audio/ogg','.mp4':'video/mp4',
  '.webm':'video/webm','.mkv':'video/x-matroska','.mov':'video/mp4','.qt':'video/mp4','.m4v':'video/mp4','.png':'image/png',
  '.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'
}

async function serveMedia(path,request){
  let file
  try{
    file=await open(path,'r')
    const {size}=await file.stat()
    const headers={'Content-Type':types[extname(path).toLowerCase()]||'application/octet-stream','Accept-Ranges':'bytes'}
    const range=request.headers.get('range')
    let start=0,end=size-1,status=200
    if(range){
      const match=/^bytes=(\d*)-(\d*)$/.exec(range)
      if(match&&(match[1]||match[2])){
        start=match[1]?Number(match[1]):Math.max(0,size-Number(match[2]))
        end=match[1]&&match[2]?Math.min(end,Number(match[2])):end
      }
      if(!match||!(match[1]||match[2])||!Number.isSafeInteger(start)||start>end){
        return new Response(null,{status:416,headers:{...headers,'Content-Range':'bytes */'+size}})
      }
      status=206
      headers['Content-Range']=`bytes ${start}-${end}/${size}`
    }
    headers['Content-Length']=String(end-start+1)
    if(request.method==='HEAD'||!size)return new Response(null,{status,headers})
    const stream=file.createReadStream({start,end,autoClose:true})
    file=null
    return new Response(Readable.toWeb(stream),{status,headers})
  }catch{return new Response(null,{status:404})}
  finally{if(file)await file.close()}
}

module.exports={serveMedia}
