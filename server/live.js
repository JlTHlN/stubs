import { q } from './db.js'

/**
 * Live updates. Every mutation calls touch(id) or changed(kind). Changes made in the
 * same moment are merged and pushed to all open screens over Server-Sent Events, with
 * the new library rows included so clients do not have to ask again.
 */
const epoch = Date.now().toString(36)
let counter = 0
export const rev = () => `${epoch}.${counter}`

const clients = new Set()
let dirty = new Set()
let kinds = new Set()
let timer = null

export const COMPACT = `
  SELECT i.id, i.type, i.title, i.sort_title AS sort, i.year, i.release_date AS released, i.runtime, i.genres,
         i.platforms, i.state, i.ext_rating AS ext, i.poster, i.status, i.rating, i.favorite, i.platform,
         i.owned_path IS NOT NULL AS owned, i.finished_at AS finished, i.added_at AS added, i.updated_at AS updated,
         i.ep_total AS epTotal, i.ep_aired AS epAired, i.ep_watched AS epWatched,
         n.id AS nextId, n.season AS nextSeason, n.number AS nextNumber, n.title AS nextTitle, n.airdate AS nextAir,
         (SELECT json_group_array(tag) FROM item_tags WHERE item_id = i.id) AS tags,
         (SELECT sum(minutes) FROM logs WHERE item_id = i.id AND kind = 'session') AS minutes,
         (SELECT max(day) FROM logs WHERE item_id = i.id) AS last
  FROM items i LEFT JOIN episodes n ON n.id = i.next_ep
  WHERE i.deleted_at IS NULL`

/** Row for the client: JSON columns parsed, empty values left out to keep the payload small. */
export function compact(row) {
  const o = {}
  for (const k in row) {
    let v = row[k]
    if (k === 'genres' || k === 'platforms' || k === 'tags') {
      if (v === '[]') continue
      v = JSON.parse(v)
    }
    if (v === null || v === 0 || v === '') continue
    o[k] = v
  }
  return o
}

/** The library as ready-made JSON per title. Only titles that changed are read again. */
const rows = new Map()
const stale = new Set()
let filled = false
export function libraryJson() {
  if (!filled) {
    for (const row of q(COMPACT).iterate()) rows.set(row.id, JSON.stringify(compact(row)))
    filled = true
  } else for (const id of stale) {
    const row = q(`${COMPACT} AND i.id = ?`).get(id)
    if (row) rows.set(id, JSON.stringify(compact(row)))
    else rows.delete(id)
  }
  stale.clear()
  return `[${[...rows.values()].join(',')}]`
}

export function touch(...ids) {
  for (const id of ids) { dirty.add(id); stale.add(id) }
  schedule()
}
export function changed(kind) {
  kinds.add(kind)
  schedule()
}
function schedule() {
  counter++
  timer ??= setTimeout(flush, 40)
}

function flush() {
  timer = null
  const ids = [...dirty]
  const what = [...kinds]
  dirty = new Set()
  kinds = new Set()
  if (!clients.size) return
  const msg = { rev: rev(), kinds: what }
  if (ids.length > 200) msg.reload = true
  else if (ids.length) {
    const found = new Map()
    for (const id of ids) {
      const row = q(`${COMPACT} AND i.id = ?`).get(id)
      if (row) found.set(id, compact(row))
    }
    msg.items = [...found.values()]
    msg.removed = ids.filter(id => !found.has(id))
    msg.ids = ids
  }
  send('change', msg)
}

export function send(event, data) {
  const text = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  for (const res of clients) res.write(text)
}

export function subscribe(req, res, extra = {}) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  })
  res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ rev: rev(), ...extra })}\n\n`)
  clients.add(res)
  const done = () => clients.delete(res)
  req.on('close', done)
  res.on('error', done)
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n') }, 25_000).unref()

export function closeClients() {
  for (const res of clients) res.end()
  clients.clear()
}
