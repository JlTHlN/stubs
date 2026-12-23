import fs from 'node:fs/promises'
import path from 'node:path'
import { BACKUPS, day, log, now } from './config.js'
import { db, getSetting, q, setSetting, tx } from './db.js'
import { get, Offline } from './net.js'
import { fetchDetails, norm } from './providers.js'
import { fetchImage, sweepImages } from './images.js'
import { build, building, episodesOffline, gameById, resolve, status, titleByImdb } from './catalog.js'
import { getItem, mergeEpisodes, recount, recountAll, sortTitle } from './store.js'
import { send, touch } from './live.js'
import { scanFolders } from './scan.js'
import { notifyDue } from './notify.js'

// ---------- one title ----------

const TEXT = ['title', 'original', 'release_date', 'end_date', 'overview', 'studio', 'state', 'imdb', 'wikidata']
const NUM = ['year', 'runtime', 'ext_rating', 'tvmaze', 'tvdb', 'tmdb', 'steam']
const LIST = ['genres', 'creators', 'cast_list', 'platforms']

/** Fetch the latest facts for one title. Never touches what the user recorded or edited. */
export async function refreshItem(id, { images = false } = {}) {
  let item = getItem(id)
  let found = null, failed = null
  // The offline catalogue fills gaps first: it is instant and works without internet.
  if (!item.imdb && item.type !== 'game') {
    const r = resolve(item.type, item.title, item.year)
    if (r) { apply(item, { imdb: r.imdb, year: r.year }, true); item = getItem(id) }
  }
  if (item.type === 'game') {
    const g = item.wikidata || item.steam ? gameById(item) : resolve('game', item.title, item.year)
    if (g) { apply(item, { wikidata: g.wikidata, steam: g.steam, platforms: g.platforms, year: g.year, release_date: g.release_date }, true); item = getItem(id) }
  }
  const local = item.type !== 'game' && titleByImdb(item.imdb)
  if (local) {
    apply(item, { runtime: local.runtime, genres: local.genres, ext_rating: local.ext_rating, year: local.year, state: local.state }, true)
    item = getItem(id)
  }
  try { found = await fetchDetails(item) } catch (e) { failed = e }
  if (found) apply(item, found.fields)
  if (item.type === 'show') {
    if (found?.episodes?.length) mergeEpisodes(id, found.episodes)
    else if (!q('SELECT 1 FROM episodes WHERE item_id = ? LIMIT 1').get(id)) mergeEpisodes(id, episodesOffline(getItem(id).imdb))
  }
  if (found) {
    const it = getItem(id)
    const set = {}
    if ((!it.poster || images) && !it.locked.includes('poster')) set.poster = await fetchImage(found.poster, 'p')
    if (!it.backdrop || images) set.backdrop = await fetchImage(found.backdrop, 'b')
    for (const k in set) if (set[k]) q(`UPDATE items SET ${k} = ? WHERE id = ?`).run(set[k], id)
  }
  if (failed && !(failed instanceof Offline)) {
    q('UPDATE items SET refresh_fails = refresh_fails + 1, refreshed_at = ? WHERE id = ?').run(now(), id)
    touch(id)
    throw failed
  }
  if (!(failed instanceof Offline)) q('UPDATE items SET refreshed_at = ?, refresh_fails = 0 WHERE id = ?').run(now(), id)
  touch(id)
  return !!found
}

function apply(item, fields, onlyMissing = false) {
  fields = { ...fields }
  // Keep the title as it is when only the styling differs ("ELDEN RING").
  if (fields.title && norm(fields.title) === norm(item.title)) delete fields.title
  // Sources often give a later local release. For anything already out, the first known year wins.
  const thisYear = Number(day().slice(0, 4))
  if (item.year && item.year < thisYear && fields.year && Math.abs(fields.year - item.year) <= 3) fields.year = null
  const year = fields.year || item.year
  if (item.type !== 'show' && year && fields.release_date && Number(fields.release_date.slice(0, 4)) !== year) fields.release_date = null
  const set = {}
  const usable = k => !item.locked.includes(k) && (!onlyMissing || item[k] === null || (Array.isArray(item[k]) && !item[k].length))
  for (const k of TEXT) if (fields[k] && usable(k)) set[k] = String(fields[k])
  for (const k of NUM) if (Number(fields[k]) > 0 && usable(k)) set[k] = Math.round(Number(fields[k]))
  for (const k of LIST) if (fields[k]?.length && usable(k)) set[k] = JSON.stringify([...new Set(fields[k])])
  if (set.title) set.sort_title = sortTitle(set.title)
  const keys = Object.keys(set)
  if (keys.length) q(`UPDATE items SET ${keys.map(k => `${k} = ?`)} WHERE id = ?`).run(...keys.map(k => set[k]), item.id)
}

// ---------- queue ----------

// Games wait on slower sources, so they get their own lane and never hold up films and shows.
const lanes = { game: { waiting: new Map(), busy: 0, max: 2 }, other: { waiting: new Map(), busy: 0, max: 4 } }
let stopped = false

