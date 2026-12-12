const mysql = require('mysql2/promise')

function connectionOptions(settings) {
  const {host, port = 3306, user, password = '', database = 'samdb'} = settings || {}
  if (!host || !user) throw Error('Enter the SAM Broadcaster host and username.')
  return {host, port: Number(port || 3306), user, password, database: database || 'samdb',
    connectTimeout: 5000, charset: 'UTF8MB4_UNICODE_CI'}
}

async function useCatalog(settings, operation, extra = []) {
  const connection = await mysql.createConnection(connectionOptions(settings))
  try {
    const [columns] = await connection.execute(
      {sql: `SELECT TABLE_NAME, COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'songlist'`, timeout: 5000}
    )
    const tables = new Map()
    for (const {TABLE_NAME, COLUMN_NAME} of columns) {
      if (!tables.has(TABLE_NAME)) tables.set(TABLE_NAME, new Map())
      tables.get(TABLE_NAME).set(COLUMN_NAME.toLowerCase(), COLUMN_NAME)
    }
    if (tables.size !== 1) throw Error('Expected one visible songlist table. Check the database and SELECT permission.')
    const [[table, names]] = tables
    const required = ['artist', 'title', 'filename', ...extra]
    const missing = required.filter(name => !names.has(name))
    if (missing.length) throw Error('Missing SAM database columns: ' + missing.join(', ') + '.')
    const field = name => mysql.escapeId(names.get(name))
    return await operation(connection, mysql.escapeId(table), field)
  } finally {
    connection.destroy()
  }
}

// Standard SAM Broadcaster schema (songlist, requestlist, historylist).
async function useDb(settings, operation) {
  const connection = await mysql.createConnection(connectionOptions(settings))
  try { return await operation(connection) } finally { connection.destroy() }
}

const label = ({artist, title, path}) => [artist, title].filter(Boolean).join(' · ') || path
const track = row => ({id: Number(row.id), name: label(row), path: row.path, durationMs: Number(row.durationMs) || 0,
  songtype: row.songtype || 'S', artist: row.artist || '', title: row.title || ''})
const minutes = (value, fallback) => {
  const n = Number(value)
  return Number.isInteger(n) && n >= 0 && n <= 1440 ? n : fallback
}

async function test(settings) {
  return useCatalog(settings, async (connection, table, field) => {
    await connection.execute({sql: `SELECT ${field('artist')}, ${field('title')}, ${field('filename')} FROM ${table} LIMIT 1`, timeout: 5000})
    return 'Connection successful. The SAM library is available.'
  })
}

async function catalog(settings) {
  return useDb(settings, async connection => {
    const [rows] = await connection.execute({
      sql: `SELECT ID AS id, artist, title, filename AS path, duration AS durationMs, songtype
        FROM songlist WHERE filename <> '' AND status = 0
        ORDER BY artist, title, filename`, timeout: 10000})
    return rows.map(track)
  })
}

// Library views by SAM song type (S music, I station IDs, X sound FX, …).
async function types(settings) {
  return useDb(settings, async connection => {
    const [rows] = await connection.execute({
      sql: `SELECT songtype, COUNT(*) AS n FROM songlist WHERE filename <> '' AND status = 0 GROUP BY songtype ORDER BY songtype`, timeout: 5000})
    return rows.map(row => ({type: String(row.songtype || '?'), count: Number(row.n) || 0}))
  })
}

// SAM category tree (category) with song counts (categorylist).
async function categories(settings) {
  return useDb(settings, async connection => {
    const [rows] = await connection.execute({
      sql: `SELECT c.ID AS id, c.name, c.parentID AS parentId, c.levelindex AS level, c.itemindex AS position,
          COUNT(s.ID) AS songs
        FROM category c LEFT JOIN categorylist l ON l.categoryID = c.ID
          LEFT JOIN songlist s ON s.ID = l.songID AND s.status = 0 AND s.filename <> ''
        GROUP BY c.ID, c.name, c.parentID, c.levelindex, c.itemindex`, timeout: 10000})
    const items = rows.map(row => ({id: Number(row.id), name: row.name || ('Category ' + row.id), parentId: Number(row.parentId) || 0,
      position: Number(row.position) || 0, songs: Number(row.songs) || 0}))
    // Depth-first order, like SAM's library tree.
    const byParent = new Map()
    for (const item of items) {
      if (!byParent.has(item.parentId)) byParent.set(item.parentId, [])
      byParent.get(item.parentId).push(item)
    }
    const ids = new Set(items.map(item => item.id)), ordered = [], seen = new Set()
    const walk = (parentId, depth) => {
      for (const item of (byParent.get(parentId) || []).sort((a, b) => a.name.localeCompare(b.name, 'ro'))) {
        if (seen.has(item.id)) continue
        seen.add(item.id); ordered.push({...item, depth}); walk(item.id, depth + 1)
      }
    }
    walk(0, 0)
    for (const item of items) if (!seen.has(item.id) && !ids.has(item.parentId)) { seen.add(item.id); ordered.push({...item, depth: 0}); walk(item.id, 1) }
    return ordered
  })
}

