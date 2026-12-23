import { day, now } from './config.js'
import { q } from './db.js'
import { rev } from './live.js'
import { ask, detailed, gameRow, titleRow } from './catalog.js'
import { norm } from './providers.js'

/**
 * Suggestions worked out on this server from the owner's own ratings and the offline catalogue.
 * Nothing about the library leaves the machine.
 *
 * Each trait (genre, director, studio, series, decade) earns a weight from how the titles that have it
 * were rated compared with the owner's average. Candidates are scored with those weights plus the public rating.
 */
const list = s => (s ? String(s).split(',') : [])
const decade = y => (y ? Math.floor(y / 10) * 10 : null)
const LEAST = 5

/** Average lean of a set of ratings towards a trait, held back when only a few titles carry it. */
class Weights {
  constructor(hold) { this.hold = hold; this.map = new Map() }
  add(key, w) { const x = this.map.get(key) || [0, 0]; x[0] += w; x[1]++; this.map.set(key, x) }
  of(key) { const x = this.map.get(key); return x ? x[0] / (x[1] + this.hold) : 0 }
  /** Several traits together. Rare ones say more about taste than "Drama" does. */
  sum(keys, rare) { return keys.length ? keys.reduce((s, k) => s + this.of(k) * rare(k), 0) / Math.sqrt(keys.length) : 0 }
  best(keys) { return keys.reduce((s, k) => Math.max(s, this.of(k)), 0) }
}

const FACTS = {
  titles: `SELECT imdb AS key, title, year, genres, makers, NULL AS series FROM titles WHERE imdb = ?`,
  games: `SELECT qid AS key, title, substr(date, 1, 4) + 0 AS year, genres, makers, series FROM games WHERE `,
}
const seen = new Map() // catalogue facts per library title, kept until the catalogue is replaced
const LOOKUPS = 2000
/** Facts for one library title. Most are among the well-known ones already in memory, the others cost a lookup each. */
function facts(i, kind, built, near, spent) {
  const id = kind === 'titles' ? i.imdb && Number(i.imdb.slice(2)) : i.wikidata ? Number(i.wikidata.slice(1)) : i.steam
  if (!id) return null
  const at = `${kind}${built}${i.wikidata ? 'q' : ''}${id}`
  if (!seen.has(at)) {
    const r = near.has(id) ? [near.get(id)] : spent.n++ >= LOOKUPS ? null : kind === 'titles' ? ask(kind, FACTS.titles, id) : ask(kind, FACTS.games + (i.wikidata ? 'qid = ?' : 'steam = ?'), id)
    if (!r) return null
    seen.set(at, r[0] ? { key: r[0].key ?? r[0].imdb, title: r[0].title, year: r[0].year, genres: list(r[0].genres), makers: list(r[0].makers), series: list(r[0].series) } : null)
  }
  return seen.get(at)
}

/** Tests whether a candidate is already in the library or was waved away. */
const owned = new Map()
function having(type) {
  const hit = owned.get(type)
  if (hit?.rev === rev()) return hit.has
  const ids = new Set(), names = new Set()
  for (const i of q('SELECT title, year, imdb, wikidata, steam FROM items WHERE type = ? AND deleted_at IS NULL').all(type)) {
    for (const x of [i.imdb, i.wikidata, i.steam]) if (x) ids.add(x)
    names.add(`${norm(i.title)}|${i.year}`)
  }
  for (const { key } of q('SELECT key FROM dismissed').all()) ids.add(key)
  const has = c => ids.has(c.imdb) || ids.has(c.wikidata) || ids.has(c.steam) || names.has(`${norm(c.title)}|${c.year}`)
  owned.set(type, { rev: rev(), has })
  return has
}

