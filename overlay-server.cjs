'use strict'
// Local pages for the viewer overlays (Gift Jar, Top 5 likes, alerts), on 127.0.0.1 only.
// The jar and likes pages are the same as on pinkie.ro; api.php is answered here from Studio's own TikTok events.
const http=require('node:http')
const fs=require('node:fs')
const path=require('node:path')

const PORT=17842
const TYPES={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.otf':'font/otf','.json':'application/json'}

function createOverlayServer({root,live,alerts}){
  let server=null
  function json(response,data){
    const body=JSON.stringify(data)
    response.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Content-Length':Buffer.byteLength(body)})
    response.end(body)
  }
  function handler(request,response){
    if(request.method!=='GET'){response.writeHead(405);response.end();return}
    const url=new URL(request.url,'http://127.0.0.1')
    if(url.pathname==='/api.php'){
      const action=url.searchParams.get('action')
      if(action==='tiktok')return json(response,live.likesSnapshot())
      if(action==='tiktok-jar')return json(response,live.jarSnapshot())
      return json(response,{ok:false})
    }
    if(url.pathname==='/alerts/state')return json(response,{alerts:alerts()})
    const file=path.normalize(path.join(root,decodeURIComponent(url.pathname==='/'?'/alerts.html':url.pathname)))
    if(!file.startsWith(root+path.sep)||!TYPES[path.extname(file)]){response.writeHead(404);response.end();return}
    fs.readFile(file,(error,data)=>{
      if(error){response.writeHead(404);response.end();return}
      response.writeHead(200,{'Content-Type':TYPES[path.extname(file)],'Cache-Control':'no-cache'})
      response.end(data)
    })
  }
  return {
    port:PORT,
    url:page=>'http://127.0.0.1:'+PORT+'/'+page,
    async start(){
      if(server)return
      const next=http.createServer(handler)
      await new Promise((resolve,reject)=>{next.once('error',reject);next.listen(PORT,'127.0.0.1',resolve)})
      server=next
    },
    stop(){server?.close();server=null}
  }
}
module.exports={createOverlayServer}
