// Runs in the hidden YouTube embed page (isolated world). Takes the <video> element's audio into a
// Web Audio graph that is not connected to the speakers and sends it to Pinkie Studio as
// interleaved stereo Float32 PCM at 48 kHz, only after Studio says "play".
// The audio is tapped by an AudioWorklet (audio thread, real-time priority) that posts straight to
// a MessagePort into Studio's audio thread, so YouTube's busy page thread cannot cause gaps.
// Loading: the embed autoplays silently; a pre-roll ad (if any) runs out unheard; when the song
// itself starts, it is paused at 0:00 and reported ready ("cued").
const {ipcRenderer} = require('electron')

const TAP = `class PinkieTap extends AudioWorkletProcessor {
  constructor() {
    super(); this.out = null; this.on = false; this.size = 4096 * 2; this.buf = new Float32Array(this.size); this.n = 0
    this.port.onmessage = ({data}) => { if (data && data.port) this.out = data.port; if (data && 'on' in data) { this.on = data.on; if (!this.on) this.n = 0 } }
  }
  process(inputs) {
    const input = inputs[0], left = input && input[0]
    if (!left || !this.on || !this.out) return true
    const right = input[1] || left
    for (let i = 0; i < left.length; i++) {
      this.buf[this.n++] = left[i]; this.buf[this.n++] = right[i]
      if (this.n === this.size) { this.out.postMessage(this.buf, [this.buf.buffer]); this.buf = new Float32Array(this.size); this.n = 0 }
    }
    return true
  }
}
registerProcessor('pinkie-tap', PinkieTap)`

let context = null, tap = null, tapReady = null, processor = null, armed = false, cued = false, port = null, flowing = false
// Watchdog while a song plays (armed): a pause Studio did not ask for, or a stall, is undone.
let pausedSince = 0, stuckSince = 0, lastTime = -1, stalls = 0, recoveries = 0, waitingNow = false
const hooked = new WeakSet()
const video = () => document.querySelector('video')
const player = () => document.getElementById('movie_player')
const adShowing = () => Boolean(player()?.classList.contains('ad-showing'))
const shouldFlow = () => { const v = video(); return Boolean(armed && v && !v.paused && !adShowing()) }

// Video quality: 360p at most. Only the sound matters and the picture is small; left alone, YouTube
// sometimes starts in 4K and stalls for long seconds (the song stops at the start).
// The preference is stored where YouTube reads it, and the player is held to it from the page itself.
try {
  const now = Date.now()
  localStorage.setItem('yt-player-quality', JSON.stringify({data: 'medium', expiration: now + 30 * 86400000, creation: now}))
} catch {}
function holdQuality() {
  const code = `(() => {
    const allowed = new Set(['medium', 'small', 'tiny', 'auto', 'unknown', ''])
    const apply = () => {
      const p = document.getElementById('movie_player')
      if (!p || typeof p.setPlaybackQualityRange !== 'function') return
      try { if (!allowed.has(String(p.getPlaybackQuality?.() || ''))) { p.setPlaybackQualityRange('medium', 'medium'); p.setPlaybackQuality?.('medium') } } catch {}
    }
    setInterval(apply, 1000)
    document.addEventListener('playing', apply, true)
    document.addEventListener('loadedmetadata', apply, true)
  })()`
  try {
    const script = document.createElement('script')
    script.textContent = code
    ;(document.head || document.documentElement).append(script)
    script.remove()
  } catch {}
}
if (document.documentElement) holdQuality()
else document.addEventListener('DOMContentLoaded', holdQuality, {once: true})

// Studio sends a direct MessagePort for the audio after each load.
ipcRenderer.on('yt-port', event => {
  port = event.ports[0] || null
  if (port && tap) tap.port.postMessage({port}, [port])
})
function setFlow() {
  const next = shouldFlow()
  if (next === flowing) return
  flowing = next
  tap?.port.postMessage({on: next})
}
function startTap() {
  tapReady ??= (async () => {
    const url = URL.createObjectURL(new Blob([TAP], {type: 'text/javascript'}))
    await context.audioWorklet.addModule(url)
    tap = new AudioWorkletNode(context, 'pinkie-tap', {numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: 'explicit'})
    const silent = context.createGain()
    silent.gain.value = 0
    tap.connect(silent).connect(context.destination) // pulls the graph; nothing is heard
    if (port) tap.port.postMessage({port}, [port])
    tap.port.postMessage({on: flowing})
  })().catch(() => { tap = null; fallback() })
  return tapReady
}
// Fallback when the worklet cannot load: the older ScriptProcessor tap (main thread).
function fallback() {
  if (processor) return
  processor = context.createScriptProcessor(4096, 2, 2)
  processor.onaudioprocess = event => {
    if (!shouldFlow()) return
    const left = event.inputBuffer.getChannelData(0), right = event.inputBuffer.getChannelData(1)
    const out = new Float32Array(left.length * 2)
    for (let i = 0; i < left.length; i++) { out[i * 2] = left[i]; out[i * 2 + 1] = right[i] }
    if (port) port.postMessage(out, [out.buffer]); else ipcRenderer.send('yt-pcm', out)
  }
  processor.connect(context.destination)
  for (const v of document.querySelectorAll('video')) if (v.__pinkieSource) v.__pinkieSource.connect(processor)
}

