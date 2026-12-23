import http from 'node:http'
import zlib from 'node:zlib'
import { DATA, HOST, MEDIA, PORT, VERSION, day, log } from './config.js'
import { closeDb, DEFAULTS, getSetting, q, setSetting } from './db.js'
import * as store from './store.js'
import * as catalog from './catalog.js'
import * as auth from './auth.js'
import { Bad } from './store.js'
import { changed, closeClients, libraryJson, rev, subscribe, touch } from './live.js'
import { merge, searchOnline } from './providers.js'
import { backup, enqueue, pending, refreshItem, start, stop } from './refresh.js'
import { readImage, saveImage } from './images.js'
import { isScanning, mediaFolders, scanFolders } from './scan.js'
import { calendarFile, deliver, KINDS } from './notify.js'
import { dismiss, suggest, suggestMix } from './suggest.js'
import { readPayload, scrobble } from './scrobble.js'
import * as imp from './importers.js'
import { buildId, serve } from './static.js'

// ---------- helpers ----------

async function body(req, limit = 2 * 1024 * 1024) {
  const parts = []
  let n = 0
  for await (const c of req) {
    if ((n += c.length) > limit) throw new Bad('That is too large', 413)
    parts.push(c)
  }
  return Buffer.concat(parts)
}
async function json(req) {
  const b = await body(req)
  if (!b.length) return {}
  try {
    const v = JSON.parse(b)
    if (v && typeof v === 'object') return v
  } catch {}
  throw new Bad('Expected JSON')
}
function reply(req, res, data, code = 200) {
  let out = Buffer.from(JSON.stringify(data ?? { ok: true }))
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' }
  if (out.length > 1400 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    out = zlib.gzipSync(out, { level: 4 })
    headers['Content-Encoding'] = 'gzip'
  }
  headers['Content-Length'] = out.length
  res.writeHead(code, headers)
  res.end(out)
}

const publicSettings = () => {
  const s = {}
  for (const k in DEFAULTS) if (!['password', 'hookToken', 'feedToken'].includes(k)) s[k] = getSetting(k)
  return { ...s, hasPassword: auth.locked(), lastBackup: getSetting('lastBackup') || null, lastScan: getSetting('lastScan') || null, notifyError: getSetting('notifyError') || null }
}

// The whole library travels once, compressed, and is then kept current by live updates.
let boot = { key: null }
function sendBoot(req, res) {
  const key = `${rev()}-${day()}-${buildId()}${catalog.progress()}`
  const tag = `"${key}"`
  if (req.headers['if-none-match'] === tag) { res.writeHead(304, { ETag: tag, 'Cache-Control': 'private, no-cache' }); return res.end() }
  if (boot.key !== key) {
    const raw = Buffer.from(`{"items":${libraryJson()},${JSON.stringify({ rev: rev(), build: buildId(), version: VERSION, today: day(), settings: publicSettings(), lists: store.lists(), catalog: catalog.status(), pending: pending() }).slice(1)}`)
    boot = { key, raw }
  }
  const enc = String(req.headers['accept-encoding'] || '')
  let out = boot.raw
  const headers = { 'Content-Type': 'application/json; charset=utf-8', ETag: tag, 'Cache-Control': 'private, no-cache', Vary: 'Accept-Encoding' }
  if (/\bbr\b/.test(enc)) {
    out = boot.br ??= zlib.brotliCompressSync(boot.raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: boot.raw.length } })
    headers['Content-Encoding'] = 'br'
  } else if (/\bgzip\b/.test(enc)) { out = boot.gz ??= zlib.gzipSync(boot.raw, { level: 5 }); headers['Content-Encoding'] = 'gzip' }
  headers['Content-Length'] = out.length
  res.writeHead(200, headers)
  res.end(out)
}

const SENT = Symbol('sent')

// ---------- routes ----------

const routes = []
const on = (method, pattern, fn, open = false) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:id/g, '(\\d+)').replace(/:word/g, '([\\w-]+)').replace('.ics', '\\.ics') + '$'), fn, open })
const id = s => Number(s)

on('GET', '/api/health', () => { q('SELECT 1').get(); return { ok: true, version: VERSION } }, true)
on('GET', '/api/auth', req => ({ locked: auth.locked(), signedIn: auth.signedIn(req) }), true)
on('POST', '/api/login', async (req, res) => { await auth.login(req, res, (await json(req)).password) }, true)
on('POST', '/api/logout', (req, res) => auth.logout(req, res))
on('POST', '/api/password', async (req, res) => { await auth.setPassword(req, res, await json(req)); changed('settings') })