async function categorySongs(settings, categoryID) {
  return useDb(settings, async connection => {
    const [rows] = await connection.execute({
      sql: `SELECT s.ID AS id, s.artist, s.title, s.filename AS path, s.duration AS durationMs, s.songtype
        FROM categorylist l JOIN songlist s ON s.ID = l.songID
        WHERE l.categoryID = ? AND s.filename <> '' AND s.status = 0
        GROUP BY s.ID, s.artist, s.title, s.filename, s.duration, s.songtype
        ORDER BY s.artist, s.title, s.filename`, timeout: 10000}, [categoryID])
    return rows.map(track)
  })
}

// Played items, newest first, with the requester name SAM keeps in requestlist.
async function history(settings, limit = 100) {
  const count = Math.max(1, Math.min(500, Number(limit) || 100))
  return useDb(settings, async connection => {
    const [rows] = await connection.query({
      sql: `SELECT h.ID AS historyId, h.songID AS id, h.date_played AS playedAt, h.artist, h.title, h.filename AS path,
          h.duration AS durationMs, h.songtype, h.requestID AS requestID, r.name AS requester
        FROM historylist h LEFT JOIN requestlist r ON h.requestID > 0 AND r.ID = h.requestID
        WHERE h.date_played > NOW() - INTERVAL 1 DAY
        ORDER BY h.date_played DESC, h.ID DESC LIMIT ${count}`, timeout: 5000})
    return rows.map(row => ({...track(row), historyId: Number(row.historyId),
      playedAt: row.playedAt instanceof Date ? row.playedAt.toISOString() : String(row.playedAt || ''),
      requestID: Number(row.requestID) || 0, requester: row.requester || ''}))
  })
}

// Weighted random rotation that keeps SAM's artist/title separation columns.
async function rotation(settings, exclude = [], categoryID = 0) {
  const artist = minutes(settings?.artistMinutes, 45), title = minutes(settings?.titleMinutes, 120)
  const ids = (Array.isArray(exclude) ? exclude : []).filter(id => Number.isSafeInteger(id) && id > 0).slice(0, 200)
  const category = Number.isSafeInteger(categoryID) && categoryID > 0 ? categoryID : 0
  const skip = (ids.length ? ` AND ID NOT IN (${ids.map(() => '?').join(',')})` : '') +
    (category ? ' AND ID IN (SELECT songID FROM categorylist WHERE categoryID = ?)' : '')
  // Order: the songs played least in the last 30 days (historylist), relative to their SAM weight:
  // score = (plays + 1) × 50 / weight. Weight 50 (SAM's default) counts as is; a Power Hit (weight 100)
  // may play twice as often; a low weight rarely. A small random part mixes near-equal scores, so the
  // order is not the same every evening. The separation rules (artist, title) still come first.
  return useDb(settings, async connection => {
    const pick = async rules => {
      const [rows] = await connection.execute({
        sql: `SELECT s.ID AS id, s.artist, s.title, s.filename AS path, s.duration AS durationMs, s.songtype
          FROM songlist s
          LEFT JOIN (SELECT songID, COUNT(*) AS plays FROM historylist
            WHERE date_played > NOW() - INTERVAL 30 DAY AND songID > 0 GROUP BY songID) h ON h.songID = s.ID
          WHERE s.filename <> '' AND s.songtype = 'S' AND s.status = 0${skip.replace(/\bID\b/g, 's.ID')}${rules}
          ORDER BY (COALESCE(h.plays, 0) + 1) * 50 / GREATEST(s.weight, 1) + RAND() * 0.6 LIMIT 20`, timeout: 5000},
        [...ids, ...(category ? [category] : []), ...(rules ? [title, artist, title] : [])])
      return rows.map(track)
    }
    const strict = await pick(` AND (s.date_played IS NULL OR s.date_played < NOW() - INTERVAL ? MINUTE)
      AND (s.date_artist_played IS NULL OR s.date_artist_played < NOW() - INTERVAL ? MINUTE)
      AND (s.date_title_played IS NULL OR s.date_title_played < NOW() - INTERVAL ? MINUTE)`)
    return strict.length ? strict : pick('')
  })
}

