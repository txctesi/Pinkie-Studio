'use strict'
// Local pages for the viewer overlays (Gift Jar, Top 5 likes, alerts), on 127.0.0.1 only.
// The jar and likes pages are the same as on pinkie.ro; api.php is answered here from Studio's own TikTok events.
const http=require('node:http')
const fs=require('node:fs')
const path=require('node:path')

const PORT=17842
const TYPES={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.otf':'font/otf','.json':'application/json','.wav':'audio/wav'}

function createOverlayServer({root,live,feeds,alertParams}){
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
      // tiktok: the Top 5 likes plus the alert events (follow, Heart Me, gift) for the alerts page.
      if(action==='tiktok')return json(response,{...live.likesSnapshot(),...feeds.tiktok()})
      if(action==='tiktok-jar')return json(response,live.jarSnapshot())
      // state: the YouTube subscriber counter and its +/- events.
      if(action==='state')return json(response,feeds.youtube())
      return json(response,{ok:false})
    }
    // The alerts page reads its options from the address (volume, duration, counter, tiktok), as on pinkie.ro.
    // They come from Settings → Alerts; sounds stay off in the page because Studio plays them on Special FX.
    if(url.pathname==='/alerts.html')return fs.readFile(path.join(root,'alerts.html'),'utf8',(error,html)=>{
      if(error){response.writeHead(404);response.end();return}
      const script='<script>(()=>{const p=new URLSearchParams(location.search),d='+JSON.stringify(alertParams()).replace(/</g,'\\u003c')+
        ';for(const k in d)if(!p.has(k))p.set(k,d[k]);p.set("sounds","0");history.replaceState(null,"",location.pathname+"?"+p)})()</script>'
      const body=html.replace('<body>','<body>'+script)
      response.writeHead(200,{'Content-Type':TYPES['.html'],'Cache-Control':'no-store'})
      response.end(body)
    })
    const file=path.normalize(path.join(root,decodeURIComponent(url.pathname)))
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