on('GET', '/api/boot', (req, res) => { sendBoot(req, res); return SENT })
on('GET', '/api/live', (req, res) => { subscribe(req, res, { pending: pending() }); return SENT })
on('GET', '/api/rev', () => ({ rev: rev() }))

on('GET', '/api/search', (req, res, [], p) => {
  const term = (p.get('q') || '').trim().slice(0, 200)
  if (term.length < 2) return { results: [] }
  const type = store.TYPES.includes(p.get('type')) ? p.get('type') : null
  return { results: merge(catalog.searchOffline(term, type), term).slice(0, 24) }
})
on('GET', '/api/search/online', async (req, res, [], p) => {
  const term = (p.get('q') || '').trim().slice(0, 200)
  if (term.length < 2 || !getSetting('online')) return { results: [], errors: [], off: !getSetting('online') }
  const type = store.TYPES.includes(p.get('type')) ? p.get('type') : null
  const { results, errors } = await searchOnline(term, type ? [type] : undefined)
  return { results: results.slice(0, 40), errors }
})

on('POST', '/api/items', async req => {
  const b = await json(req)
  const { id, created } = store.addItem(b)
  const patch = {}
  for (const k of ['status', 'rating', 'favorite', 'tags', 'platform', 'review']) if (b[k] !== undefined && b[k] !== null) patch[k] = b[k]
  if (created && patch.status === 'done' && b.type !== 'show') {
    store.addLog(id, { kind: b.type === 'movie' ? 'watch' : 'finish', day: b.day, rating: b.rating })
    delete patch.status
  }
  if (created && Object.keys(patch).length) store.patchItem(id, patch)
  if (created) enqueue(id, { front: true })
  return { id, created }
})
on('GET', '/api/items/:id', (req, res, [i]) => store.detail(id(i)))
on('PATCH', '/api/items/:id', async (req, res, [i]) => { store.patchItem(id(i), await json(req)); return store.detail(id(i)) })
on('DELETE', '/api/items/:id', (req, res, [i]) => store.trashItem(id(i)))
on('POST', '/api/items/:id/restore', (req, res, [i]) => store.restoreItem(id(i)))
on('POST', '/api/items/:id/refresh', async (req, res, [i]) => {
  try { await refreshItem(id(i), { images: true }) } catch (e) { throw e.code ? e : new Bad(`Could not refresh: ${e.message}`, 502) }
  return store.detail(id(i))
})
on('PUT', '/api/items/:id/poster', async (req, res, [i]) => {
  const item = store.getItem(id(i))
  const name = await saveImage(await body(req, 12 * 1024 * 1024), 'p')
  if (!name) throw new Bad('Use a JPG, PNG, WebP, AVIF or GIF under 12 MB')
  q('UPDATE items SET poster = ?, locked = ? WHERE id = ?').run(name, JSON.stringify([...new Set([...item.locked, 'poster'])]), item.id)
  touch(item.id)
  return { poster: name }
})
// Both hand back how the title stood before, so that undo can restore it exactly.
on('POST', '/api/items/:id/logs', async (req, res, [i]) => { const b = await json(req), was = store.standing(id(i)); return { id: store.addLog(id(i), b), was } })
on('POST', '/api/items/:id/episodes', async (req, res, [i]) => { const b = await json(req), was = store.standing(id(i)); return { changed: store.watchEpisodes(id(i), b.ids, b), was } })
on('POST', '/api/items/:id/match', async (req, res, [i]) => {
  try { store.rematch(id(i), await json(req)) } catch (e) { if (!e.twin) throw e; return reply(req, res, { error: e.message, twin: e.twin }, 409), SENT }
  await refreshItem(id(i), { images: true }).catch(e => log(`refresh ${i}:`, e.message))
  return store.detail(id(i))
})
on('POST', '/api/items/:id/merge', async (req, res, [i]) => store.mergeItems(id(i), Number((await json(req)).into)))
on('POST', '/api/bulk', async req => { const b = await json(req); return store.bulk(b.ids, b) })
on('GET', '/api/tidy', () => ({ duplicates: store.duplicates(), trash: store.trash() }))
on('PATCH', '/api/episodes/:id', async (req, res, [i]) => store.rateEpisode(id(i), (await json(req)).rating))
on('PATCH', '/api/logs/:id', async (req, res, [i]) => store.patchLog(id(i), await json(req)))
on('DELETE', '/api/logs/:id', async (req, res, [i]) => store.deleteLog(id(i), (await json(req)).was))