// SAM song types: I = Station ID, X = Sound FX (and J, P, A … when present).
async function byType(settings, type) {
  if (!/^[A-Z?]$/.test(String(type))) throw Error('Invalid SAM song type.')
  return useDb(settings, async connection => {
    const [rows] = await connection.execute({
      sql: `SELECT ID AS id, artist, title, filename AS path, duration AS durationMs, songtype FROM songlist
        WHERE filename <> '' AND status = 0 AND songtype = ? ORDER BY artist, title, ID LIMIT 200`, timeout: 5000}, [type])
    return rows.map(track)
  })
}

// Same checks SAM applies before accepting a listener request.
async function request(settings, songID, host) {
  return useDb(settings, async connection => {
    const [[song]] = await connection.execute({
      sql: `SELECT ID AS id, artist, title, filename AS path, duration AS durationMs, songtype,
        (date_played IS NOT NULL AND date_played > NOW() - INTERVAL ? MINUTE) AS recent
        FROM songlist WHERE ID = ? AND songtype = 'S' AND status = 0 AND filename <> '' LIMIT 1`, timeout: 5000},
      [minutes(settings?.titleMinutes, 120), songID])
    if (!song) return {code: 404, message: 'Piesa nu exista in biblioteca.'}
    if (Number(song.recent)) return {code: 610, message: 'Piesa a fost difuzata recent.'}
    const [[open]] = await connection.execute({
      sql: `SELECT COUNT(*) AS n FROM requestlist WHERE songID = ? AND status IN ('new','pending')
        AND t_stamp > NOW() - INTERVAL 1 DAY`, timeout: 5000}, [songID])
    if (Number(open.n)) return {code: 609, message: 'Piesa este deja in lista de cereri.'}
    const [result] = await connection.execute({
      sql: `INSERT INTO requestlist (songID, t_stamp, host, msg, name, code, status)
        VALUES (?, NOW(), ?, '', '', 200, 'pending')`, timeout: 5000}, [songID, String(host).slice(0, 255)])
    // The request row exists now: a failed counter update must not turn it into a refusal.
    await connection.execute({sql: 'UPDATE songlist SET last_requested = NOW() WHERE ID = ?', timeout: 5000}, [songID]).catch(() => {})
    return {code: 200, message: 'Request received!', requestID: result.insertId, track: {...track(song), requestID: result.insertId}}
  })
}

async function requestName(settings, requestID) {
  return useDb(settings, async connection => {
    const [[row]] = await connection.execute({sql: 'SELECT name FROM requestlist WHERE ID = ? LIMIT 1', timeout: 5000}, [requestID])
    return row?.name || ''
  })
}

async function requestStatus(settings, requestID, status) {
  if (!['ignored', 'pending'].includes(status)) throw Error('Invalid request status.')
  return useDb(settings, connection => connection.execute(
    {sql: `UPDATE requestlist SET status = ? WHERE ID = ? AND status IN ('new','pending')`, timeout: 5000}, [status, requestID]))
}