export function enqueue(ids, { front = false, ...opts } = {}) {
  for (const id of [].concat(ids)) {
    const l = lanes[q('SELECT type FROM items WHERE id = ?').get(id)?.type === 'game' ? 'game' : 'other']
    if (l.waiting.has(id)) continue
    if (front) l.waiting = new Map([[id, opts], ...l.waiting])
    else l.waiting.set(id, opts)
  }
  pump()
}
export const pending = () => Object.values(lanes).reduce((n, l) => n + l.waiting.size + l.busy, 0)

let told = 0
function progress(force) {
  if (!force && Date.now() - told < 1000) return
  told = Date.now()
  send('queue', { pending: pending() })
}
function pump() {
  if (stopped) return
  for (const l of Object.values(lanes))
    while (l.busy < l.max && l.waiting.size) {
      const [id, opts] = l.waiting.entries().next().value
      l.waiting.delete(id)
      l.busy++
      refreshItem(id, opts).catch(e => { if (e.code !== 404) log(`refresh ${id}:`, e.message) }).finally(() => {
        l.busy--
        progress(!pending())
        pump()
      })
    }
}

// ---------- schedule ----------

const HOUR = 36e5, DAY = 24 * HOUR

/** Pick titles whose facts are due: the livelier the title, the more often it is checked. */
function due() {
  const t = now(), today = day(), soon = day(new Date(t + 30 * DAY)), recent = day(new Date(t - 45 * DAY))
  return q(`
    SELECT id FROM items WHERE deleted_at IS NULL AND (
      refreshed_at IS NULL
      OR refreshed_at < ?1 - min(refresh_fails, 6) * ?2 - CASE
        WHEN type = 'show' AND coalesce(state, '') <> 'Ended' AND status IN ('active', 'done') THEN 1 * ?2
        WHEN type = 'show' AND coalesce(state, '') <> 'Ended' THEN 4 * ?2
        WHEN type <> 'show' AND ((release_date IS NULL AND coalesce(year, 9999) >= substr(?5, 1, 4) + 0) OR release_date BETWEEN ?3 AND ?4) THEN 1 * ?2
        WHEN type <> 'show' AND release_date > ?5 THEN 4 * ?2
        ELSE 45 * ?2 END)
    ORDER BY refreshed_at IS NOT NULL, refreshed_at LIMIT 400`).all(t, DAY, recent, soon, today).map(r => r.id)
}

/** TVmaze publishes one small file of everything that changed, so changed shows are caught within the hour. */
async function changedShows() {
  if (getSetting('sources').tvmaze === false) return
  const mine = q('SELECT id, tvmaze, refreshed_at FROM items WHERE tvmaze IS NOT NULL AND refreshed_at IS NOT NULL AND deleted_at IS NULL').all()
  if (!mine.length) return
  const updates = await get('https://api.tvmaze.com/updates/shows?since=day', { timeout: 30_000 })
  enqueue(mine.filter(i => (updates?.[i.tvmaze] || 0) * 1000 > i.refreshed_at).map(i => i.id))
}

export async function backup() {
  const file = path.join(BACKUPS, `library-${day()}.db`)
  await fs.rm(file + '.tmp', { force: true })
  db.exec(`VACUUM INTO '${(file + '.tmp').replaceAll("'", "''")}'`)
  await fs.rename(file + '.tmp', file)
  const all = (await fs.readdir(BACKUPS)).filter(f => /^library-\d{4}-\d\d-\d\d\.db$/.test(f)).sort()
  for (const f of all.slice(0, -Math.max(getSetting('backupsKept'), 1))) await fs.rm(path.join(BACKUPS, f), { force: true })
  setSetting('lastBackup', now())
  return path.basename(file)
}

let today = day()
let lastHourly = 0
async function tick() {
  if (day() !== today) {
    today = day()
    recountAll() // episodes that air today become available
    send('day', { today })
  }
  await notifyDue().catch(e => log('notification:', e.message))
  const last = getSetting('lastBackup') || 0
  if (now() - last > DAY - HOUR && (new Date().getHours() === 3 || now() - last > 2 * DAY)) {
    await backup()
    // A removed title whose files are still here is remembered, or the next folder reading would add it again.
    tx(() => q('DELETE FROM items WHERE deleted_at < ? AND owned_path IS NULL').run(now() - 30 * DAY))
    q('DELETE FROM sessions WHERE expires < ?').run(now())
    await sweepImages()
    db.exec('PRAGMA optimize')
    if (getSetting('scanDaily') && getSetting('mediaFolders').length) await scanFolders(enqueue)
  }
  if (!getSetting('online')) return
  if (now() - lastHourly >= HOUR) {
    lastHourly = now()
    await changedShows().catch(e => log('update feed:', e.message))
  }
  enqueue(due())
  if (getSetting('autoCatalog') && !building()) {
    const s = status()
    // One a day at most, titles weekly and games monthly.
    if (s.titles?.built && now() - s.titles.built > 7 * DAY) build('titles')
    else if (s.games?.built && now() - s.games.built > 30 * DAY) build('games')
  }
}

export function start() {
  recountAll()
  const loop = () => tick().catch(e => log('schedule:', e.message))
  setTimeout(loop, 3000)
  setInterval(loop, 5 * 60_000)
}
export function stop() { stopped = true }