on('GET', '/api/home', () => ({ calendar: store.calendar(), recent: store.diary({ limit: 6 }).entries, memories: store.onThisDay(), year: store.yearSoFar() }))
on('GET', '/api/suggest', (req, res, [], p) => (store.TYPES.includes(p.get('type')) ? suggest(p.get('type')) : { list: suggestMix() }))
on('POST', '/api/suggest', async req => { const { key, undo } = await json(req); dismiss(key, !!undo) })
on('GET', '/api/diary', (req, res, [], p) => store.diary({ before: p.get('before'), limit: p.get('limit'), type: store.TYPES.includes(p.get('type')) ? p.get('type') : null, find: p.get('q') }))
on('GET', '/api/calendar', () => store.calendar())
on('GET', '/api/stats', (req, res, [], p) => store.stats(/^\d{4}$/.test(p.get('year') || '') ? Number(p.get('year')) : null))

on('POST', '/api/lists', async req => ({ id: store.saveList(null, await json(req)) }))
on('PATCH', '/api/lists/:id', async (req, res, [i]) => { store.saveList(id(i), await json(req)) })
on('DELETE', '/api/lists/:id', (req, res, [i]) => store.deleteList(id(i)))
on('PUT', '/api/lists/:id/items', async (req, res, [i]) => store.setListItems(id(i), (await json(req)).ids))