// Writes the play the way SAM does, so the website and the TikTok agent see it.
// Like SAM, plays are stamped with this PC's clock, not MySQL's NOW(): websites compare the start
// time with the listener's (correct) clock, so a server clock that runs slow must not matter.
function localNow() {
  const d = new Date(), p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

async function played(settings, songID, requestID = 0) {
  const now = localNow()
  return useDb(settings, async connection => {
    const [[song]] = await connection.execute({
      sql: 'SELECT artist, title, album FROM songlist WHERE ID = ? LIMIT 1', timeout: 5000}, [songID])
    if (!song) return false
    await connection.execute({
      sql: 'UPDATE songlist SET date_played = ?, count_played = count_played + 1 WHERE ID = ?', timeout: 5000}, [now, songID])
    await connection.execute({
      sql: `INSERT INTO historylist (songID, filename, date_played, duration, artist, title, album, albumyear, website,
          buycd, picture, label, pline, trackno, composer, ISRC, catalog, UPC, feeagency, songtype, requestID, overlay, songrights)
        SELECT ID, filename, ?, duration, artist, title, album, albumyear, website, buycd, picture, LEFT(label, 100), pline,
          trackno, composer, ISRC, catalog, UPC, feeagency, songtype, ?, overlay, songrights FROM songlist WHERE ID = ?`,
      timeout: 5000}, [now, requestID || 0, songID])
    if (song.artist) await connection.execute({sql: 'UPDATE songlist SET date_artist_played = ? WHERE artist = ?', timeout: 5000}, [now, song.artist])
    if (song.title) await connection.execute({sql: 'UPDATE songlist SET date_title_played = ? WHERE title = ?', timeout: 5000}, [now, song.title])
    if (song.album) await connection.execute({sql: 'UPDATE songlist SET date_album_played = ? WHERE album = ?', timeout: 5000}, [now, song.album])
    if (requestID) await connection.execute({
      sql: `UPDATE requestlist SET status = 'played' WHERE ID = ? AND songID = ?`, timeout: 5000}, [requestID, songID])
    return true
  })
}

// A play that is not in songlist (e.g. YouTube): history only, so the website still shows it.
async function playedExternal(settings, {artist = '', title = '', durationMs = 0, source = ''}) {
  return useDb(settings, async connection => {
    await connection.execute({
      sql: `INSERT INTO historylist (songID, filename, date_played, duration, artist, title, songtype, requestID)
        VALUES (0, ?, ?, ?, ?, ?, 'S', 0)`, timeout: 5000},
      [String(source).slice(0, 250), localNow(), Math.max(0, Math.round(Number(durationMs) || 0)), String(artist).slice(0, 255), String(title).slice(0, 255)])
    return true
  })
}

// Requests accepted earlier but never played (e.g. Studio was restarted).
async function pending(settings) {
  return useDb(settings, async connection => {
    const [rows] = await connection.execute({
      sql: `SELECT r.ID AS requestID, r.name AS requester, s.ID AS id, s.artist, s.title, s.filename AS path,
          s.duration AS durationMs, s.songtype
        FROM requestlist r JOIN songlist s ON s.ID = r.songID
        WHERE r.status = 'pending' AND r.t_stamp > NOW() - INTERVAL 6 HOUR AND s.status = 0 AND s.filename <> ''
        ORDER BY r.t_stamp, r.ID LIMIT 50`, timeout: 5000})
    return rows.map(row => ({...track(row), requestID: Number(row.requestID), requester: row.requester || ''}))
  })
}

// Listener requests for songs that are not in the library, written by the website into
// youtube_requests (pink-radio.ro → YouTube search → Request). New ones are handed over once
// (status 'queued'); at start-up, ones queued in the last 6 hours come back too.
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/
async function youtubeRequests(settings, startup = false) {
  return useDb(settings, async connection => {
    let rows
    try {
      [rows] = await connection.execute({
        sql: `SELECT id, video_id AS videoId, artist, title, duration_ms AS durationMs, requester FROM youtube_requests
          WHERE ${startup ? "(status = 'new' OR (status = 'queued' AND t_stamp > NOW() - INTERVAL 6 HOUR))" : "status = 'new'"}
          ORDER BY id LIMIT 20`, timeout: 5000})
    } catch (error) {
      if (error.code === 'ER_NO_SUCH_TABLE') return [] // the website feature is not installed
      throw error
    }
    const ids = rows.map(row => Number(row.id))
    if (ids.length) await connection.query({sql: `UPDATE youtube_requests SET status = 'queued' WHERE id IN (?) AND status = 'new'`, timeout: 5000}, [ids])
    return rows.filter(row => YOUTUBE_ID.test(String(row.videoId))).map(row => ({
      id: Number(row.id), videoId: String(row.videoId), durationMs: Number(row.durationMs) || 0, requester: String(row.requester || ''),
      name: [row.artist, row.title].filter(Boolean).join(' - ') || String(row.videoId)}))
  })
}
async function youtubeRequestStatus(settings, id, status) {
  if (!['played', 'ignored', 'new'].includes(status)) throw Error('Invalid request status.')
  return useDb(settings, connection => connection.execute(
    {sql: 'UPDATE youtube_requests SET status = ? WHERE id = ?', timeout: 5000}, [status, id]).catch(error => {
      if (error.code !== 'ER_NO_SUCH_TABLE') throw error
    }))
}



// ---- Library editing (Studio): categories, removal from the library, tags ----
const songId = value => {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw Error('This track is not in the SAM library.')
  return id
}
async function categoryAdd(settings, songID, categoryID) {
  const song = songId(songID), category = songId(categoryID)
  return useDb(settings, async connection => {
    const [exists] = await connection.execute({sql: 'SELECT ID FROM categorylist WHERE songID = ? AND categoryID = ? LIMIT 1', timeout: 5000}, [song, category])
    if (exists.length) return false
    const [[{next}]] = await connection.execute({sql: 'SELECT COALESCE(MAX(sortID), 0) + 1 AS next FROM categorylist WHERE categoryID = ?', timeout: 5000}, [category])
    await connection.execute({sql: 'INSERT INTO categorylist (songID, categoryID, sortID) VALUES (?, ?, ?)', timeout: 5000}, [song, category, Number(next) || 1])
    return true
  })
}
async function categoryRemove(settings, songID, categoryID) {
  const song = songId(songID), category = songId(categoryID)
  return useDb(settings, async connection => {
    const [result] = await connection.execute({sql: 'DELETE FROM categorylist WHERE songID = ? AND categoryID = ?', timeout: 5000}, [song, category])
    return result.affectedRows > 0
  })
}
// Removes the track from the SAM library (songlist, its categories and SAM's queue). The file stays on disk.
async function songDelete(settings, songID) {
  const song = songId(songID)
  return useDb(settings, async connection => {
    await connection.execute({sql: 'DELETE FROM categorylist WHERE songID = ?', timeout: 5000}, [song])
    try { await connection.execute({sql: 'DELETE FROM queuelist WHERE songID = ?', timeout: 5000}, [song]) } catch { /* no queuelist */ }
    const [result] = await connection.execute({sql: 'DELETE FROM songlist WHERE ID = ?', timeout: 5000}, [song])
    return result.affectedRows > 0
  })
}
const TAG_COLUMNS = ['artist', 'title', 'album', 'albumyear', 'genre', 'composer', 'label', 'comments']
async function songInfo(settings, songID) {
  const song = songId(songID)
  return useDb(settings, async connection => {
    const [rows] = await connection.execute({sql: 'SELECT * FROM songlist WHERE ID = ? LIMIT 1', timeout: 5000}, [song])
    if (!rows.length) throw Error('This track is no longer in the SAM library.')
    const row = Object.fromEntries(Object.entries(rows[0]).map(([key, value]) => [key.toLowerCase(), value]))
    const tags = {}
    for (const key of TAG_COLUMNS) if (key in row) tags[key] = row[key] == null ? '' : String(row[key])
    const stats = await playStats(connection, song)
    return {id: song, path: String(row.filename || ''), durationMs: Number(row.duration) || 0, bitrate: Number(row.bitrate) || 0,
      samplerate: Number(row.samplerate) || 0, songtype: String(row.songtype || 'S'), tags,
      weight: Number.isFinite(Number(row.weight)) ? Number(row.weight) : null, ...stats}
  })
}
// Plays in the last 30 days (what the rotation counts) and the last play, from historylist.
async function playStats(connection, song) {
  const [[row]] = await connection.execute({sql: `SELECT
      (SELECT COUNT(*) FROM historylist WHERE songID = ? AND date_played > NOW() - INTERVAL 30 DAY) AS plays,
      (SELECT MAX(date_played) FROM historylist WHERE songID = ?) AS lastPlayed`, timeout: 5000}, [song, song])
  const last = row?.lastPlayed ? new Date(row.lastPlayed) : null
  return {plays30: Number(row?.plays) || 0, lastPlayed: last && !Number.isNaN(last.getTime()) ? last.toISOString() : null}
}
// For the tooltip on a song: weight and plays only (one small query, cached by the window).
async function songStats(settings, songID) {
  const song = songId(songID)
  return useDb(settings, async connection => {
    const [rows] = await connection.execute({sql: 'SELECT weight FROM songlist WHERE ID = ? LIMIT 1', timeout: 5000}, [song])
    if (!rows.length) throw Error('This track is no longer in the SAM library.')
    return {weight: Number.isFinite(Number(rows[0].weight)) ? Number(rows[0].weight) : null, ...await playStats(connection, song)}
  })
}
async function songUpdate(settings, songID, tags) {
  const song = songId(songID)
  return useDb(settings, async connection => {
    const [rows] = await connection.execute({sql: 'SELECT * FROM songlist WHERE ID = ? LIMIT 1', timeout: 5000}, [song])
    if (!rows.length) throw Error('This track is no longer in the SAM library.')
    const columns = new Map(Object.keys(rows[0]).map(key => [key.toLowerCase(), key]))
    const sets = [], values = []
    for (const key of TAG_COLUMNS) {
      if (!(key in (tags || {})) || !columns.has(key)) continue
      let value = String(tags[key] ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, key === 'comments' ? 2000 : 255)
      if (key === 'albumyear') value = /^\d{4}$/.test(value) ? value : ''
      sets.push(mysql.escapeId(columns.get(key)) + ' = ?')
      values.push(key === 'albumyear' ? (value ? Number(value) : 0) : value)
    }
    // Weight (SAM: 0-100, 50 = normal, over 75 = Power Hit).
    if (tags && 'weight' in tags && columns.has('weight')) {
      const weight = Number(tags.weight)
      if (!Number.isFinite(weight) || weight < 0 || weight > 100) throw Error('Weight must be between 0 and 100.')
      sets.push(mysql.escapeId(columns.get('weight')) + ' = ?')
      values.push(Math.round(weight * 10) / 10)
    }
    if (!sets.length) return false
    await connection.execute({sql: 'UPDATE songlist SET ' + sets.join(', ') + ' WHERE ID = ?', timeout: 5000}, [...values, song])
    return true
  })
}

// Studio's queue for the website's "Coming Up". SAM songs also go to SAM's queuelist (songID + sortID, as SAM
// writes it), so anything that reads SAM keeps working. The whole queue, YouTube songs included (they have no
// songlist row), goes to studio_queue with its own artist/title; the website prefers it while it is fresh
// (updated_at, refreshed by Studio every few minutes). Each list is replaced at once.
let queueColumns = null, studioQueueReady = false
async function syncQueue(settings, items) {
  return useDb(settings, async connection => {
    if (!queueColumns) {
      const [columns] = await connection.query({sql: 'SHOW COLUMNS FROM queuelist', timeout: 5000})
      queueColumns = new Set(columns.map(column => column.Field))
    }
    if (!studioQueueReady) {
      await connection.query({sql: `CREATE TABLE IF NOT EXISTS studio_queue (
          position INT NOT NULL PRIMARY KEY, songID INT NOT NULL DEFAULT 0, requestID INT NOT NULL DEFAULT 0,
          requested TINYINT NOT NULL DEFAULT 0, source VARCHAR(16) NOT NULL DEFAULT 'sam',
          artist VARCHAR(255) NOT NULL DEFAULT '', title VARCHAR(255) NOT NULL DEFAULT '', duration INT NOT NULL DEFAULT 0,
          picture VARCHAR(255) NOT NULL DEFAULT '', requester VARCHAR(100) NOT NULL DEFAULT '',
          updated_at DATETIME NOT NULL) DEFAULT CHARSET=utf8mb4`, timeout: 5000})
      studioQueueReady = true
    }
    const withRequest = queueColumns.has('requestID')
    const sam = items.filter(item => item.songID > 0)
    await connection.beginTransaction()
    try {
      await connection.query({sql: 'DELETE FROM queuelist', timeout: 5000})
      for (const [index, item] of sam.entries()) {
        await connection.execute({
          sql: withRequest ? 'INSERT INTO queuelist (songID, sortID, requestID) VALUES (?, ?, ?)' : 'INSERT INTO queuelist (songID, sortID) VALUES (?, ?)',
          timeout: 5000}, withRequest ? [item.songID, index + 1, item.requestID || 0] : [item.songID, index + 1])
      }
      await connection.query({sql: 'DELETE FROM studio_queue', timeout: 5000})
      for (const [index, item] of items.entries()) {
        await connection.execute({
          sql: `INSERT INTO studio_queue (position, songID, requestID, requested, source, artist, title, duration, picture, requester, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`, timeout: 5000},
          [index + 1, item.songID, item.requestID || 0, item.requested ? 1 : 0, item.source, item.artist, item.title,
            item.durationMs, item.picture, item.requester])
      }
      await connection.commit()
    } catch (error) { await connection.rollback().catch(() => {}); throw error }
    return items.length
  })
}

module.exports = {songStats, syncQueue, categoryAdd, categoryRemove, songDelete, songInfo, songUpdate, youtubeRequests, youtubeRequestStatus, test, catalog, types, playedExternal, categories, categorySongs, history, rotation, byType, request, requestName, requestStatus, played, pending}
