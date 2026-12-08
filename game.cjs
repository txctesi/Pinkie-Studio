// Game / full-screen application detection for the "Game capture" source.
// A small PowerShell watcher reports the foreground window (process, title, whether it
// covers its monitor and which graphics APIs it has loaded). The renderer decides which
// window to capture; main only turns a window handle into a desktop capture source id.
const {spawn,execFile}=require('node:child_process')
const {desktopCapturer,screen}=require('electron')

const NATIVE=`
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class PW {
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
 [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L,T,R,B; }
 [StructLayout(LayoutKind.Sequential)] public struct MI { public int cb; public RECT M; public RECT W; public uint F; }
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
 [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h, uint f);
 [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr m, ref MI i);
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
 public static string Text(IntPtr h){ var s=new StringBuilder(512); GetWindowText(h,s,512); return s.ToString(); }
 public static string Cls(IntPtr h){ var s=new StringBuilder(256); GetClassName(h,s,256); return s.ToString(); }
 public static int[] Info(IntPtr h){
  RECT r; GetWindowRect(h,out r); var mi=new MI(); mi.cb=Marshal.SizeOf(typeof(MI));
  GetMonitorInfo(MonitorFromWindow(h,2),ref mi);
  int full=(r.L<=mi.M.L && r.T<=mi.M.T && r.R>=mi.M.R && r.B>=mi.M.B)?1:0;
  return new int[]{r.L,r.T,r.R,r.B,full};
 }
}
"@
[void][PW]::SetProcessDPIAware()
$apiCache=@{}
function Apis($procId){
 if($apiCache.ContainsKey($procId)){ return $apiCache[$procId] }
 $list=@()
 try{
  $names=([Diagnostics.Process]::GetProcessById($procId)).Modules | ForEach-Object { $_.ModuleName.ToLower() }
  if($names -contains 'vulkan-1.dll'){ $list+='Vulkan' }
  if($names -contains 'd3d12.dll'){ $list+='D3D12' }
  if($names -contains 'd3d11.dll'){ $list+='D3D11' }
  if($names -contains 'd3d9.dll'){ $list+='D3D9' }
  if($names -contains 'opengl32.dll'){ $list+='OpenGL' }
 }catch{ $list+='?' }
 $apiCache[$procId]=$list
 return $list
}
function Describe($h){
 $procId=[uint32]0; [void][PW]::GetWindowThreadProcessId($h,[ref]$procId)
 $exe=''; try{ $exe=([Diagnostics.Process]::GetProcessById($procId)).ProcessName }catch{}
 $i=[PW]::Info($h)
 return [ordered]@{hwnd=[string][int64]$h; pid=$procId; exe=$exe; title=[PW]::Text($h); cls=[PW]::Cls($h); rect=@($i[0],$i[1],$i[2],$i[3]); full=[bool]$i[4]; minimized=[PW]::IsIconic($h)}
}
`

const WATCH=NATIVE+`
$lastKey=''; $seen=@{}
while($true){
 try{
  $h=[PW]::GetForegroundWindow()
  if($h -ne [IntPtr]::Zero){
   $d=Describe $h
   $key="$($d.hwnd)|$($d.full)|$($d.rect -join ',')|$($d.title)"
   if($key -ne $lastKey){
    $lastKey=$key
    $d.apis=@(Apis $d.pid)
    $seen[$d.hwnd]=1
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 3 @{type='foreground'; window=$d}))
   }
  }
  foreach($k in @($seen.Keys)){
   if(-not [PW]::IsWindow([IntPtr][int64]$k)){
    $seen.Remove($k)
    [Console]::Out.WriteLine((ConvertTo-Json -Compress @{type='gone'; hwnd=$k}))
   }
  }
  [Console]::Out.Flush()
 }catch{}
 Start-Sleep -Milliseconds 600
}
`

const LIST=NATIVE+`
$out=@()
foreach($p in Get-Process){
 if($p.MainWindowHandle -eq [IntPtr]::Zero -or -not $p.MainWindowTitle){ continue }
 if(-not [PW]::IsWindowVisible($p.MainWindowHandle)){ continue }
 $d=Describe $p.MainWindowHandle
 $d.apis=@(Apis $p.Id)
 $out+=$d
}
ConvertTo-Json -Compress -Depth 3 @($out)
`

