import fs from 'node:fs'
import path from 'node:path'
import { fork } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { DATA, log } from './config.js'
import { getSetting, q, tx } from './db.js'
import { changed, send, touch } from './live.js'
import { norm, readLink, splitYear, PLATFORM } from './providers.js'

/** Offline search over the downloaded catalogue files. */
const FILES = { titles: path.join(DATA, 'catalog-titles.db'), games: path.join(DATA, 'catalog-games.db') }
const open = {}
const stmts = {}
const traits = {}

function load(kind) {
  if (open[kind] || !fs.existsSync(FILES[kind])) return
  try {
    const d = new DatabaseSync(FILES[kind], { readOnly: true })
    d.exec('PRAGMA mmap_size = 1073741824; PRAGMA cache_size = -16000')
    d.prepare('SELECT built FROM meta').get()
    open[kind] = d
    stmts[kind] = new Map()
    traits[kind] = d.prepare(`SELECT 1 FROM pragma_table_info('${kind}') WHERE name = 'makers'`).get() ? d.prepare('SELECT built FROM meta').get().built : null
  } catch (e) { log(`catalogue ${kind} unreadable:`, e.message) }
}
load('titles')
load('games')
const c = (kind, sql) => {
  const m = stmts[kind]
  if (!m.has(sql)) m.set(sql, open[kind].prepare(sql))
  return m.get(sql)
}
function shut(kind) {
  open[kind]?.close()
  delete open[kind]
  delete stmts[kind]
  delete traits[kind]
}
/** Read rows directly, for suggestions. Null when that catalogue is not there. */
export const ask = (kind, sql, ...args) => (open[kind] ? c(kind, sql).all(...args) : null)
/** When a catalogue with directors, studios and series in it was built. Older downloads do not have them. */
export const detailed = kind => traits[kind] || null
export { titleRow, gameRow }

export function status() {
  const out = {}
  for (const kind of ['titles', 'games']) {
    out[kind] = open[kind] ? {
      count: c(kind, `SELECT max(id) AS n FROM ${kind}`).get().n,
      built: c(kind, 'SELECT built FROM meta').get().built,
      size: fs.statSync(FILES[kind]).size,
    } : null
    if (jobs[kind]) out[kind] = { ...out[kind], job: jobs[kind] }
  }
  return out
}

const tt = n => 'tt' + String(n).padStart(7, '0')
const titleRow = r => ({
  type: r.type, title: r.title, original: r.original, year: r.year, imdb: tt(r.imdb), runtime: r.runtime,
  genres: r.genres ? r.genres.split(',') : [], ext_rating: r.rating, votes: r.votes, source: 'Offline',
  state: r.type === 'show' && r.ended && r.ended <= new Date().getFullYear() ? 'Ended' : undefined,
  thumb: getSetting('online') && getSetting('sources').cinemeta !== false ? `https://images.metahub.space/poster/small/${tt(r.imdb)}/img` : null,
})
const steamPicture = (id, file) => (id && getSetting('online') && getSetting('sources').steam !== false ? `https://shared.steamstatic.com/store_item_assets/steam/apps/${id}/${file}.jpg` : null)
const gameRow = r => ({
  // Older and lesser known games have no upright picture, so a wide one is the spare.
  thumb: steamPicture(r.steam, 'library_600x900'), spare: steamPicture(r.steam, 'header'),
  type: 'game', title: r.title, release_date: r.date.endsWith('-01-01') ? null : r.date, year: Number(r.date.slice(0, 4)), wikidata: 'Q' + r.qid, steam: r.steam, votes: r.links * 200,
  platforms: r.platforms ? [...new Set(r.platforms.split('|').map(p => PLATFORM[p] || p))] : [], source: 'Offline',
})

