import zlib from 'node:zlib'
import { q, tx } from './db.js'
import { now } from './config.js'
import { addItem, addLog, Bad, ensureEpisode, findExisting, getItem, isDay, mergeEpisodes, patchItem, recount, saveList, setListItems, STATUSES, TYPES, watchEpisodes } from './store.js'
import { changed, touch } from './live.js'

// ---------- file formats ----------

export function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '')
  const head = text.slice(0, text.indexOf('\n') + 1 || undefined)
  const sep = [',', ';', '\t'].sort((a, b) => head.split(b).length - head.split(a).length)[0]
  const rows = []
  let row = [], cell = '', quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c !== '"') cell += c
      else if (text[i + 1] === '"') { cell += '"'; i++ } else quoted = false
    } else if (c === '"' && !cell) quoted = true
    else if (c === sep) { row.push(cell); cell = '' }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = '' }
    else cell += c
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, '')); rows.push(row) }
  const keys = (rows.shift() || []).map(k => k.trim().toLowerCase())
  return rows.filter(r => r.some(Boolean)).map(r => Object.fromEntries(keys.map((k, n) => [k, (r[n] ?? '').trim()])))
}

export function unzip(buf) {
  let end = buf.length - 22
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--
  if (end < 0) throw new Bad('That zip file is damaged')
  const out = []
  let at = buf.readUInt32LE(end + 16), total = 0
  for (let n = buf.readUInt16LE(end + 10); n > 0; n--) {
    if (buf.readUInt32LE(at) !== 0x02014b50) break
    const method = buf.readUInt16LE(at + 10), size = buf.readUInt32LE(at + 20)
    const nl = buf.readUInt16LE(at + 28), xl = buf.readUInt16LE(at + 30), cl = buf.readUInt16LE(at + 32)
    const local = buf.readUInt32LE(at + 42)
    const name = buf.toString('utf8', at + 46, at + 46 + nl)
    at += 46 + nl + xl + cl
    if (!/\.(csv|json)$/i.test(name) || /^__MACOSX/.test(name)) continue
    const from = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
    const raw = buf.subarray(from, from + size)
    const data = method === 0 ? raw : zlib.inflateRawSync(raw, { maxOutputLength: 200 * 1024 * 1024 })
    total += data.length
    if (total > 400 * 1024 * 1024) throw new Bad('That zip file is too large')
    out.push({ name, data })
  }
  return out
}

// ---------- recognising sources ----------
// Everything becomes entries: { type, title, year, ids, status, rating, day, rewatch, season, number, note, tags, ... }

