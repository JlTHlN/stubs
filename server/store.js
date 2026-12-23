import { db, q, tx } from './db.js'
import { day, now } from './config.js'
import { libraryJson, touch, changed, rev } from './live.js'

export const STATUSES = ['planned', 'active', 'done', 'paused', 'dropped']
export const TYPES = ['movie', 'show', 'game']
const JSON_COLS = ['genres', 'creators', 'cast_list', 'platforms', 'locked']

export class Bad extends Error {
  constructor(message, code = 400) { super(message); this.code = code }
}
export const isDay = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && !Number.isNaN(Date.parse(s))
const cleanDay = s => {
  if (s === null || s === undefined || s === '') return null
  if (!isDay(s)) throw new Bad('Dates must look like 2026-01-31')
  return s
}
const cleanRating = r => {
  if (r === null || r === undefined || r === 0) return null
  const n = Math.round(Number(r))
  if (!(n >= 5 && n <= 100)) throw new Bad('Ratings go from 0.5 to 10')
  return n
}
const text = (s, max = 20_000) => (s === null || s === undefined ? null : String(s).trim().slice(0, max) || null)
const int = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Math.trunc(Number(v)))
export const sortTitle = t => t.replace(/^(the|a|an)\s+(?=\S)/i, '')

// ---------- reading ----------

export const library = () => JSON.parse(libraryJson())

export function getItem(id) {
  const row = q('SELECT * FROM items WHERE id = ?').get(id)
  if (!row) throw new Bad('That title is not in your library', 404)
  for (const c of JSON_COLS) row[c] = JSON.parse(row[c])
  return row
}

export function detail(id) {
  const item = getItem(id)
  item.tags = q('SELECT tag FROM item_tags WHERE item_id = ? ORDER BY tag').all(id).map(r => r.tag)
  item.lists = q('SELECT list_id AS id FROM list_items WHERE item_id = ?').all(id).map(r => r.id)
  item.logs = q(`SELECT l.*, e.season, e.number, e.title AS episode FROM logs l LEFT JOIN episodes e ON e.id = l.episode_id
                 WHERE l.item_id = ? ORDER BY l.day IS NULL, l.day DESC, l.id DESC LIMIT 500`).all(id)
  item.minutes = q(`SELECT sum(minutes) AS m FROM logs WHERE item_id = ? AND kind = 'session'`).get(id).m || 0
  if (item.type === 'show')
    item.episodes = q('SELECT * FROM episodes WHERE item_id = ? ORDER BY season = 0, season, number').all(id)
  return item
}

export function findExisting({ type, imdb, tvmaze, steam, wikidata, title, year }) {
  for (const [col, v] of [['imdb', imdb], ['tvmaze', tvmaze], ['steam', steam], ['wikidata', wikidata]]) {
    if (!v) continue
    const r = q(`SELECT id, deleted_at FROM items WHERE ${col} = ? ORDER BY deleted_at IS NOT NULL`).get(v)
    if (r) return r
  }
  if (!title) return null
  // Same type, title and year (off by one is common between sources), unless their ids disagree.
  return q(`SELECT id, deleted_at FROM items
            WHERE type = ?1 AND sort_title = ?2 COLLATE NOCASE AND (?3 IS NULL OR year IS NULL OR abs(year - ?3) <= 1)
              AND (?4 IS NULL OR imdb IS NULL OR imdb = ?4) AND (?5 IS NULL OR steam IS NULL OR steam = ?5)
            ORDER BY deleted_at IS NOT NULL LIMIT 1`)
    .get(type, sortTitle(title), year ?? null, imdb ?? null, steam ?? null) ?? null
}

// ---------- items ----------

const INSERTABLE = ['original', 'year', 'release_date', 'end_date', 'runtime', 'overview', 'studio', 'state', 'ext_rating',
  'imdb', 'tvmaze', 'tvdb', 'tmdb', 'steam', 'wikidata', 'owned_path', 'platform']

