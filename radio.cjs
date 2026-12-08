// Radio streaming: SAM-style audio encoders (FFmpeg → Icecast 2) fed with the program mix as PCM,
// title updates, and listener statistics from Icecast 2 / Shoutcast 2 relays.
const {spawn, execFile} = require('node:child_process')
const {randomUUID} = require('node:crypto')

const FORMATS = {
  mp3: {codec: 'libmp3lame', muxer: 'mp3', type: 'audio/mpeg', label: 'MP3'},
  aac: {codec: 'aac', muxer: 'adts', type: 'audio/aac', label: 'AAC'},
  opus: {codec: 'libopus', muxer: 'ogg', type: 'audio/ogg', label: 'Opus'}
}
const PCM_RATE = 48000, PCM_CHANNELS = 2

const text = (value, max = 200) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max)
const port = value => { const n = Number(value); return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0 }

function cleanEncoder(raw = {}) {
  const format = FORMATS[raw.format] ? raw.format : 'mp3'
  const mount = '/' + text(raw.mount, 120).replace(/^\/+/, '').replace(/[^\w.\-\/]/g, '')
  return {
    id: /^[\w-]{8,64}$/.test(raw.id || '') ? raw.id : randomUUID(),
    name: text(raw.name, 60) || 'Encoder',
    format,
    bitrate: [32, 48, 64, 96, 128, 160, 192, 256, 320].includes(Number(raw.bitrate)) ? Number(raw.bitrate) : 128,
    sampleRate: [22050, 32000, 44100, 48000].includes(Number(raw.sampleRate)) ? Number(raw.sampleRate) : (format === 'opus' ? 48000 : 44100),
    channels: Number(raw.channels) === 1 ? 1 : 2,
    host: text(raw.host, 200).replace(/[\s\/@:]/g, ''),
    port: port(raw.port) || 8000,
    mount: mount === '/' ? '/stream' : mount,
    user: text(raw.user, 60).replace(/[\s:@\/]/g, '') || 'source',
    password: String(raw.password ?? '').slice(0, 200),
    stationName: text(raw.stationName, 120),
    genre: text(raw.genre, 80),
    url: text(raw.url, 200),
    description: text(raw.description, 200),
    public: raw.public === true,
    autoStart: raw.autoStart === true
  }
}

function cleanRelay(raw = {}) {
  let url = ''
  try { const u = new URL(text(raw.url, 300)); if (['http:', 'https:'].includes(u.protocol)) url = u.href } catch {}
  return {
    id: /^[\w-]{8,64}$/.test(raw.id || '') ? raw.id : randomUUID(),
    type: ['icecast2', 'shoutcast2'].includes(raw.type) ? raw.type : 'icecast2',
    url,
    mount: text(raw.mount, 120),
    enabled: raw.enabled !== false
  }
}