on('GET', '/api/settings', () => publicSettings())
const CHECK = {
  online: v => typeof v === 'boolean', autoCatalog: v => typeof v === 'boolean', scanDaily: v => typeof v === 'boolean',
  sources: v => v && typeof v === 'object' && Object.keys(v).every(k => k in DEFAULTS.sources && typeof v[k] === 'boolean'),
  episodeVotes: v => Number.isInteger(v) && v >= 0, backupsKept: v => Number.isInteger(v) && v >= 1 && v <= 365, theme: v => ['auto', 'light', 'dark'].includes(v),
  goals: v => v && typeof v === 'object' && Object.entries(v).every(([k, n]) => store.TYPES.includes(k) && Number.isInteger(n) && n >= 0 && n <= 9999),
  views: v => Array.isArray(v) && v.length <= 50 && v.every(x => typeof x?.name === 'string' && x.name.trim() && x.name.length <= 80 && /^\/(all|movies|shows|games)(\?|$)/.test(x.path) && x.path.length <= 500),
  notify: v => KINDS.includes(v?.kind) && (v.url === null || (typeof v.url === 'string' && v.url.length <= 500 && /^https?:\/\//.test(v.url))) && Number.isInteger(v.hour) && v.hour >= 0 && v.hour <= 23,
  hookUser: v => v === null || (typeof v === 'string' && v.length <= 100),
  contact: v => v === null || (typeof v === 'string' && v.length <= 200 && /^[\x20-\x7e]*$/.test(v)),
  mediaFolders: v => Array.isArray(v) && v.length <= 50 && v.every(f => typeof f?.path === 'string' && !f.path.split(/[\\/]/).includes('..') && ['auto', 'movie', 'show', 'game'].includes(f.type)),
}
on('PATCH', '/api/settings', async req => {
  const b = await json(req)
  for (const k in b) if (!CHECK[k]?.(b[k])) throw new Bad(`Cannot change ${k}`)
  for (const k in b) setSetting(k, b[k])
  changed('settings')
  return publicSettings()
})
on('GET', '/api/catalog', () => catalog.status())
on('POST', '/api/catalog/:word', (req, res, [kind]) => {
  if (!['titles', 'games'].includes(kind)) throw new Bad('Unknown catalogue')
  if (!getSetting('online')) throw new Bad('Turn online lookups on to download the catalogue')
  catalog.build(kind)
  return catalog.status()
})
on('DELETE', '/api/catalog/:word', (req, res, [kind]) => catalog.removeCatalog(kind))

on('GET', '/api/media', async () => ({ root: MEDIA, folders: await mediaFolders(), scanning: isScanning() }))
on('POST', '/api/media/scan', () => { scanFolders(ids => enqueue(ids)).catch(e => log('scan:', e.message)) })
on('POST', '/api/import', async (req, res, [], p) => {
  const found = imp.recognise(p.get('name') || 'file', await body(req, 200 * 1024 * 1024))
  if (!found.backup && !found.entries.length) throw new Bad('No titles found. The file needs a header row with at least a "title" column.')
  if (p.get('commit') !== '1') return imp.preview(found)
  const { ids, ...out } = imp.commit(found)
  enqueue(ids)
  return out
})
const download = (res, name, type, data) => {
  res.writeHead(200, { 'Content-Type': type, 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' })
  res.end(data)
  return SENT
}
on('GET', '/api/export.json', (req, res) => download(res, `stubs-${day()}.json`, 'application/json', JSON.stringify(imp.exportAll())))
on('GET', '/api/export.csv', (req, res) => download(res, `stubs-${day()}.csv`, 'text/csv; charset=utf-8', '\uFEFF' + imp.exportCsv()))
on('POST', '/api/backup', async () => ({ file: await backup() }))

on('POST', '/api/notify/test', async req => {
  const b = await json(req)
  if (!CHECK.notify(b)) throw new Bad('Enter an address that starts with http or https')
  await deliver({ title: 'Stubs', message: 'Notifications work. New episodes and releases will arrive here.' }, b)
})
on('POST', '/api/hook-token', async req => ({ token: auth.secret('hookToken', (await json(req)).renew) }))
on('POST', '/api/feed-token', async req => ({ token: auth.secret('feedToken', (await json(req)).renew) }))
on('GET', '/api/calendar/:word.ics', (req, res, [token]) => {
  if (!auth.secretOk('feedToken', token)) throw new Bad('Unknown calendar address', 403)
  res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-cache' })
  res.end(calendarFile())
  return SENT
}, true)
on('POST', '/api/hook/:word', async (req, res, [token]) => {
  if (!auth.secretOk('hookToken', token)) throw new Bad('Unknown webhook address', 403)
  return scrobble(readPayload(await body(req, 20 * 1024 * 1024), req.headers['content-type']), enqueue)
}, true)

// ---------- server ----------


const CSP = "default-src 'self'; img-src 'self' https: data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'"

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const { pathname } = url
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  try {
    if (pathname.startsWith('/img/')) {
      if (!auth.signedIn(req)) throw new Bad('Sign in first', 401)
      const img = await readImage(pathname.slice(5))
      if (!img) { res.writeHead(404); return res.end() }
      res.writeHead(200, { 'Content-Type': img.type, 'Content-Length': img.buf.length, 'Cache-Control': 'private, max-age=31536000, immutable' })
      return res.end(img.buf)
    }
    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new Bad('Not allowed', 405)
      res.setHeader('Content-Security-Policy', CSP)
      return serve(req, res, pathname)
    }
    let known = false
    for (const r of routes) {
      const m = r.re.exec(pathname)
      if (!m) continue
      known = true
      if (r.method !== req.method) continue
      if (!r.open && !auth.signedIn(req)) throw new Bad('Sign in first', 401)
      // Browsers cannot send this header from another site without permission, which stops forged requests.
      if (req.method !== 'GET' && !pathname.startsWith('/api/hook/') && req.headers['x-stubs'] !== '1') throw new Bad('Missing X-Stubs header', 403)
      const out = await r.fn(req, res, m.slice(1), url.searchParams)
      if (out !== SENT) reply(req, res, out)
      return
    }
    throw new Bad(known ? 'Not allowed' : 'Not found', known ? 405 : 404)
  } catch (e) {
    const code = e instanceof Bad ? e.code : 500
    if (code === 500) log(req.method, pathname, e)
    if (res.headersSent) return res.end()
    if (!req.complete) res.setHeader('Connection', 'close')
    reply(req, res, { error: code === 500 ? 'Something went wrong on the server. The log has details.' : e.message }, code)
  }
})
server.keepAliveTimeout = 65_000
server.requestTimeout = 10 * 60_000

server.listen(PORT, HOST, () => {
  log(`Stubs ${VERSION} on http://${HOST}:${PORT}, data in ${DATA}`)
  start()
})

let closing = false
function shutdown() {
  if (closing) return
  closing = true
  stop()
  closeClients()
  server.close()
  server.closeAllConnections()
  catalog.closeCatalog()
  closeDb()
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
process.on('unhandledRejection', e => log('unhandled:', e))