/** Add a title. Returns { id, created }. An existing match is reused; a trashed one is restored. */
export function addItem(input) {
  if (!TYPES.includes(input.type)) throw new Bad('Unknown type')
  const title = text(input.title, 500)
  if (!title) throw new Bad('A title is required')
  return tx(() => {
    const old = findExisting({ ...input, title, year: int(input.year) })
    if (old) {
      if (old.deleted_at) q('UPDATE items SET deleted_at = NULL, updated_at = ? WHERE id = ?').run(now(), old.id)
      touch(old.id)
      return { id: Number(old.id), created: !!old.deleted_at }
    }
    const cols = ['type', 'title', 'sort_title', 'added_at', 'updated_at']
    const vals = [input.type, title, sortTitle(title), input.added_at || now(), now()]
    for (const c of INSERTABLE) {
      if (input[c] === undefined || input[c] === null || input[c] === '') continue
      cols.push(c)
      vals.push(['year', 'runtime', 'ext_rating', 'tvmaze', 'tvdb', 'tmdb', 'steam'].includes(c) ? int(input[c]) : text(input[c]))
    }
    for (const c of ['genres', 'creators', 'platforms', 'cast_list']) {
      if (Array.isArray(input[c]) && input[c].length) { cols.push(c); vals.push(JSON.stringify(input[c].slice(0, 60).map(String))) }
    }
    const id = Number(q(`INSERT INTO items(${cols}) VALUES (${cols.map(() => '?')})`).run(...vals).lastInsertRowid)
    touch(id)
    return { id, created: true }
  })
}

const EDITABLE = {
  title: v => text(v, 500) || (() => { throw new Bad('A title is required') })(),
  original: v => text(v, 500),
  year: int, runtime: int,
  release_date: cleanDay, end_date: cleanDay,
  overview: v => text(v), studio: v => text(v, 300),
  genres: arr, creators: arr, cast_list: arr, platforms: arr,
}
function arr(v) {
  if (!Array.isArray(v)) throw new Bad('Expected a list')
  return JSON.stringify([...new Set(v.map(x => String(x).trim()).filter(Boolean))].slice(0, 60))
}
const PERSONAL = {
  rating: cleanRating,
  favorite: v => (v ? 1 : 0),
  review: v => text(v),
  platform: v => text(v, 100),
  started_at: cleanDay, finished_at: cleanDay,
}

/** Edit a title. Facts edited by hand are locked, so background refreshes never overwrite them. */
export function patchItem(id, patch) {
  return tx(() => {
    const item = getItem(id)
    const set = {}
    const locked = new Set(item.locked)
    for (const k in patch) {
      if (EDITABLE[k]) { set[k] = EDITABLE[k](patch[k]); locked.add(k) }
      else if (PERSONAL[k]) set[k] = PERSONAL[k](patch[k])
    }
    if (set.title) set.sort_title = sortTitle(set.title)
    if (locked.size !== item.locked.length) set.locked = JSON.stringify([...locked])
    if (patch.unlock) set.locked = '[]'
    if (patch.status !== undefined && patch.status !== item.status) Object.assign(set, statusChange(item, patch.status, set))
    write(id, set)
    if (patch.tags) setTags(id, patch.tags)
    touch(id)
  })
}

function write(id, set) {
  const keys = Object.keys(set)
  if (!keys.length) return
  q(`UPDATE items SET ${keys.map(k => `${k} = ?`)}, updated_at = ? WHERE id = ?`).run(...keys.map(k => set[k]), now(), id)
}

function statusChange(item, status, set = {}) {
  if (!STATUSES.includes(status)) throw new Bad('Unknown status')
  const out = { status }
  const today = day()
  if (status === 'active' && !item.started_at && !set.started_at) out.started_at = today
  if (status === 'done' && !item.finished_at && !('finished_at' in set)) out.finished_at = today
  if (status === 'active') out.finished_at = null
  return out
}