/** Prefix search, best known first. Typical answer time is a few milliseconds. */
export function searchOffline(term, type = null, limit = 30) {
  const link = readLink(term)
  if (link) return [titleByImdb(link.imdb), gameById(link)].filter(Boolean)
  const { text, year } = splitYear(term)
  const run = (words, y) => {
    const tokens = words.toLowerCase().match(/[\p{L}\p{N}]+/gu)
    if (!tokens) return []
    const match = tokens.map((t, n) => (n === tokens.length - 1 ? `"${t}"*` : `"${t}"`)).join(' AND ')
    const out = []
    if (open.titles && type !== 'game') {
      const cond = (type ? ' AND t.type = ?2' : ' AND ?2 IS NULL') + (y ? ' AND abs(t.year - ?3) <= 1' : ' AND ?3 IS NULL')
      out.push(...c('titles', `SELECT t.* FROM search s JOIN titles t ON t.id = s.rowid WHERE search MATCH ?1${cond} ORDER BY s.rowid LIMIT ${limit}`).all(match, type, y).map(titleRow))
      out.push(...c('titles', `SELECT t.* FROM titles t WHERE t.title = ?1 COLLATE NOCASE${cond} ORDER BY t.id LIMIT 8`).all(words, type, y).map(titleRow))
    }
    if (open.games && (!type || type === 'game')) {
      const cond = y ? ' AND abs(substr(g.date, 1, 4) - ?2) <= 1' : ' AND ?2 IS NULL'
      out.push(...c('games', `SELECT g.* FROM search s JOIN games g ON g.id = s.rowid WHERE search MATCH ?1${cond} ORDER BY s.rowid LIMIT ${limit}`).all(match, y).map(gameRow))
    }
    return out
  }
  const hits = run(text, year)
  // "Blade Runner 2049" or "2001" end in a year that belongs to the title.
  if (year) hits.push(...run(term, null))
  return hits
}

export function titleByImdb(imdb) {
  if (!open.titles || !/^tt\d+$/.test(imdb || '')) return null
  const r = c('titles', 'SELECT * FROM titles WHERE imdb = ?').get(Number(imdb.slice(2)))
  return r ? titleRow(r) : null
}
export function episodesOffline(imdb) {
  if (!open.titles || !/^tt\d+$/.test(imdb || '')) return []
  return c('titles', 'SELECT season, number, title, runtime FROM episodes WHERE show = ? AND season > 0 ORDER BY season, number').all(Number(imdb.slice(2)))
}
export function gameById({ wikidata, steam }) {
  if (!open.games) return null
  const r = (wikidata && c('games', 'SELECT * FROM games WHERE qid = ?').get(Number(wikidata.slice(1)))) || (steam && c('games', 'SELECT * FROM games WHERE steam = ?').get(steam))
  return r ? gameRow(r) : null
}
/** Best catalogue entry for a bare title, used by imports and folder scans. */
export function resolve(type, title, year) {
  const want = norm(title)
  const hit = searchOffline(year ? `${title} ${year}` : title, type, 40)
    .filter(r => r.type === type && (norm(r.title) === want || norm(r.original) === want) && (!year || !r.year || Math.abs(r.year - year) <= 1))
  return hit.find(r => r.year === year) || hit[0] || null
}

// ---------- building ----------

const jobs = {}
export const building = () => Object.keys(jobs).length > 0
/** Changes with every step of a download, so cached start-up data never shows an old one. */
export const progress = () => Object.entries(jobs).map(([k, j]) => `-${k}${j.pct}`).join('')

export function build(kind) {
  if (jobs[kind]) return
  jobs[kind] = { stage: 'Starting', pct: 0 }
  const tmp = FILES[kind] + '.new'
  const announce = () => send('catalog', status())
  const child = fork(new URL('./catalog-build.js', import.meta.url), [kind, tmp, String(getSetting('episodeVotes'))], {
    execArgv: ['--max-old-space-size=1536', '--disable-warning=ExperimentalWarning'],
  })
  let error = null
  child.on('message', m => {
    if (m.error) error = m.error
    else { jobs[kind] = m; announce() }
  })
  child.on('error', e => { error = e.message })
  child.on('exit', code => {
    delete jobs[kind]
    if (code === 0) {
      shut(kind)
      fs.renameSync(tmp, FILES[kind])
      load(kind)
      if (kind === 'titles') syncRatings()
      log(`catalogue ${kind} ready:`, status()[kind].count)
    } else {
      fs.rmSync(tmp, { force: true })
      log(`catalogue ${kind} failed:`, error || `exit ${code}`)
      send('notice', { text: `Catalogue download failed: ${error || 'the process stopped early'}` })
    }
    announce()
    changed('catalog')
  })
  announce()
}

export function removeCatalog(kind) {
  if (!FILES[kind] || jobs[kind]) return
  shut(kind)
  fs.rmSync(FILES[kind], { force: true })
  changed('catalog')
}

/** After a catalogue refresh, bring the public ratings in the library up to date. */
function syncRatings() {
  tx(() => {
    for (const i of q(`SELECT id, imdb, ext_rating FROM items WHERE imdb IS NOT NULL AND type <> 'game'`).all()) {
      const r = titleByImdb(i.imdb)?.ext_rating
      if (r && r !== i.ext_rating) { q('UPDATE items SET ext_rating = ? WHERE id = ?').run(r, i.id); touch(i.id) }
    }
  })
}
export function closeCatalog() { shut('titles'); shut('games') }