function hook(v) {
  if (hooked.has(v)) return
  hooked.add(v)
  context ??= new AudioContext({sampleRate: 48000, latencyHint: 'playback'})
  const source = context.createMediaElementSource(v) // from now on the element is silent on the PC
  v.__pinkieSource = source
  void startTap().then(() => { if (tap) source.connect(tap) })
  if (processor) source.connect(processor)
  void context.resume()
  v.addEventListener('playing', () => {
    // First start of the song itself while not armed: stop at 0:00 and wait for Studio.
    if (!armed && !adShowing()) { v.pause(); try { v.currentTime = 0 } catch {} cued = true; report() }
    setFlow()
  })
  for (const name of ['pause', 'waiting', 'ended', 'seeking']) v.addEventListener(name, setFlow)
  v.addEventListener('waiting', () => { if (armed && !v.seeking) { stalls++; waitingNow = true } })
  for (const name of ['playing', 'canplay']) v.addEventListener(name, () => { waitingNow = false })
}
function report() {
  const v = video()
  const error = (document.querySelector('.ytp-error-content-wrap-reason')?.textContent || document.querySelector('.ytp-error')?.textContent || '').trim()
  ipcRenderer.send('yt-state', v ? {
    ready: (cued || armed) && v.readyState >= 1 && !adShowing(),
    duration: Number.isFinite(v.duration) && !adShowing() ? v.duration : 0,
    currentTime: adShowing() ? 0 : v.currentTime,
    paused: !armed || v.paused || adShowing(), ended: armed && v.ended, ad: adShowing(), error,
    stalls, recoveries, buffering: armed && waitingNow
  } : {ready: false, duration: 0, currentTime: 0, paused: true, ended: false, ad: false, error, stalls, recoveries, buffering: false})
}
new MutationObserver(() => { const v = video(); if (v) { try { hook(v) } catch {} } })
  .observe(document, {childList: true, subtree: true})
setInterval(() => {
  const v = video()
  if (v) {
    try { hook(v) } catch {}
    // Safety net if the 'playing' event was missed: never let the song run before Studio says play.
    if (!armed && !v.paused && !adShowing()) { v.pause(); try { v.currentTime = 0 } catch {} cued = true }
    watch(v)
  }
  setFlow()
  report()
}, 250)

// Paused for more than 1.5 s without Studio asking (YouTube paused it): play again.
// Not moving for 5 s while "playing" (a stall that does not recover): nudge the position to reload.
function watch(v) {
  const now = Date.now()
  if (!armed || v.ended || adShowing() || v.seeking) { pausedSince = 0; stuckSince = 0; lastTime = v.currentTime; return }
  if (v.paused) {
    pausedSince ||= now
    if (now - pausedSince > 1500) {
      pausedSince = now
      recoveries++
      v.play().catch(() => { (document.querySelector('.ytp-play-button') || player())?.click() })
    }
  } else pausedSince = 0
  if (!v.paused && Math.abs(v.currentTime - lastTime) < 0.01) {
    stuckSince ||= now
    if (now - stuckSince > 5000) {
      stuckSince = now
      recoveries++
      try { v.currentTime = Math.max(0, v.currentTime - 0.1) } catch {}
    }
  } else stuckSince = 0
  lastTime = v.currentTime
}

async function start() {
  pausedSince = 0; stuckSince = 0
  armed = true
  try { await context?.resume() } catch {}
  // Try the element first, then YouTube's own play buttons; check that it really runs.
  for (let attempt = 0; attempt < 4 && armed; attempt++) {
    const v = video()
    if (adShowing()) return // an ad runs first; YouTube continues to the song by itself
    if (v && v.readyState >= 1 && attempt % 2 === 0) { try { await v.play() } catch {} }
    else {
      const button = document.querySelector('.ytp-large-play-button') || document.querySelector('.ytp-play-button')
      if (button) button.click(); else player()?.click()
    }
    await new Promise(resolve => setTimeout(resolve, 700))
    const now = video()
    if (now && !now.paused) { setFlow(); return }
  }
}
ipcRenderer.on('yt-cmd', (_event, {name, value}) => {
  const v = video()
  if (name === 'play') void start()
  if (name === 'pause') { armed = false; v?.pause(); setFlow() }
  if (name === 'seek' && v) v.currentTime = Math.max(0, value)
})
