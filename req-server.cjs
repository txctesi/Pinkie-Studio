// SAM Broadcaster compatible request endpoint: GET /req/?songID=<id>&host=<ip>
// Answers with SAM's XML so existing clients (pinkie.ro lib.php, the website) work unchanged.
const http = require('node:http')
const {isIP} = require('node:net')

const xmlEscape = value => String(value).replace(/[<>&'"]/g, c => ({'<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;'}[c]))
const plainIP = value => String(value || '').replace(/^::ffff:/i, '')

function reply(response, code, message, requestID = 0) {
  const body = '<?xml version="1.0" encoding="UTF-8"?>\n<REQUEST><application><apptype>Pinkie Studio</apptype></application>' +
    `<status><code>${code}</code><message>${xmlEscape(message)}</message><requestID>${code === 200 ? requestID : 0}</requestID></status></REQUEST>\n`
  response.writeHead(200, {'Content-Type': 'text/xml; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Connection': 'close'})
  response.end(body)
}

function allowedList(value) {
  return String(value || '').split(/[\s,;]+/).map(plainIP).filter(ip => isIP(ip))
}

function createRequestServer({accept, log = () => {}}) {
  let server = null, active = null, chain = Promise.resolve()

  async function stop() {
    const current = server
    server = null; active = null
    if (current) await new Promise(done => current.close(() => done()))
  }

  async function configure(settings = {}) {
    const port = Number(settings.reqPort)
    const allow = allowedList(settings.reqAllow)
    const enabled = settings.reqEnabled === true && Number.isInteger(port) && port > 0 && port < 65536 && allow.length > 0
    const key = enabled ? port + '|' + allow.join(',') : null
    if (key === active) return enabled ? 'listening' : 'disabled'
    await stop()
    if (!enabled) return 'disabled'
    const allowed = new Set(allow)
    const next = http.createServer((request, response) => {
      const remote = plainIP(request.socket.remoteAddress)
      if (!allowed.has(remote)) { response.writeHead(403, {'Connection': 'close'}); response.end(); return }
      let url
      try { url = new URL(request.url, 'http://studio.local') } catch { response.writeHead(400); response.end(); return }
      if (request.method !== 'GET' || !/^\/req\/?$/.test(url.pathname)) { response.writeHead(404, {'Connection': 'close'}); response.end(); return }
      const raw = url.searchParams.get('songID') || ''
      const songID = /^\d{1,10}$/.test(raw) ? Number(raw) : 0
      if (!Number.isSafeInteger(songID) || songID < 1) { reply(response, 400, 'Invalid song.'); return }
      const host = isIP(plainIP(url.searchParams.get('host'))) ? plainIP(url.searchParams.get('host')) : remote
      // One request at a time: the duplicate check and the insert must not interleave.
      chain = chain.catch(() => {}).then(async () => {
        try {
          const result = await accept(songID, host)
          reply(response, result.code, result.message, result.requestID)
          log(result.code === 200 ? 'request_accepted' : 'request_rejected_' + result.code)
        } catch {
          // A failure here is reported as unavailable; nothing was queued in Studio.
          reply(response, 503, 'Serviciul de cereri nu este disponibil.')
          log('request_backend_error')
        }
      })
    })
    next.requestTimeout = 10000; next.headersTimeout = 5000; next.maxHeadersCount = 30
    await new Promise((done, reject) => { next.once('error', reject); next.listen(port, '0.0.0.0', done) })
    server = next; active = key
    return 'listening'
  }

  return {configure, stop}
}

module.exports = {createRequestServer, allowedList}