function setTags(id, tags) {
  q('DELETE FROM item_tags WHERE item_id = ?').run(id)
  for (const t of new Set(tags.map(t => String(t).trim().replace(/^#/, '').slice(0, 60)).filter(Boolean)))
    q('INSERT OR IGNORE INTO item_tags(item_id, tag) VALUES (?, ?)').run(id, t)
}

/** The parts of a title that recording something can change. Undo hands them back to putBack. */
export function standing(id) {
  const { status, rating, started_at, finished_at } = getItem(id)
  return { status, rating, started_at, finished_at }
}
function putBack(id, was) {
  if (!STATUSES.includes(was.status)) throw new Bad('Unknown status')
  write(id, { status: was.status, rating: cleanRating(was.rating), started_at: cleanDay(was.started_at), finished_at: cleanDay(was.finished_at) })
}

/** One change to many titles at once, in one step. Returns how each stood before, for undo. */
export function bulk(ids, { status, tag, list, remove, restore, back }) {
  if (back) ids = back.map(b => b.id)
  if (!Array.isArray(ids) || !ids.length || ids.length > 50_000) throw new Bad('No titles given')
  ids = [...new Set(ids.map(Number))].filter(id => q('SELECT 1 FROM items WHERE id = ?').get(id))
  return tx(() => {
    const was = []
    if (list) {
      const have = q('SELECT item_id FROM list_items WHERE list_id = ? ORDER BY position').all(list).map(r => r.item_id)
      setListItems(list, [...have, ...ids])
    }
    const named = text(tag, 60)?.replace(/^#/, '')
    for (const id of ids) {
      if (status) { was.push({ id, ...standing(id) }); patchItem(id, { status }) }
      if (named) { q('INSERT OR IGNORE INTO item_tags(item_id, tag) VALUES (?, ?)').run(id, named); touch(id) }
      if (remove) trashItem(id)
      if (restore) restoreItem(id)
    }
    for (const b of back || []) if (ids.includes(b.id)) { putBack(b.id, b); touch(b.id) }
    return { changed: ids.length, was }
  })
}

const IDS = ['imdb', 'tvmaze', 'tvdb', 'tmdb', 'steam', 'wikidata']

/** Point a title at the right source when it was matched to the wrong one. What the user recorded stays. */
export function rematch(id, c) {
  return tx(() => {
    const item = getItem(id)
    const title = text(c.title, 500)
    if (!title) throw new Bad('A title is required')
    for (const k of IDS) {
      const twin = c[k] && q(`SELECT id FROM items WHERE ${k} = ? AND id <> ? AND type = ? AND deleted_at IS NULL`).get(c[k], id, item.type)
      if (twin) throw Object.assign(new Bad('That one is already in your library', 409), { twin: twin.id })
    }
    const set = { title, sort_title: sortTitle(title), year: int(c.year), original: null, release_date: null, end_date: null, runtime: null, overview: null,
      studio: null, state: null, ext_rating: null, genres: '[]', creators: '[]', cast_list: '[]', platforms: '[]', backdrop: null, refreshed_at: null, refresh_fails: 0,
      locked: JSON.stringify(item.locked.filter(k => k === 'poster')) }
    if (!item.locked.includes('poster')) set.poster = null
    for (const k of IDS) set[k] = c[k] ? (typeof item[k] === 'number' || ['tvmaze', 'tvdb', 'tmdb', 'steam'].includes(k) ? int(c[k]) : text(c[k], 40)) : null
    write(id, set)
    q('DELETE FROM episodes WHERE item_id = ? AND watched = 0 AND rating IS NULL').run(id)
    recount(id)
    touch(id)
  })
}

const AHEAD = { planned: 0, dropped: 1, paused: 2, active: 3, done: 4 }

/** Fold one title into another: history, episodes, notes, tags and lists move over, then the first one goes. */
export function mergeItems(from, into) {
  if (from === into) throw new Bad('Pick two different titles')
  return tx(() => {
    const a = getItem(from), b = getItem(into)
    if (a.type !== b.type) throw new Bad('Only titles of the same kind can be merged')
    for (const e of q('SELECT * FROM episodes WHERE item_id = ? AND (watched > 0 OR rating IS NOT NULL)').all(from)) {
      const t = ensureEpisode(into, e.season, e.number, e)
      // The same episode on the same day is one viewing that both copies knew about.
      q(`DELETE FROM logs WHERE episode_id = ?1 AND EXISTS (SELECT 1 FROM logs o WHERE o.episode_id = ?2 AND o.day IS logs.day)`).run(e.id, t.id)
      q('UPDATE logs SET item_id = ?, episode_id = ? WHERE episode_id = ?').run(into, t.id, e.id)
      q(`UPDATE episodes SET rating = coalesce(rating, ?2), watched = max((SELECT count(*) FROM logs WHERE episode_id = ?1), watched > 0, ?3),
         watched_on = (SELECT max(day) FROM logs WHERE episode_id = ?1) WHERE id = ?1`).run(t.id, e.rating, e.watched ? 1 : 0)
    }
    q(`DELETE FROM logs WHERE item_id = ?1 AND kind IN ('watch','finish') AND EXISTS (SELECT 1 FROM logs o WHERE o.item_id = ?2 AND o.kind = logs.kind AND (o.day IS logs.day OR logs.day IS NULL))`).run(from, into)
    q('UPDATE logs SET item_id = ? WHERE item_id = ?').run(into, from)
    q('INSERT OR IGNORE INTO item_tags(item_id, tag) SELECT ?, tag FROM item_tags WHERE item_id = ?').run(into, from)
    q('UPDATE OR IGNORE list_items SET item_id = ? WHERE item_id = ?').run(into, from)
    const set = {}
    for (const k of ['rating', 'platform', 'owned_path', 'poster', 'backdrop', ...IDS]) if (b[k] === null && a[k] !== null) set[k] = a[k]
    if (a.review) set.review = b.review && b.review !== a.review ? `${b.review}\n\n${a.review}` : a.review
    if (a.favorite) set.favorite = 1
    if (AHEAD[a.status] > AHEAD[b.status]) set.status = a.status
    const dates = k => [a[k], b[k]].filter(Boolean).sort()
    if (dates('started_at').length) set.started_at = dates('started_at')[0]
    if (dates('finished_at').length && (set.status || b.status) === 'done') set.finished_at = dates('finished_at').at(-1)
    set.added_at = Math.min(a.added_at, b.added_at)
    write(into, set)
    q('DELETE FROM items WHERE id = ?').run(from)
    recount(into)
    touch(from, into)
    changed('lists')
  })
}

/** Titles that look like the same thing twice: a shared id, or the same name and year. */
export function duplicates() {
  const pairs = q(`
    SELECT a.id AS a, b.id AS b FROM items a JOIN items b ON b.type = a.type AND b.sort_title = a.sort_title COLLATE NOCASE AND b.id > a.id AND b.year IS a.year
      AND (a.imdb IS NULL OR b.imdb IS NULL OR a.imdb = b.imdb) AND (a.steam IS NULL OR b.steam IS NULL OR a.steam = b.steam)
    WHERE a.deleted_at IS NULL AND b.deleted_at IS NULL
    ${IDS.filter(k => k !== 'tvdb' && k !== 'tmdb').map(k => `UNION SELECT a.id, b.id FROM items a JOIN items b ON b.${k} = a.${k} AND b.type = a.type AND b.id > a.id
      WHERE a.${k} IS NOT NULL AND b.${k} IS NOT NULL AND a.deleted_at IS NULL AND b.deleted_at IS NULL`).join(' ')} LIMIT 100`).all()
  return pairs.map(p => [p.a, p.b])
}

export const trash = () => q('SELECT id, type, title, year, poster, deleted_at AS at FROM items WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 200').all()

export function trashItem(id) {
  getItem(id)
  q('UPDATE items SET deleted_at = ? WHERE id = ?').run(now(), id)
  touch(id)
}
export function restoreItem(id) {
  getItem(id)
  q('UPDATE items SET deleted_at = NULL WHERE id = ?').run(id)
  touch(id)
}

// ---------- episodes ----------

/**
 * Recount episodes and work out the next one. If a finished show was fully caught up and
 * new episodes have since aired, it goes back to "active" so it shows up again.
 */
export function recount(id, { today = day(), quiet = false } = {}) {
  const i = q(`SELECT id, type, status, state, ep_total, ep_aired, ep_watched, next_ep, finished_at FROM items WHERE id = ?`).get(id)
  if (!i || i.type !== 'show') return
  const c = q(`SELECT count(*) AS total, coalesce(sum(airdate IS NULL OR airdate <= ?1 OR watched > 0), 0) AS aired,
                      coalesce(sum(watched > 0), 0) AS watched
               FROM episodes WHERE item_id = ?2 AND season > 0`).get(today, id)
  // Next = first unwatched after the furthest watched one; otherwise the first unwatched.
  const last = q(`SELECT season, number FROM episodes WHERE item_id = ? AND season > 0 AND watched > 0
                  ORDER BY season DESC, number DESC LIMIT 1`).get(id)
  const next = (last && q(`SELECT id FROM episodes WHERE item_id = ? AND watched = 0 AND (season, number) > (?, ?)
                           ORDER BY season, number LIMIT 1`).get(id, last.season, last.number))
    || q(`SELECT id FROM episodes WHERE item_id = ? AND season > 0 AND watched = 0 ORDER BY season, number LIMIT 1`).get(id)
  const wasCaughtUp = i.ep_watched > 0 && i.ep_watched >= i.ep_aired
  let { status, finished_at } = i
  if (status === 'done' && wasCaughtUp && c.aired > c.watched) { status = 'active'; finished_at = null }
  const nextId = next ? next.id : null
  if (c.total === i.ep_total && c.aired === i.ep_aired && c.watched === i.ep_watched && nextId === i.next_ep && status === i.status) return
  q('UPDATE items SET ep_total = ?, ep_aired = ?, ep_watched = ?, next_ep = ?, status = ?, finished_at = ? WHERE id = ?')
    .run(c.total, c.aired, c.watched, nextId, status, finished_at, id)
  if (!quiet) touch(id)
}

export function recountAll() {
  tx(() => { for (const { id } of q(`SELECT id FROM items WHERE type = 'show'`).all()) recount(id) })
}

/**
 * Mark episodes watched or unwatched.
 * when: 'YYYY-MM-DD', 'aired' (use each episode's air date) or null (watched, date unknown).
 */
export function watchEpisodes(itemId, ids, { watched = true, when = day(), again = false, source = null, was = null } = {}) {
  if (!Array.isArray(ids) || !ids.length) throw new Bad('No episodes given')
  if (when !== 'aired') when = cleanDay(when)
  return tx(() => {
    const item = getItem(itemId)
    let n = 0, latest = null
    for (const eid of ids) {
      const e = q('SELECT id, airdate, watched FROM episodes WHERE id = ? AND item_id = ?').get(eid, itemId)
      if (!e) continue
      if (!watched) {
        if (!e.watched) continue
        q('UPDATE episodes SET watched = 0, watched_on = NULL WHERE id = ?').run(eid)
        q(`DELETE FROM logs WHERE episode_id = ? AND kind = 'episode'`).run(eid)
        n++
        continue
      }
      if (e.watched && !again) continue
      const d = when === 'aired' ? e.airdate : when
      q('UPDATE episodes SET watched = watched + 1, watched_on = ? WHERE id = ?').run(d, eid)
      q(`INSERT INTO logs(item_id, episode_id, kind, day, source, created_at) VALUES (?, ?, 'episode', ?, ?, ?)`).run(itemId, eid, d, source, now())
      if (d && (!latest || d > latest)) latest = d
      n++
    }
    if (n && watched && ['planned', 'paused', 'dropped'].includes(item.status))
      write(itemId, { status: 'active', started_at: item.started_at || latest })
    recount(itemId)
    if (n && watched) {
      const a = getItem(itemId)
      if (a.status === 'active' && a.state === 'Ended' && a.ep_total && a.ep_watched >= a.ep_total)
        write(itemId, { status: 'done', finished_at: latest })
    } else if (n && was) putBack(itemId, was)
    else if (n && item.status === 'done') write(itemId, { status: 'active', finished_at: null })
    if (n) { q('UPDATE items SET updated_at = ? WHERE id = ?').run(now(), itemId); touch(itemId) }
    return n
  })
}

export function rateEpisode(id, rating) {
  const e = q('SELECT item_id FROM episodes WHERE id = ?').get(id)
  if (!e) throw new Bad('Episode not found', 404)
  q('UPDATE episodes SET rating = ? WHERE id = ?').run(cleanRating(rating), id)
  touch(e.item_id)
}

/** Merge a fresh episode list from a metadata source, keeping everything the user recorded. */
export function mergeEpisodes(itemId, list) {
  if (!list?.length) return
  tx(() => {
    const seen = new Set()
    const up = q(`INSERT INTO episodes(item_id, season, number, title, airdate, runtime, overview) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(item_id, season, number) DO UPDATE SET title = coalesce(excluded.title, title),
        airdate = coalesce(excluded.airdate, airdate), runtime = coalesce(excluded.runtime, runtime), overview = coalesce(excluded.overview, overview)`)
    for (const e of list) {
      if (!Number.isInteger(e.season) || !Number.isInteger(e.number)) continue
      seen.add(`${e.season}x${e.number}`)
      up.run(itemId, e.season, e.number, text(e.title, 300), isDay(e.airdate) ? e.airdate : null, int(e.runtime), text(e.overview, 4000))
    }
    for (const e of q('SELECT id, season, number FROM episodes WHERE item_id = ? AND watched = 0 AND season > 0 AND rating IS NULL').all(itemId))
      if (!seen.has(`${e.season}x${e.number}`)) q('DELETE FROM episodes WHERE id = ?').run(e.id)
    recount(itemId)
  })
}

/** Find or create an episode, used by imports and media-server scrobbles. */
export function ensureEpisode(itemId, season, number, extra = {}) {
  q(`INSERT INTO episodes(item_id, season, number, title, airdate) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
    .run(itemId, season, number, text(extra.title, 300), isDay(extra.airdate) ? extra.airdate : null)
  return q('SELECT id, watched, watched_on FROM episodes WHERE item_id = ? AND season = ? AND number = ?').get(itemId, season, number)
}

// ---------- logs ----------

/** Record a viewing, a finished playthrough or a play session. */
export function addLog(itemId, input) {
  return tx(() => {
    const item = getItem(itemId)
    const kind = input.kind || (item.type === 'movie' ? 'watch' : item.type === 'game' ? 'session' : 'finish')
    if (!['watch', 'session', 'finish'].includes(kind)) throw new Bad('Unknown log type')
    const d = input.day === undefined ? day() : cleanDay(input.day)
    const minutes = int(input.minutes)
    if (kind === 'session' && !(minutes > 0 && minutes <= 100_000)) throw new Bad('How long did you play?')
    const rating = cleanRating(input.rating)
    const { lastInsertRowid } = q(`INSERT INTO logs(item_id, kind, day, minutes, rating, note, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(itemId, kind, d, minutes, rating, text(input.note), text(input.source, 40), now())
    const set = {}
    if (rating && (input.setRating !== false)) set.rating = rating
    if (kind === 'session') {
      if (['planned', 'paused', 'dropped'].includes(item.status)) Object.assign(set, { status: 'active', started_at: item.started_at || d })
    } else {
      set.status = 'done'
      set.started_at = item.started_at || d
      if (!item.finished_at || (d && d > item.finished_at)) set.finished_at = d
    }
    write(itemId, set)
    touch(itemId)
    return Number(lastInsertRowid)
  })
}

export function patchLog(id, input) {
  const l = q('SELECT * FROM logs WHERE id = ?').get(id)
  if (!l) throw new Bad('Entry not found', 404)
  const next = {
    day: 'day' in input ? cleanDay(input.day) : l.day,
    minutes: 'minutes' in input ? int(input.minutes) : l.minutes,
    rating: 'rating' in input ? cleanRating(input.rating) : l.rating,
    note: 'note' in input ? text(input.note) : l.note,
  }
  tx(() => {
    q('UPDATE logs SET day = ?, minutes = ?, rating = ?, note = ? WHERE id = ?').run(next.day, next.minutes, next.rating, next.note, id)
    if (l.episode_id) q('UPDATE episodes SET watched_on = ? WHERE id = ?').run(next.day, l.episode_id)
    if (l.kind === 'watch' || l.kind === 'finish')
      q(`UPDATE items SET finished_at = (SELECT max(day) FROM logs WHERE item_id = ?1 AND kind IN ('watch','finish')) WHERE id = ?1`).run(l.item_id)
  })
  touch(l.item_id)
}

/** Delete an entry. With `was`, the title also goes back to how it stood before the entry was made. */
export function deleteLog(id, was = null) {
  const l = q('SELECT * FROM logs WHERE id = ?').get(id)
  if (!l) throw new Bad('Entry not found', 404)
  tx(() => {
    q('DELETE FROM logs WHERE id = ?').run(id)
    if (l.episode_id) {
      q('UPDATE episodes SET watched = max(watched - 1, 0), watched_on = (SELECT max(day) FROM logs WHERE episode_id = ?1) WHERE id = ?1').run(l.episode_id)
      recount(l.item_id)
    } else if (l.kind !== 'session') {
      q(`UPDATE items SET finished_at = (SELECT max(day) FROM logs WHERE item_id = ?1 AND kind IN ('watch','finish')) WHERE id = ?1`).run(l.item_id)
    }
    if (was) putBack(l.item_id, was)
  })
  touch(l.item_id)
}

/** Diary, newest first. Episodes of one show on one day are folded into a single entry. */
export function diary({ before = null, limit = 60, type = null, find = null } = {}) {
  find = text(find, 100) && `%${text(find, 100).replace(/[\\%_]/g, '\\$&')}%`
  limit = Math.min(Math.max(int(limit) || 60, 1), 200)
  const [bDay, bId] = String(before || '9999-99-99_9007199254740991').split('_')
  // Look only as far back as needed: enough raw entries for a page, however long the history is.
  const from = q('SELECT day FROM logs WHERE day <= ? ORDER BY day DESC LIMIT 1 OFFSET ?')
  let rows = []
  for (let reach = limit * 3; ; reach *= 8) {
    const floor = from.get(bDay, reach)?.day ?? ''
    rows = diaryRows(bDay, Number(bId), limit, type, floor, find)
    if (rows.length === limit || !floor) break
  }
  const tail = rows.at(-1)
  return { entries: rows, next: rows.length === limit ? `${tail.day}_${tail.id}` : null }
}
const ENTRY = `SELECT max(l.id) AS id, l.item_id AS itemId, l.kind, l.day, count(*) AS count, sum(l.minutes) AS minutes,
           max(l.rating) AS rating, max(l.note) AS note, i.type, i.title, i.year, i.poster, i.rating AS itemRating,
           min(e.season * 10000 + e.number) AS first, max(e.season * 10000 + e.number) AS final,
           CASE WHEN count(*) = 1 THEN e.title END AS episode,
           CASE WHEN l.kind IN ('watch','finish') THEN (SELECT count(*) FROM logs p WHERE p.item_id = l.item_id AND p.kind = l.kind
             AND (p.day < l.day OR (p.day = l.day AND p.id < l.id) OR p.day IS NULL)) END AS earlier
    FROM logs l JOIN items i ON i.id = l.item_id LEFT JOIN episodes e ON e.id = l.episode_id`
const PER = `GROUP BY l.day, l.item_id, l.kind, CASE WHEN l.kind = 'episode' THEN 0 ELSE l.id END`
const diaryRows = (...args) => q(`${ENTRY}
    WHERE l.day IS NOT NULL AND i.deleted_at IS NULL AND l.day BETWEEN ?5 AND ?1 AND (?4 IS NULL OR i.type = ?4)
      AND (?6 IS NULL OR i.title LIKE ?6 ESCAPE '\\' OR i.original LIKE ?6 ESCAPE '\\' OR l.note LIKE ?6 ESCAPE '\\' OR (l.kind IN ('watch','finish') AND i.review LIKE ?6 ESCAPE '\\'))
    ${PER}
    HAVING (l.day, max(l.id)) < (?1, ?2)
    ORDER BY l.day DESC, max(l.id) DESC LIMIT ?3`).all(...args)

/** What was recorded on this date in earlier years, films and finished games first. */
export function onThisDay(limit = 4) {
  const today = day()
  const first = q('SELECT min(day) AS d FROM logs').get().d
  if (!first) return []
  const dates = []
  for (let y = Number(today.slice(0, 4)) - 1; y >= Number(first.slice(0, 4)); y--) dates.push(`${y}${today.slice(4)}`)
  return q(`${ENTRY} WHERE i.deleted_at IS NULL AND l.day IN (SELECT value FROM json_each(?)) ${PER}
    ORDER BY l.kind IN ('watch','finish') DESC, coalesce(l.rating, i.rating) DESC, l.day DESC LIMIT ?`).all(JSON.stringify(dates), limit)
}

/** How much was finished this year, for the yearly goals. Cheap enough to ask on every visit. */
export function yearSoFar(year = day().slice(0, 4)) {
  const out = { movie: 0, show: 0, game: 0 }
  for (const r of q(`SELECT i.type, count(DISTINCT i.id) AS n FROM logs l JOIN items i ON i.id = l.item_id AND i.deleted_at IS NULL
      WHERE l.day BETWEEN ?1 || '-01-01' AND ?1 || '-12-31' AND l.kind IN ('watch','finish') AND i.type <> 'show' GROUP BY i.type`).all(year)) out[r.type] = r.n
  out.show = q(`SELECT count(*) AS n FROM items WHERE type = 'show' AND status = 'done' AND deleted_at IS NULL AND finished_at BETWEEN ?1 || '-01-01' AND ?1 || '-12-31'`).get(year).n
  return out
}

// ---------- lists ----------

export function lists() {
  const all = q('SELECT id, name, description, updated_at AS updated FROM lists ORDER BY name COLLATE NOCASE').all()
  const map = new Map(all.map(l => [l.id, Object.assign(l, { items: [] })]))
  for (const r of q(`SELECT li.list_id, li.item_id FROM list_items li JOIN items i ON i.id = li.item_id
                     WHERE i.deleted_at IS NULL ORDER BY li.list_id, li.position`).all()) map.get(r.list_id).items.push(r.item_id)
  return all
}
export function saveList(id, { name, description }) {
  name = text(name, 200)
  if (!name) throw new Bad('Give the list a name')
  description = text(description, 2000)
  if (id) q('UPDATE lists SET name = ?, description = ?, updated_at = ? WHERE id = ?').run(name, description, now(), id)
  else id = Number(q('INSERT INTO lists(name, description, created_at, updated_at) VALUES (?, ?, ?, ?)').run(name, description, now(), now()).lastInsertRowid)
  changed('lists')
  return id
}
export function deleteList(id) {
  q('DELETE FROM lists WHERE id = ?').run(id)
  changed('lists')
}
export function setListItems(id, ids) {
  if (!q('SELECT 1 FROM lists WHERE id = ?').get(id)) throw new Bad('List not found', 404)
  if (!Array.isArray(ids)) throw new Bad('Expected a list')
  tx(() => {
    q('DELETE FROM list_items WHERE list_id = ?').run(id)
    ;[...new Set(ids.map(Number))].forEach((item, n) =>
      q('INSERT INTO list_items(list_id, item_id, position) SELECT ?, id, ? FROM items WHERE id = ?').run(id, n, item))
    q('UPDATE lists SET updated_at = ? WHERE id = ?').run(now(), id)
  })
  changed('lists')
}

// ---------- calendar and stats ----------

const daysAway = n => day(new Date(Date.now() + n * 864e5))
/** Dated episodes and releases around today for titles being followed. Of a show not started yet, only season openers count. */
export function calendar(from = daysAway(-7), to = daysAway(120), limit = 400) {
  const episodes = q(`
    SELECT e.id, e.item_id AS itemId, e.season, e.number, e.title, e.airdate AS day, e.watched FROM episodes e JOIN items i ON i.id = e.item_id
    WHERE e.airdate BETWEEN ? AND ? AND i.deleted_at IS NULL AND (i.status IN ('active','done') OR (i.status = 'planned' AND e.number = 1)) AND e.season > 0
    ORDER BY e.airdate, i.sort_title, e.number LIMIT ?`).all(from, to, limit)
  const releases = q(`
    SELECT id AS itemId, release_date AS day FROM items
    WHERE type <> 'show' AND deleted_at IS NULL AND status = 'planned' AND release_date BETWEEN ? AND ? ORDER BY release_date LIMIT ?`).all(from, to, limit)
  return { today: day(), episodes, releases }
}

const MIN = `CASE l.kind WHEN 'session' THEN l.minutes WHEN 'episode' THEN coalesce(e.runtime, i.runtime, 0)
             WHEN 'watch' THEN coalesce(l.minutes, i.runtime, 0) ELSE 0 END`
let statsCache = { rev: null, map: new Map() }

export function stats(year = null) {
  if (statsCache.rev !== rev() + day()) statsCache = { rev: rev() + day(), map: new Map() }
  const hit = statsCache.map.get(year)
  if (hit) return hit
  const lo = year ? `${year}-01-01` : '0000', hi = year ? `${year}-12-31` : '9999'
  const from = `FROM logs l JOIN items i ON i.id = l.item_id AND i.deleted_at IS NULL LEFT JOIN episodes e ON e.id = l.episode_id
                WHERE ((l.day BETWEEN ?1 AND ?2) OR (?1 = '0000' AND l.day IS NULL))`
  const totals = q(`SELECT i.type, sum(${MIN}) AS minutes, sum(l.kind = 'episode') AS episodes, sum(l.kind = 'session') AS sessions,
      count(DISTINCT CASE WHEN l.kind IN ('watch','finish') THEN i.id END) AS finished, sum(l.kind = 'watch') AS watches,
      count(DISTINCT i.id) AS titles ${from} GROUP BY i.type`).all(lo, hi)
  // Shows are finished by ticking their last episode, so count them by finish date instead of by log entry.
  const shows = q(`SELECT count(*) AS n FROM items WHERE type = 'show' AND status = 'done' AND deleted_at IS NULL AND (?1 = '0000' OR finished_at BETWEEN ?1 AND ?2)`).get(lo, hi).n
  for (const t of totals) if (t.type === 'show') t.finished = shows
  const days = q(`SELECT l.day, count(*) AS n, sum(${MIN}) AS minutes ${from} AND l.day IS NOT NULL GROUP BY l.day ORDER BY l.day`).all(lo, hi)
  const months = q(`SELECT substr(l.day, 1, ${year ? 7 : 4}) AS period, i.type, sum(${MIN}) AS minutes ${from} AND l.day IS NOT NULL
                    GROUP BY 1, 2 ORDER BY 1`).all(lo, hi)
  const inScope = `i.deleted_at IS NULL AND (?1 = '0000' OR EXISTS (SELECT 1 FROM logs l WHERE l.item_id = i.id AND l.day BETWEEN ?1 AND ?2))`
  const ratings = q(`SELECT i.type, max(1, (i.rating + 5) / 10) AS score, count(*) AS n FROM items i
                     WHERE i.rating IS NOT NULL AND ${inScope} GROUP BY 1, 2`).all(lo, hi)
  const top = col => q(`SELECT g.value AS name, count(*) AS n, round(avg(i.rating)) AS rating FROM items i, json_each(i.${col}) g
                        WHERE (i.status <> 'planned') AND ${inScope} GROUP BY g.value COLLATE NOCASE ORDER BY n DESC, rating DESC LIMIT 12`).all(lo, hi)
  const best = q(`SELECT i.id FROM items i WHERE i.rating >= 70 AND ${inScope} ORDER BY i.rating DESC, i.favorite DESC, i.finished_at DESC LIMIT 12`).all(lo, hi).map(r => r.id)
  const decades = q(`SELECT i.year / 10 * 10 AS decade, count(*) AS n FROM items i WHERE i.year IS NOT NULL AND i.status <> 'planned' AND ${inScope}
                     GROUP BY 1 ORDER BY 1`).all(lo, hi)
  const statuses = q(`SELECT type, status, count(*) AS n FROM items WHERE deleted_at IS NULL GROUP BY 1, 2`).all()
  const years = q(`SELECT DISTINCT substr(day, 1, 4) AS y FROM logs WHERE day IS NOT NULL ORDER BY 1 DESC`).all().map(r => Number(r.y))
  let streak = 0, run = 0, prev = 0
  for (const d of days) {
    const t = Date.parse(d.day) / 864e5
    run = t === prev + 1 ? run + 1 : 1
    prev = t
    streak = Math.max(streak, run)
  }
  const out = { year, totals, days, months, ratings, genres: top('genres'), creators: top('creators'), best, decades, statuses, years, streak }
  statsCache.map.set(year, out)
  return out
}

export { db }