function createRadio({ffmpeg, send, log = () => {}}) {
  const running = new Map()   // encoder id → {child, startedAt, bytesIn, dropped, state, message}
  const relayState = new Map() // relay id → {listeners, peak, bitrate, format, server, status, at}
  const graph = []             // [{t, current, peak}]
  let encoders = [], relays = [], title = '', pollTimer = null

  function status() {
    return encoders.map(e => {
      const r = running.get(e.id)
      return {id: e.id, state: r?.state || 'idle', message: r?.message || '',
        startedAt: r?.startedAt || 0, seconds: r ? (Date.now() - r.startedAt) / 1000 : 0,
        bytesIn: r?.bytesIn || 0, bytesOut: r?.bytesOut || 0, dropped: r?.dropped || 0}
    })
  }
  const publish = () => send('radio-status', {encoders: status(), running: running.size})

  function configure(nextEncoders = [], nextRelays = []) {
    encoders = (Array.isArray(nextEncoders) ? nextEncoders : []).slice(0, 12).map(cleanEncoder)
    relays = (Array.isArray(nextRelays) ? nextRelays : []).slice(0, 12).map(cleanRelay)
    for (const id of running.keys()) if (!encoders.some(e => e.id === id)) stop(id)
    for (const id of relayState.keys()) if (!relays.some(r => r.id === id)) relayState.delete(id)
    clearInterval(pollTimer)
    pollTimer = relays.some(r => r.enabled && r.url) ? setInterval(() => void poll(), 30000) : null
    if (pollTimer) void poll()
    publish()
    return {encoders: encoders.map(({password, ...e}) => ({...e, hasPassword: Boolean(password)})), relays}
  }

  function codecs() {
    return new Promise(resolve => {
      execFile(ffmpeg(), ['-hide_banner', '-encoders'], {windowsHide: true, timeout: 8000}, (error, stdout) => {
        if (error) { resolve({available: false, formats: {}}); return }
        const formats = Object.fromEntries(Object.entries(FORMATS).map(([key, f]) => [key, new RegExp('\\s' + f.codec + '\\s').test(stdout)]))
        resolve({available: true, formats})
      })
    })
  }

  function start(id) {
    const e = encoders.find(item => item.id === id)
    if (!e) throw Error('Unknown encoder.')
    if (running.has(id)) return
    if (!e.host || !e.password) throw Error('Enter the server host and source password for ' + e.name + '.')
    const f = FORMATS[e.format]
    const target = 'icecast://' + encodeURIComponent(e.user) + ':' + encodeURIComponent(e.password) + '@' + e.host + ':' + e.port + e.mount
    const args = ['-hide_banner', '-loglevel', 'warning', '-nostats', '-progress', 'pipe:1', '-f', 's16le', '-ar', String(PCM_RATE), '-ac', String(PCM_CHANNELS), '-i', 'pipe:0', '-vn',
      '-c:a', f.codec, '-b:a', e.bitrate + 'k', '-ar', String(e.format === 'opus' ? 48000 : e.sampleRate), '-ac', String(e.channels),
      '-content_type', f.type, '-ice_public', e.public ? '1' : '0']
    for (const [flag, value] of [['-ice_name', e.stationName], ['-ice_genre', e.genre], ['-ice_url', e.url], ['-ice_description', e.description]]) if (value) args.push(flag, value)
    // Give up after 10 s without network progress, so a wrong host or port shows an error.
    args.push('-rw_timeout', '10000000', '-f', f.muxer, target)
    const child = spawn(ffmpeg(), args, {windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']})
    // "Encoding" only once FFmpeg has really written audio to the server (progress total_size > 0).
    const entry = {child, startedAt: Date.now(), bytesIn: 0, bytesOut: 0, dropped: 0, state: 'connecting', message: '', diagnostic: '', spawned: false}
    running.set(id, entry)
    const redact = value => value.split(e.password).join('***').split(encodeURIComponent(e.password)).join('***')
    child.stderr.on('data', data => { entry.diagnostic = redact((entry.diagnostic + data.toString()).slice(-3000)) })
    child.stdin.on('error', () => {})
    let progress = ''
    child.stdout.on('data', data => {
      progress = (progress + data.toString()).slice(-2000)
      const sizes = [...progress.matchAll(/total_size=(\d+)/g)]
      const size = sizes.length ? Number(sizes.at(-1)[1]) : 0
      if (size > entry.bytesOut) entry.bytesOut = size
      if (entry.state === 'connecting' && size > 0) {
        entry.state = 'encoding'
        entry.startedAt = Date.now()
        publish()
        if (title) void updateTitle(e, title)
      }
    })
    child.once('spawn', () => { entry.spawned = true; publish() })
    child.once('error', () => { entry.message = 'FFmpeg could not start.' })
    child.on('close', code => {
      if (running.get(id) !== entry) return
      running.delete(id)
      const last = entry.diagnostic.trim().split(/\r?\n/).pop() || ''
      send('radio-exit', {id, name: e.name, message: entry.stopping ? 'Stopped.' : (entry.message || last || 'Encoder stopped (code ' + code + ').')})
      publish()
    })
    publish()
  }

  function stop(id) {
    const entry = running.get(id)
    if (!entry) return
    entry.stopping = true
    entry.child.stdin.end()
    const timer = setTimeout(() => entry.child.kill(), 3000)
    entry.child.once('close', () => clearTimeout(timer))
  }
  const stopAll = () => { for (const id of [...running.keys()]) stop(id) }

  // Program mix as interleaved 16-bit stereo PCM at 48 kHz, shared by every running encoder.
  function pcm(data) {
    if (!running.size) return
    const buffer = Buffer.from(data)
    for (const entry of running.values()) {
      if (!entry.spawned) continue
      // A stalled connection must not grow memory without bound: drop audio past ~4 s of backlog.
      if (entry.child.stdin.writableLength > PCM_RATE * PCM_CHANNELS * 2 * 4) { entry.dropped += buffer.length; continue }
      entry.bytesIn += buffer.length
      entry.child.stdin.write(buffer)
    }
  }

  async function updateTitle(e, song) {
    try {
      const url = new URL('http://' + e.host + ':' + e.port + '/admin/metadata')
      url.search = new URLSearchParams({mount: e.mount, mode: 'updinfo', song, charset: 'UTF-8'}).toString()
      const auth = Buffer.from(e.user + ':' + e.password).toString('base64')
      const response = await fetch(url, {headers: {Authorization: 'Basic ' + auth}, signal: AbortSignal.timeout(5000)})
      if (!response.ok) log('Title update for ' + e.name + ' failed: HTTP ' + response.status)
    } catch { log('Title update for ' + e.name + ' failed.') }
  }
  function nowPlaying(song) {
    title = text(song, 250)
    if (!title) return
    for (const e of encoders) if (running.get(e.id)?.state === 'encoding' && e.format !== 'opus') void updateTitle(e, title)
  }

  async function pollRelay(relay) {
    const state = {listeners: 0, peak: 0, bitrate: '', format: '', server: relay.type === 'shoutcast2' ? 'Shoutcast2' : 'Icecast2', status: 'Inactive', at: Date.now(), details: relay.url}
    try {
      if (relay.type === 'icecast2') {
        const base = new URL(relay.url)
        const response = await fetch(new URL('/status-json.xsl', base), {signal: AbortSignal.timeout(6000)})
        if (!response.ok) throw Error('HTTP ' + response.status)
        const json = await response.json()
        let sources = json?.icestats?.source ?? []
        if (!Array.isArray(sources)) sources = [sources]
        const mount = relay.mount || base.pathname
        const source = sources.find(s => mount && mount !== '/' && String(s.listenurl || '').endsWith(mount)) || (sources.length === 1 ? sources[0] : null)
        if (!source) { state.status = 'Inactive (Waiting…)'; return state }
        Object.assign(state, {listeners: Number(source.listeners) || 0, peak: Number(source.listener_peak) || 0,
          bitrate: source.bitrate ? source.bitrate + ' kbps' : (source['ice-bitrate'] ? source['ice-bitrate'] + ' kbps' : ''),
          format: text(source.server_type || '', 40).replace(/^audio\//, '').toUpperCase(), status: 'Active', details: text(source.listenurl || relay.url, 300)})
      } else {
        const url = new URL('/statistics', relay.url)
        url.search = 'json=1'
        const response = await fetch(url, {signal: AbortSignal.timeout(6000)})
        if (!response.ok) throw Error('HTTP ' + response.status)
        const json = await response.json()
        const stream = Array.isArray(json?.streams) ? (json.streams.find(s => relay.mount && s.streampath === relay.mount) || json.streams[0]) : json
        Object.assign(state, {listeners: Number(stream?.currentlisteners) || 0, peak: Number(stream?.peaklisteners) || 0,
          bitrate: stream?.bitrate ? stream.bitrate + ' kbps' : '', format: text(stream?.content || '', 40).replace(/^audio\//, '').toUpperCase(),
          status: Number(stream?.streamstatus) === 1 ? 'Active' : 'Inactive (Waiting…)'})
      }
    } catch (error) { state.status = 'Unreachable'; state.error = text(error.message, 120) }
    return state
  }
  async function poll() {
    const active = relays.filter(r => r.enabled && r.url)
    const results = await Promise.all(active.map(pollRelay))
    active.forEach((relay, index) => relayState.set(relay.id, results[index]))
    const current = results.reduce((sum, r) => sum + r.listeners, 0)
    const peak = results.reduce((sum, r) => sum + r.peak, 0)
    graph.push({t: Date.now(), current, peak})
    while (graph.length > 2880) graph.shift() // 24 h at one point every 30 s
    send('radio-stats', stats())
  }
  function stats() {
    const list = relays.map(r => ({...r, ...(relayState.get(r.id) || {status: r.enabled ? 'Waiting…' : 'Disabled', listeners: 0, peak: 0})}))
    const current = list.reduce((sum, r) => sum + (r.listeners || 0), 0)
    return {relays: list, current, peak: Math.max(0, ...graph.map(p => p.peak), list.reduce((sum, r) => sum + (r.peak || 0), 0)), graph: graph.slice(-720)}
  }

  return {configure, codecs, start, stop, stopAll, pcm, nowPlaying, status, stats, refresh: () => poll(), get encoders() { return encoders }}
}

module.exports = {createRadio, cleanEncoder, cleanRelay, FORMATS, PCM_RATE, PCM_CHANNELS}