const score = (v, max) => { const n = parseFloat(String(v).replace(',', '.')); return n > 0 ? Math.min(100, Math.max(5, Math.round((n / max) * 100))) : null }
const date = v => {
  if (!v) return null
  const iso = /^\d{4}-\d\d-\d\d/.exec(v)?.[0]
  if (iso) return isDay(iso) ? iso : null
  const t = new Date(v)
  if (Number.isNaN(t.getTime())) return null
  const s = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`
  return isDay(s) ? s : null
}
const yearIn = v => Number(/\d{4}/.exec(v || '')?.[0]) || null

function letterboxd(rows, name) {
  const file = name.toLowerCase().split('/').pop()
  if (/\/(likes|deleted|orphaned|lists)\//i.test('/' + name)) return []
  const planned = file.startsWith('watchlist')
  const dated = 'watched date' in (rows[0] || {})
  return rows.filter(r => r.name).map(r => ({
    type: 'movie', title: r.name, year: yearIn(r.year), status: planned ? 'planned' : 'done', rating: score(r.rating, 5),
    // ratings.csv and watched.csv carry the date of the click, not of the viewing.
    day: dated ? date(r['watched date']) : null, log: !planned, dated, note: r.review || null, tags: r.tags ? r.tags.split(',').map(t => t.trim()) : [],
  }))
}
function imdbCsv(rows) {
  return rows.filter(r => r.const).map(r => {
    const kind = (r['title type'] || '').toLowerCase()
    if (/episode|podcast|music/.test(kind)) return null
    const type = /game/.test(kind) ? 'game' : /series/.test(kind) ? 'show' : 'movie'
    const rating = score(r['your rating'], 10)
    return {
      type, title: r.title || r['original title'], year: yearIn(r.year), imdb: r.const, runtime: Number(r['runtime (mins)']) || null,
      genres: r.genres ? r.genres.split(',').map(g => g.trim()) : [], ext_rating: score(r['imdb rating'], 10), rating, status: rating ? 'done' : 'planned', log: !!rating, day: null,
    }
  }).filter(Boolean)
}
function trakt(list) {
  return list.map(x => {
    const m = x.movie || x.show
    if (!m) return null
    const base = { type: x.movie ? 'movie' : 'show', title: m.title, year: m.year, imdb: m.ids?.imdb, tvdb: x.show ? m.ids?.tvdb : null, tmdb: m.ids?.tmdb }
    const at = date(x.watched_at || x.last_watched_at)
    if (x.rating) return x.episode || x.season ? null : { ...base, rating: score(x.rating, 10), status: null }
    if (x.episode && x.watched_at) return { ...base, season: x.episode.season, number: x.episode.number, episode: x.episode.title, day: at }
    if (x.seasons) return x.seasons.flatMap(s => s.episodes.map(e => ({ ...base, season: s.number, number: e.number, day: date(e.last_watched_at) })))
    if (x.movie && at) return { ...base, status: 'done', log: true, dated: !!x.watched_at, day: at }
    if (x.listed_at) return { ...base, status: 'planned' }
    return null
  }).flat().filter(Boolean)
}
const STATUS_WORDS = [
  [/^(planned|plan|backlog|wishlist|watchlist|to.?(watch|play)|want|unplayed|owned)/, 'planned'], [/^(active|playing|watching|in.?progress|current|started)/, 'active'],
  [/^(done|completed?|finished|watched|played|beaten|beat|100)/, 'done'], [/^(paused|on.?hold|shelved)/, 'paused'], [/^(dropped|abandoned|retired|quit)/, 'dropped'],
]
function generic(rows) {
  const pick = (r, ...names) => names.map(n => r[n]).find(Boolean) || ''
  const values = rows.map(r => parseFloat(pick(r, 'rating', 'score', 'my rating').replace(',', '.'))).filter(n => n > 0)
  const top = Math.max(...values, 0)
  const max = top > 10 ? 100 : top > 5 ? 10 : 5
  return rows.map(r => {
    const title = pick(r, 'title', 'name', 'game', 'movie', 'show', 'series')
    if (!title) return null
    const t = pick(r, 'type', 'media type', 'category', 'kind').toLowerCase()
    const type = /game/.test(t) || (!t && (r.game || r.platform || r.hours)) ? 'game' : /show|series|tv|anime/.test(t) || (!t && (r.show || r.series)) ? 'show' : 'movie'
    const w = pick(r, 'status', 'state', 'shelf').toLowerCase().trim()
    const d = date(pick(r, 'date', 'finished', 'completed', 'watched', 'date finished', 'date watched', 'completed date'))
    const rating = score(pick(r, 'rating', 'score', 'my rating'), max)
    const status = STATUS_WORDS.find(([re]) => re.test(w))?.[1] || (rating || d ? 'done' : 'planned')
    const hours = parseFloat(pick(r, 'hours', 'hours played', 'playtime', 'time played').replace(',', '.'))
    return {
      type, title, year: yearIn(pick(r, 'year', 'release year', 'released', 'release date')), imdb: /tt\d+/.exec(pick(r, 'imdb', 'imdb id', 'imdb_id'))?.[0], steam: Number(pick(r, 'steam', 'steam id', 'appid')) || null,
      status, rating, day: d, log: status === 'done', dated: !!d, note: pick(r, 'notes', 'review', 'comment', 'comments') || null, platform: pick(r, 'platform', 'platforms', 'system') || null,
      tags: pick(r, 'tags').split(/[,;|]/).map(s => s.trim()).filter(Boolean), minutes: hours > 0 ? Math.round(hours * 60) : null,
    }
  }).filter(Boolean)
}

export function recognise(name, buf) {
  if (buf.length > 3 && buf.readUInt32LE(0) === 0x04034b50) {
    const parts = unzip(buf).map(f => recognise(f.name, f.data)).filter(p => p.entries?.length || p.backup)
    if (!parts.length) throw new Bad('Nothing in that zip looks like a media list')
    const b = parts.find(p => p.backup)
    // Diary and reviews first: they carry real dates, so later files only fill gaps.
    return b || { source: parts[0].source, entries: parts.flatMap(p => p.entries).sort((x, y) => (y.dated ? 1 : 0) - (x.dated ? 1 : 0)) }
  }
  const text = buf.toString('utf8')
  if (/^\s*[[{]/.test(text)) {
    let j
    try { j = JSON.parse(text) } catch { throw new Bad('That JSON file is damaged') }
    if (j.format === 'stubs') return { source: 'Stubs backup', backup: j, entries: [] }
    const list = Array.isArray(j) ? j : Object.values(j).filter(Array.isArray).flat()
    if (list.some(x => x?.movie || x?.show)) return { source: 'Trakt', entries: trakt(list) }
    if (list.some(x => x?.title || x?.name)) return { source: 'JSON list', entries: generic(list.map(o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(',') : String(v ?? '')])))) }
    throw new Bad('That JSON file does not contain a media list')
  }
  const rows = parseCsv(text)
  if (!rows.length) return { source: 'CSV', entries: [] }
  if ('letterboxd uri' in rows[0]) return { source: 'Letterboxd', entries: letterboxd(rows, name) }
  if ('const' in rows[0]) return { source: 'IMDb', entries: imdbCsv(rows) }
  if (!['title', 'name', 'game', 'movie', 'show', 'series'].some(k => k in rows[0])) return { source: 'CSV', entries: [] }
  return { source: 'CSV', entries: generic(rows) }
}

/** What an import would do, without doing it. */
export function preview({ source, entries, backup }) {
  if (backup) return { source, titles: backup.items.length, fresh: backup.items.filter(i => !findExisting(i)).length, logs: backup.logs.length, sample: backup.items.slice(0, 6).map(i => ({ type: i.type, title: i.title, year: i.year })) }
  const seen = new Map()
  for (const e of entries) {
    const k = `${e.type}|${e.imdb || e.title.toLowerCase()}|${e.year || ''}`
    if (!seen.has(k)) seen.set(k, e)
  }
  const titles = [...seen.values()]
  const counts = {}
  for (const t of titles) counts[t.type] = (counts[t.type] || 0) + 1
  return {
    source, titles: titles.length, counts, fresh: titles.filter(t => !findExisting(t)).length, episodes: entries.filter(e => e.season !== undefined).length,
    ratings: titles.filter(t => t.rating).length, sample: titles.slice(0, 6).map(({ type, title, year, rating, status, day }) => ({ type, title, year, rating, status, day })),
  }
}

/** Import. Existing ratings, reviews and dates always win over imported ones. */
export function commit({ source, entries, backup }) {
  if (backup) return restore(backup)
  const added = [], shows = new Set()
  let logs = 0
  tx(() => {
    for (const e of entries) {
      const { id, created } = addItem(e)
      if (created) added.push(id)
      if (e.season !== undefined) {
        const ep = ensureEpisode(id, e.season, e.number, { title: e.episode })
        shows.add(id)
        if (!ep.watched || (e.day && ep.watched_on !== e.day)) { watchEpisodes(id, [ep.id], { when: e.day, again: true, source }); logs++ }
        continue
      }
      const item = getItem(id)
      const set = {}
      if (e.rating && !item.rating) set.rating = e.rating
      if (e.note && !item.review) set.review = e.note
      if (e.platform && !item.platform) set.platform = e.platform
      if (e.tags?.length) set.tags = [...new Set([...q('SELECT tag FROM item_tags WHERE item_id = ?').all(id).map(r => r.tag), ...e.tags])]
      if (e.status && e.status !== 'done' && created) set.status = e.status
      if (Object.keys(set).length) patchItem(id, set)
      if (e.minutes && !q(`SELECT 1 FROM logs WHERE item_id = ? AND kind = 'session' LIMIT 1`).get(id)) { addLog(id, { kind: 'session', minutes: e.minutes, day: e.day, source }); logs++ }
      if (e.log) {
        const kind = e.type === 'movie' ? 'watch' : 'finish'
        const have = e.day ? q('SELECT 1 FROM logs WHERE item_id = ? AND kind = ? AND day = ?').get(id, kind, e.day)
          : q('SELECT 1 FROM logs WHERE item_id = ? AND kind = ? LIMIT 1').get(id, kind)
        if (!have) { addLog(id, { kind, day: e.day, rating: e.rating, setRating: false, source }); logs++ }
      }
    }
    for (const id of shows) recount(id)
  })
  return { added: added.length, logs, ids: added }
}

// ---------- backup file ----------

export function exportAll() {
  const plain = rows => rows.map(r => ({ ...r }))
  return {
    format: 'stubs', version: 1, exported: new Date().toISOString(),
    items: plain(q('SELECT * FROM items WHERE deleted_at IS NULL').all()).map(i => ({ ...i, ...Object.fromEntries(['genres', 'creators', 'cast_list', 'platforms', 'locked'].map(k => [k, JSON.parse(i[k])])) })),
    episodes: plain(q('SELECT e.* FROM episodes e JOIN items i ON i.id = e.item_id WHERE i.deleted_at IS NULL').all()),
    logs: plain(q('SELECT l.* FROM logs l JOIN items i ON i.id = l.item_id WHERE i.deleted_at IS NULL').all()),
    tags: plain(q('SELECT * FROM item_tags').all()), lists: plain(q('SELECT * FROM lists').all()), list_items: plain(q('SELECT * FROM list_items ORDER BY list_id, position').all()),
  }
}

function restore(b) {
  for (const k of ['items', 'episodes', 'logs', 'tags', 'lists', 'list_items']) if (!Array.isArray(b[k])) throw new Bad('That backup file is incomplete')
  const map = new Map(), eps = new Map(), added = []
  let logs = 0
  tx(() => {
    for (const i of b.items) {
      if (!TYPES.includes(i.type) || !i.title) continue
      const { id, created } = addItem(i)
      map.set(i.id, { id, created })
      if (!created) continue
      added.push(id)
      patchItem(id, { rating: i.rating, favorite: i.favorite, review: i.review, platform: i.platform })
      q('UPDATE items SET status = ?, started_at = ?, finished_at = ?, locked = ? WHERE id = ?')
        .run(STATUSES.includes(i.status) ? i.status : 'planned', i.started_at ?? null, i.finished_at ?? null, JSON.stringify((i.locked || []).filter(k => k !== 'poster')), id)
    }
    const byShow = Map.groupBy(b.episodes, e => e.item_id)
    for (const [old, list] of byShow) {
      const m = map.get(old)
      if (!m?.created) continue
      mergeEpisodes(m.id, list)
      for (const e of list) {
        const n = q('SELECT id FROM episodes WHERE item_id = ? AND season = ? AND number = ?').get(m.id, e.season, e.number)
        if (!n) continue
        eps.set(e.id, n.id)
        if (e.watched || e.rating) q('UPDATE episodes SET watched = ?, watched_on = ?, rating = ? WHERE id = ?').run(e.watched || 0, e.watched_on ?? null, e.rating ?? null, n.id)
      }
    }
    for (const l of b.logs) {
      const m = map.get(l.item_id)
      if (!m?.created || (l.episode_id && !eps.has(l.episode_id))) continue
      q('INSERT INTO logs(item_id, episode_id, kind, day, minutes, rating, note, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(m.id, l.episode_id ? eps.get(l.episode_id) : null, l.kind, l.day ?? null, l.minutes ?? null, l.rating ?? null, l.note ?? null, l.source ?? null, l.created_at || now())
      logs++
    }
    for (const t of b.tags) if (map.get(t.item_id)?.created) q('INSERT OR IGNORE INTO item_tags(item_id, tag) VALUES (?, ?)').run(map.get(t.item_id).id, t.tag)
    for (const l of b.lists) {
      if (q('SELECT 1 FROM lists WHERE name = ?').get(l.name)) continue
      setListItems(saveList(null, l), b.list_items.filter(x => x.list_id === l.id).map(x => map.get(x.item_id)?.id).filter(Boolean))
    }
    for (const { id } of map.values()) recount(id, { quiet: true })
  })
  touch(...added)
  changed('lists')
  return { added: added.length, logs, ids: added }
}

export function exportCsv() {
  const esc = v => (v === null || v === undefined ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v))
  const rows = q(`SELECT i.type, i.title, i.year, i.status, i.rating / 10.0 AS rating, i.finished_at AS date, i.platform,
      round((SELECT sum(minutes) FROM logs WHERE item_id = i.id AND kind = 'session') / 60.0, 1) AS hours, i.favorite, i.ep_watched AS episodes_watched,
      (SELECT group_concat(tag, '; ') FROM item_tags WHERE item_id = i.id) AS tags, i.review AS notes, i.imdb, i.steam
    FROM items i WHERE i.deleted_at IS NULL ORDER BY i.type, i.sort_title COLLATE NOCASE`).all()
  const keys = ['type', 'title', 'year', 'status', 'rating', 'date', 'platform', 'hours', 'favorite', 'episodes_watched', 'tags', 'notes', 'imdb', 'steam']
  // Leading = + - @ would run as a formula in spreadsheets.
  const safe = v => (typeof v === 'string' && /^[=+\-@]/.test(v) ? `'${v}` : v)
  return [keys.join(','), ...rows.map(r => keys.map(k => esc(safe(r[k]))).join(','))].join('\r\n')
}
