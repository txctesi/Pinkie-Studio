// YouTube for Pinkie Studio: Data API search and two hidden embed players (one per deck).
// While a deck's song plays, its picture is shown in Studio's "YouTube Video" window or, when that is not
// on screen, in a floating window; it disappears when the song ends.
// Each player page is the official youtube.com embed; yt-preload.cjs takes its <video> audio into a
// Web Audio graph (so nothing plays on the PC directly) and sends it as PCM to the Studio mixer.
const {BrowserWindow, ipcMain, session, MessageChannelMain, screen} = require('electron')
const {join} = require('node:path')

const ID = /^[\w-]{11}$/
const SLOTS = new Set(['Deck A', 'Deck B'])
const text = (value, max = 200) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max)
const isoDuration = value => {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(value || ''))
  return m ? (((+m[1] || 0) * 24 + (+m[2] || 0)) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0)) * 1000 : 0
}

function createYouTube({send, settings, studio, log = () => {}}) {
  const players = new Map() // slot → {win, armed, big}
  const videos = new Map() // slot → {win, visible}
  const VIDEO_W = 640, VIDEO_H = 360
  const cache = new Map()
  let partitionReady = false

  function preparePartition() {
    if (partitionReady) return
    partitionReady = true
    const yt = session.fromPartition('persist:pinkie-youtube')
    yt.setPermissionRequestHandler((_contents, _permission, reply) => reply(false))
    yt.setPermissionCheckHandler(() => false)
    // This session only ever loads the YouTube embed for the hidden audio players. Its page CSP
    // would block the audio-thread tap (a blob: AudioWorklet module), so it is removed here only.
    yt.webRequest.onHeadersReceived((details, callback) => {
      const headers = {...details.responseHeaders}
      for (const name of Object.keys(headers)) if (/^content-security-policy(-report-only)?$/i.test(name)) delete headers[name]
      callback({responseHeaders: headers})
    })
  }

  function player(slot) {
    if (!SLOTS.has(slot)) throw Error('Invalid YouTube slot.')
    let entry = players.get(slot)
    if (entry && !entry.win.isDestroyed()) return entry
    preparePartition()
    const win = new BrowserWindow({show: false, width: VIDEO_W, height: VIDEO_H, useContentSize: true, webPreferences: {
      offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      partition: 'persist:pinkie-youtube', preload: join(__dirname, 'yt-preload.cjs'), autoplayPolicy: 'no-user-gesture-required'}})
    win.webContents.setWindowOpenHandler(() => ({action: 'deny'}))
    const allowed = url => /^https:\/\/(www\.)?youtube(-nocookie)?\.com\/embed\//.test(url)
    win.webContents.on('will-navigate', (event, url) => { if (!allowed(url)) event.preventDefault() })
    win.webContents.on('will-redirect', (event, url) => { if (!/^https:\/\/([\w-]+\.)*(youtube|google|ytimg|gstatic)\.com\//.test(url)) event.preventDefault() })
    // One steady state for the whole song: the player keeps its size (no quality switch mid-song)
    // and keeps painting (the page never flips between visible and hidden). Only the frame rate
    // changes: 1 frame per second while the picture is not shown, 30 while it is.
    win.webContents.setFrameRate(1)
    win.webContents.setBackgroundThrottling(false)
    entry = {win, armed: false}
    // Frames are sent on only while the picture is shown (sendFrame checks).
    win.webContents.on('paint', (_event, _dirty, image) => sendFrame(slot, image))
    win.on('closed', () => { if (players.get(slot) === entry) players.delete(slot); showVideo(slot, false) })
    players.set(slot, entry)
    return entry
  }
  // ---- floating video window (one per deck), shown only while that deck's YouTube song plays ----
  function videoWindow(slot) {
    let view = videos.get(slot)
    if (view && !view.win.isDestroyed()) return view
    const main = studio()
    const area = screen.getDisplayMatching(main && !main.isDestroyed() ? main.getBounds() : screen.getPrimaryDisplay().bounds).workArea
    const width = 400, height = 225, index = slot === 'Deck B' ? 1 : 0
    const win = new BrowserWindow({show: false, frame: false, alwaysOnTop: true, skipTaskbar: true, resizable: true,
      minimizable: false, maximizable: false, fullscreenable: false, width, height, minWidth: 356, minHeight: 200,
      x: area.x + area.width - width - 24 - index * (width + 16), y: area.y + area.height - height - 24,
      backgroundColor: '#000000', title: 'YouTube · ' + slot,
      webPreferences: {sandbox: true, contextIsolation: true, nodeIntegration: false, preload: join(__dirname, 'yt-video-preload.cjs')}})
    win.setAspectRatio(16 / 9)
    win.setAlwaysOnTop(true, 'floating')
    win.webContents.setWindowOpenHandler(() => ({action: 'deny'}))
    win.webContents.on('will-navigate', event => event.preventDefault())
    // Closing by hand only hides it; it comes back with the next YouTube song.
    win.on('close', event => { if (!quitting) { event.preventDefault(); win.hide(); const view = videos.get(slot); if (view) view.visible = false } })
    void win.loadFile(join(__dirname, 'yt-video.html'), {query: {slot}})
    view = {win, visible: false}
    win.on('closed', () => { if (videos.get(slot) === view) videos.delete(slot) })
    videos.set(slot, view)
    return view
  }
  let quitting = false
  // Where the picture goes: Studio's "YouTube Video" window when it is on any desktop (like a YouTube
  // tab in a browser). Studio minimised: nowhere else. Studio on screen and that window on no
  // desktop at all: the floating window, so a playing video is never hidden altogether.
  let embedded = false, watched = null
  const wanted = new Map() // slot → true while its YouTube song plays
  function studioShowing() {
    const main = studio()
    if (!main || main.isDestroyed()) return false
    if (watched !== main) {
      watched = main
      for (const name of ['minimize', 'restore', 'hide', 'show', 'maximize', 'unmaximize']) main.on(name, () => setImmediate(applyVideo))
    }
    return embedded
  }
  function studioMinimized() {
    const main = studio()
    return Boolean(main && !main.isDestroyed() && (!main.isVisible() || main.isMinimized()))
  }
  function applyVideo() {
    const inStudio = studioShowing(), floatAllowed = !inStudio && !studioMinimized()
    for (const slot of SLOTS) {
      const on = wanted.get(slot) === true
      const view = videos.get(slot)
      if (on && floatAllowed) {
        const target = videoWindow(slot)
        if (!target.visible) { target.visible = true; target.win.showInactive() }
      } else if (view && view.visible) {
        view.visible = false
        if (!view.win.isDestroyed()) { view.win.webContents.send('yt-frame-clear'); view.win.hide() }
      }
      const main = studio()
      if (main && !main.isDestroyed()) main.webContents.send('youtube-video', {slot, on: on && inStudio})
    }
  }
  function showVideo(slot, on) {
    const entry = players.get(slot)
    if (on && (!entry || entry.win.isDestroyed())) return
    if ((wanted.get(slot) === true) === on) return
    wanted.set(slot, on)
    if (entry && !entry.win.isDestroyed()) {
      const contents = entry.win.webContents
      contents.setFrameRate(on ? 30 : 1)
      if (on) contents.invalidate()
    }
    applyVideo()
  }
  function setEmbedded(on) { embedded = Boolean(on); applyVideo() }
  function sendFrame(slot, image) {
    if (wanted.get(slot) !== true) return
    if (studioShowing()) {
      const main = studio()
      main.webContents.send('youtube-frame', {slot, bytes: image.toJPEG(82)})
      return
    }
    const view = videos.get(slot)
    if (view && view.visible && !view.win.isDestroyed()) view.win.webContents.send('yt-frame', image.toJPEG(82))
  }

  const slotOf = contents => [...players].find(([, entry]) => !entry.win.isDestroyed() && entry.win.webContents === contents)?.[0]

  ipcMain.on('yt-pcm', (event, data) => {
    const slot = slotOf(event.sender)
    if (slot && data && data.byteLength <= 1 << 20) send('youtube-pcm', {slot, data})
  })
  ipcMain.on('yt-state', (event, state) => {
    const slot = slotOf(event.sender)
    if (!slot || typeof state !== 'object') return
    send('youtube-state', {slot, duration: Number(state.duration) || 0, currentTime: Number(state.currentTime) || 0,
      paused: state.paused !== false, ended: state.ended === true, ready: state.ready === true, ad: state.ad === true,
      error: text(state.error, 160), stalls: Number(state.stalls) || 0, recoveries: Number(state.recoveries) || 0})
    // The song is over (or failed): the floating video goes away.
    if (state.ended === true || (state.error && players.get(slot)?.armed)) { const entry = players.get(slot); if (entry) entry.armed = false; showVideo(slot, false) }
  })

  async function load(slot, videoId) {
    if (!ID.test(String(videoId))) throw Error('Invalid YouTube video.')
    const entry = player(slot), {win} = entry
    entry.armed = false
    showVideo(slot, false)
    const referrer = text(settings().embedReferrer, 200) || 'https://pinkie-studio.eu/'
    // The referrer identifies the embedding site; YouTube refuses embeds without one.
    await win.loadURL('https://www.youtube.com/embed/' + videoId + '?autoplay=1&controls=0&rel=0&playsinline=1&iv_load_policy=3&modestbranding=1&vq=medium',
      {httpReferrer: referrer})
    // Direct audio path: player page → Studio's audio thread, without any window's main thread.
    const target = studio()
    if (target && !target.isDestroyed() && !win.isDestroyed()) {
      const {port1, port2} = new MessageChannelMain()
      win.webContents.postMessage('yt-port', null, [port1])
      target.webContents.postMessage('youtube-port', {slot}, [port2])
    }
  }
  function command(slot, name, value) {
    const entry = players.get(slot)
    if (!entry || entry.win.isDestroyed()) return
    if (!['play', 'pause', 'seek', 'unload'].includes(name)) return
    if (name === 'unload') { entry.armed = false; showVideo(slot, false); entry.win.webContents.loadURL('about:blank').catch(() => {}); return }
    if (name === 'play') { entry.armed = true; showVideo(slot, true) }
    if (name === 'pause') { entry.armed = false; showVideo(slot, false) }
    entry.win.webContents.send('yt-cmd', {name, value: Number(value) || 0})
  }
  // How well a result matches the search: every searched word in it (accents ignored), few extra
  // words, and no live / remix / cover / karaoke… version unless it was searched for.
  const words = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/&/g, ' and ').split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 1 || /^\d$/.test(word))
  const VERSIONS = ['live', 'remix', 'cover', 'karaoke', 'instrumental', 'acoustic', 'sped', 'slowed', 'nightcore', '8d', 'reverb',
    'mashup', 'medley', 'tribute', 'edit', 'mix', 'concert', 'unplugged']
  function relevance(asked, title) {
    const have = words(title), wanted = [...new Set(asked)]
    const found = wanted.filter(word => have.some(item => item === word || (word.length >= 4 && item.startsWith(word)))).length
    return {coverage: wanted.length ? found / wanted.length : 0,
      version: VERSIONS.filter(tag => have.includes(tag) && !wanted.includes(tag)).length,
      extra: [...new Set(have)].filter(word => !wanted.includes(word)).length}
  }
  async function search(query) {
    const q = text(query, 120)
    if (q.length < 2) return []
    const key = text(settings().apiKey, 100)
    if (!key) throw Error('Add a YouTube Data API key in Settings → YouTube to search YouTube.')
    if (cache.has(q.toLowerCase())) return cache.get(q.toLowerCase())
    // Music category first: YouTube Music's catalogue lives there as "Artist - Topic" art tracks.
    const find = async music => {
      const url = new URL('https://www.googleapis.com/youtube/v3/search')
      const params = {part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '15', q, key}
      if (music) params.videoCategoryId = '10'
      url.search = new URLSearchParams(params).toString()
      const response = await fetch(url, {signal: AbortSignal.timeout(8000)})
      const json = await response.json().catch(() => ({}))
      if (!response.ok) throw Error('YouTube search failed' + (json?.error?.message ? ': ' + text(json.error.message, 160) : ' (HTTP ' + response.status + ').'))
      return (json.items || []).filter(item => ID.test(item?.id?.videoId || ''))
    }
    let items = await find(true)
    if (!items.length) items = await find(false)
    const durations = new Map(), restricted = new Set()
    if (items.length) {
      const detail = new URL('https://www.googleapis.com/youtube/v3/videos')
      detail.search = new URLSearchParams({part: 'contentDetails', id: items.map(item => item.id.videoId).join(','), key}).toString()
      const extra = await fetch(detail, {signal: AbortSignal.timeout(8000)}).then(r => r.ok ? r.json() : {}).catch(() => ({}))
      for (const video of extra.items || []) {
        durations.set(video.id, isoDuration(video.contentDetails?.duration))
        // Age-restricted videos never play in embedded players (even signed in).
        if (video.contentDetails?.contentRating?.ytRating === 'ytAgeRestricted') restricted.add(video.id)
      }
    }
    const unescape = value => value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    const results = items.map(item => {
      const channel = text(item.snippet?.channelTitle, 100), title = unescape(text(item.snippet?.title, 200))
      // Official audio = YouTube Music art track: "Artist - Topic" channel / "Provided to YouTube by …".
      const topic = / - Topic$/.test(channel)
      const official = topic || /^Provided to YouTube by /i.test(item.snippet?.description || '')
      const artist = topic ? channel.replace(/ - Topic$/, '') : ''
      return {videoId: item.id.videoId, title: artist && !title.toLowerCase().includes(artist.toLowerCase()) ? artist + ' - ' + title : title,
        channel, official, ageRestricted: restricted.has(item.id.videoId),
        rank: restricted.has(item.id.videoId) ? -1 : topic ? 2 : official ? 1 : 0, thumbnail: text(item.snippet?.thumbnails?.default?.url, 300), durationMs: durations.get(item.id.videoId) || 0}
    }).filter(item => item.durationMs === 0 || item.durationMs < 20 * 60 * 1000)
    // Best match first: every searched word, no unasked version, fewest extra words; then official
    // audio; then YouTube's order. Age-restricted videos (never playable) last.
    const asked = words(q)
    const scored = results.map((item, index) => ({item, index, score: relevance(asked, item.title)}))
    scored.sort((a, b) => (a.item.rank < 0) - (b.item.rank < 0) || b.score.coverage - a.score.coverage || a.score.version - b.score.version
      || a.score.extra - b.score.extra || b.item.rank - a.item.rank || a.index - b.index)
    results.splice(0, results.length, ...scored.map(entry => entry.item))
    cache.set(q.toLowerCase(), results)
    if (cache.size > 200) cache.delete(cache.keys().next().value)
    return results
  }

  // One-time sign-in in the players' cookie jar, so a Premium account applies to the hidden players.
  let signInWindow = null
  function signIn(parent) {
    if (signInWindow && !signInWindow.isDestroyed()) { signInWindow.focus(); return }
    preparePartition()
    signInWindow = new BrowserWindow({width: 520, height: 720, parent, title: 'Sign in to YouTube', autoHideMenuBar: true,
      webPreferences: {partition: 'persist:pinkie-youtube', sandbox: true, contextIsolation: true, nodeIntegration: false}})
    // Google refuses sign-in from browsers that announce themselves as embedded apps.
    signInWindow.webContents.setUserAgent(signInWindow.webContents.getUserAgent().replace(/ Electron\/\S+/, '').replace(/ pinkie-studio\/\S+/i, ''))
    signInWindow.webContents.setWindowOpenHandler(() => ({action: 'deny'}))
    signInWindow.loadURL('https://accounts.google.com/ServiceLogin?service=youtube&continue=' + encodeURIComponent('https://www.youtube.com/'))
    signInWindow.on('closed', () => { signInWindow = null; send('youtube-account', null) })
  }
  async function account() {
    const cookies = await session.fromPartition('persist:pinkie-youtube').cookies.get({domain: '.youtube.com'})
    return {signedIn: cookies.some(cookie => ['SAPISID', '__Secure-3PAPISID', 'LOGIN_INFO'].includes(cookie.name))}
  }
  async function signOut() {
    await session.fromPartition('persist:pinkie-youtube').clearStorageData({storages: ['cookies', 'localstorage', 'indexdb']})
  }

  function closeAll() {
    quitting = true
    for (const {win} of videos.values()) if (!win.isDestroyed()) win.destroy()
    if (signInWindow && !signInWindow.isDestroyed()) signInWindow.destroy()
    for (const {win} of players.values()) if (!win.isDestroyed()) win.destroy()
  }
  return {load, command, search, closeAll, signIn, account, signOut, setEmbedded}
}

module.exports = {createYouTube}