function work(type) {
  const kind = type === 'game' ? 'games' : 'titles'
  const built = detailed(kind)
  if (!built) return { ready: false, list: [] }
  const mine = q(`SELECT id, title, year, imdb, wikidata, steam, status, rating, favorite FROM items WHERE type = ? AND deleted_at IS NULL
    ORDER BY rating IS NULL AND favorite = 0 AND status <> 'dropped', updated_at DESC`).all(type)
  const rated = mine.filter(i => i.rating)
  const mean = rated.length ? rated.reduce((s, i) => s + i.rating, 0) / rated.length / 10 : 7
  const genres = new Weights(type === 'game' ? 2 : 4), makers = new Weights(1), series = new Weights(0.5), decades = new Weights(6)
  const liked = [], spent = { n: 0 }, year = Number(day().slice(0, 4))
  const top = kind === 'titles' ? ask(kind, 'SELECT * FROM titles WHERE id <= 20000') : null
  const near = new Map(top?.map(r => [r.imdb, r]))
  let known = 0
  for (const i of mine) {
    if (i.status === 'planned' && !i.rating) continue
    const f = facts(i, kind, built, near, spent)
    if (!f) continue
    known++
    // Finishing something at all says a little, dropping it says the opposite.
    const w = (i.rating ? i.rating / 10 - mean + 0.4 : i.status === 'dropped' ? -2 : 0.3) + (i.favorite ? 1 : 0)
    for (const g of f.genres) genres.add(g, w)
    for (const m of f.makers) makers.add(m, w)
    for (const s of f.series) series.add(s, w)
    if (f.year) decades.add(decade(f.year), w)
    if (w >= 0.3) liked.push({ ...f, title: i.title, w, used: 0, rated: !!(i.rating || i.favorite) })
  }
  if (known < LEAST) return { ready: true, need: LEAST - known, list: [] }
  liked.sort((a, b) => b.w - a.w)

  // A small daily shuffle, so the page is not the same every evening.
  const today = Number(day().replaceAll('-', ''))
  const luck = key => { let x = (key * 2654435761 + today * 40503) >>> 0; x ^= x >>> 15; x = Math.imul(x, 2246822519) >>> 0; return ((x ^ (x >>> 13)) >>> 0) / 2 ** 32 }
  const pool = kind === 'titles'
    ? top.filter(r => r.type === type && r.rating >= 62 && r.year && r.year <= year)
    : ask(kind, 'SELECT * FROM games WHERE id <= 15000 AND date <= ?', day())
  const count = new Map()
  for (const r of pool) for (const g of (r.g = list(r.genres))) count.set(g, (count.get(g) || 0) + 1)
  const rare = g => Math.log(pool.length / (count.get(g) || pool.length)) / 3 + 0.05
  const weigh = keys => keys.reduce((s, k) => s + rare(k), 0)
  const scored = []
  for (const r of pool) {
    const { g } = r, m = list(r.makers), s = list(r.series)
    // A perfect ten from few people counts for less than a nine from a crowd.
    const quality = kind === 'titles' ? ((r.votes * r.rating + 25_000 * 65) / (r.votes + 25_000) - 65) / 9 : Math.min(Math.log2(r.links + 1) - 3, 3) * 0.25
    // IMDb lists every writer of a show, so sharing one says less than sharing a director.
    const parts = { series: series.best(s) * 1.6, makers: makers.best(m) * (type === 'show' ? 0.7 : 1.5), genres: genres.sum(g, rare) * 1.7 }
    const total = parts.series + parts.makers + parts.genres + decades.of(decade(r.year ?? Number(r.date.slice(0, 4)))) * 0.8 + quality + luck(r.imdb ?? r.qid) * 0.4
    scored.push([total, r, { g, m, s }, parts])
  }
  scored.sort((a, b) => b[0] - a[0])

  const out = [], per = new Map(), have = having(type)
  for (const [, r, t, parts] of scored) {
    if (out.length >= 150) break
    const c = kind === 'titles' ? titleRow(r) : gameRow(r)
    if (have(c)) continue
    if (t.s.some(x => (per.get(`s${x}`) || 0) >= 2)) continue
    const from = (k, keys) => parts[k] > (type === 'show' ? 0.2 : 0.35) && liked.find(l => l[k].some(x => keys.includes(x)))
    const bySeries = from('series', t.s), byMaker = !bySeries && from('makers', t.m)
    let anchor = bySeries || byMaker, why
    if (anchor) why = bySeries ? 'Same series as' : type === 'movie' ? 'From the director of' : type === 'show' ? 'Shares a writer with' : 'From the studio behind'
    else {
      // The liked title that shares the most genres, preferring one that has not been named yet.
      let best = 0
      for (const l of liked.slice(0, 250)) {
        const both = l.genres.filter(x => t.g.includes(x))
        if (!both.length) continue
        const fit = weigh(both) / weigh([...new Set([...l.genres, ...t.g])]) + l.w * 0.12 - Math.abs((l.year || 2000) - (r.year ?? Number(r.date.slice(0, 4)))) / 120 - l.used * 0.12
        if (fit > best) { best = fit; anchor = l }
      }
      if (best < 0.45) anchor = null
      why = anchor ? (anchor.rated ? 'Because you liked' : type === 'game' ? 'Because you played' : 'Because you watched') : kind === 'titles' ? 'Highly rated' : 'Widely known'
    }
    if (anchor && !bySeries && type !== 'show' && anchor.makers.some(x => t.m.includes(x))) why = type === 'movie' ? 'From the director of' : 'From the studio behind'
    // Two from the same reason is a hint, five is a rut.
    const key = anchor ? `${why}${anchor.key}` : why
    if ((per.get(key) || 0) >= (anchor ? 3 : 12)) continue
    per.set(key, (per.get(key) || 0) + 1)
    for (const x of t.s) per.set(`s${x}`, (per.get(`s${x}`) || 0) + 1)
    if (anchor) anchor.used++
    out.push({ ...c, key: c.imdb || c.wikidata, why, like: anchor?.title ?? null })
  }
  // Fame alone says little about a game, so those with a personal reason come first.
  return { ready: true, list: type === 'game' ? [...out.filter(c => c.like), ...out.filter(c => !c.like)] : out }
}

const cache = new Map()
/** Suggestions for one type. The heavy part is reused for a while, what is already in the library is left out at once. */
export function suggest(type, limit = 40) {
  const stamp = `${day()}${detailed(type === 'game' ? 'games' : 'titles')}`
  let hit = cache.get(type)
  if (!hit || hit.stamp !== stamp || (hit.rev !== rev() && now() - hit.at > 15 * 60_000) || (hit.rev !== rev() && hit.value.need)) {
    hit = { stamp, rev: rev(), at: now(), value: work(type) }
    cache.set(type, hit)
    if (seen.size > 60_000) seen.clear()
  }
  if (!hit.value.list.length) return hit.value
  const have = having(type)
  return { ready: true, list: hit.value.list.filter(c => !have(c)).slice(0, limit) }
}

/** A few of each for the home page, those with a personal reason first. */
export function suggestMix(limit = 8) {
  const lists = ['movie', 'show', 'game'].map(t => suggest(t, 40).list).map(l => [...l.filter(c => c.like), ...l.filter(c => !c.like)])
  const out = []
  for (let n = 0; out.length < limit && lists.some(l => l[n]); n++) for (const l of lists) if (l[n] && out.length < limit) out.push(l[n])
  return out
}

export function dismiss(key, undo = false) {
  if (!/^(tt|Q)\d+$/.test(key || '')) return
  owned.clear()
  if (undo) q('DELETE FROM dismissed WHERE key = ?').run(key)
  else q('INSERT OR REPLACE INTO dismissed(key, at) VALUES (?, ?)').run(key, now())
}