// Programs that are never treated as a game, even when full screen.
const IGNORED=new Set(['pinkie studio','electron','explorer','applicationframehost','searchhost','searchapp','startmenuexperiencehost','shellexperiencehost','textinputhost','lockapp','systemsettings',
  'chrome','msedge','firefox','opera','opera_gx','brave','vivaldi','iexplore','discord','slack','teams','ms-teams','zoom','spotify',
  'obs64','obs32','obs','xsplit.core','xsplit.broadcaster','tiktok live studio','tiktoklivestudio','livestudio','sambc','sam broadcaster','streamlabs obs','streamlabs desktop',
  'vlc','mpc-hc64','mpc-hc','mpc-be64','potplayermini64','potplayer','wmplayer','video.ui','photos','microsoft.photos',
  'powershell','pwsh','cmd','windowsterminal','conhost','code','devenv','notepad','notepad++','taskmgr','mmc','regedit',
  'steam','steamwebhelper','epicgameslauncher','galaxyclient','battle.net','eadesktop','origin','ubisoftconnect','upc','riotclientux','riotclientservices','overwolf','nvidia app','nvcontainer','amdrsserv','radeonsoftware'])
const SHELL_CLASSES=new Set(['Progman','WorkerW','Shell_TrayWnd','Shell_SecondaryTrayWnd','Windows.UI.Core.CoreWindow','ForegroundStaging','MultitaskingViewFrame','XamlExplorerHostIslandWindow'])

const encode=script=>Buffer.from(script,'utf16le').toString('base64')
const shellArgs=script=>['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',encode(script)]

function annotate(window){
  if(!window)return window
  const exe=String(window.exe||'').toLowerCase()
  window.apis=Array.isArray(window.apis)?window.apis:(window.apis?[window.apis]:[])
  window.ignored=!exe||IGNORED.has(exe)||SHELL_CLASSES.has(window.cls)||window.pid===process.pid
  return window
}

function createGameWatcher(send){
  let child=null, users=0, restartTimer=null, buffer=''
  function start(){
    if(process.platform!=='win32'||child)return
    child=spawn('powershell.exe',shellArgs(WATCH),{windowsHide:true,stdio:['ignore','pipe','ignore']})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',chunk=>{
      buffer+=chunk
      let index
      while((index=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,index).trim()
        buffer=buffer.slice(index+1)
        if(!line)continue
        try{
          const event=JSON.parse(line)
          if(event.type==='foreground')send('game-event',{type:'foreground',window:annotate(event.window)})
          if(event.type==='gone')send('game-event',{type:'gone',hwnd:String(event.hwnd)})
        }catch{}
      }
    })
    child.once('exit',()=>{
      child=null;buffer=''
      if(users>0)restartTimer=setTimeout(start,2000)
    })
  }
  function stop(){
    clearTimeout(restartTimer)
    if(child){const running=child;child=null;running.kill()}
  }
  return {
    watch(active){
      users=Math.max(0,users+(active?1:-1))
      if(users>0)start()
      else stop()
      return users
    },
    reset(){users=0;stop()},
    list(){
      if(process.platform!=='win32')return Promise.resolve([])
      return new Promise(resolve=>{
        execFile('powershell.exe',shellArgs(LIST),{windowsHide:true,maxBuffer:4*1024*1024,timeout:20000},(error,stdout)=>{
          if(error){resolve([]);return}
          try{
            const parsed=JSON.parse(String(stdout).trim()||'[]')
            resolve((Array.isArray(parsed)?parsed:[parsed]).map(annotate))
          }catch{resolve([])}
        })
      })
    },
    // Window capture by handle; "monitor" captures the whole monitor that shows the window
    // (needed for games in exclusive full screen, which window capture shows black).
    async source(target){
      const hwnd=String(target?.hwnd||'')
      if(!/^\d+$/.test(hwnd))throw Error('Invalid window.')
      if(target.monitor){
        const sources=await desktopCapturer.getSources({types:['screen'],thumbnailSize:{width:0,height:0}})
        let display=screen.getPrimaryDisplay()
        const rect=target.rect
        if(Array.isArray(rect)&&rect.length===4){
          const physical={x:rect[0],y:rect[1],width:Math.max(1,rect[2]-rect[0]),height:Math.max(1,rect[3]-rect[1])}
          const dip=process.platform==='win32'?screen.screenToDipRect(null,physical):physical
          display=screen.getDisplayNearestPoint({x:Math.round(dip.x+dip.width/2),y:Math.round(dip.y+dip.height/2)})
        }
        const match=sources.find(source=>String(source.display_id)===String(display.id))||sources[0]
        if(!match)throw Error('No monitor can be captured.')
        return match.id
      }
      const sources=await desktopCapturer.getSources({types:['window'],thumbnailSize:{width:0,height:0}})
      const match=sources.find(source=>source.id.startsWith('window:'+hwnd+':'))
      // Some games are not listed while in full screen; the id format is stable, so use it directly.
      return match?.id||('window:'+hwnd+':0')
    }
  }
}
module.exports={createGameWatcher}
