import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './helper.js'
sandbox()
const store = await import('../server/store.js')
const { q, setSetting } = await import('../server/db.js')
const { day } = await import('../server/config.js')
const { addDays } = { addDays: n => day(new Date(Date.now() + n * 864e5)) }
setSetting('online', false)

const eps = (from, n, gap = 7) => Array.from({ length: n }, (_, k) => ({ season: 1, number: k + 1, title: `E${k + 1}`, airdate: addDays(from + k * gap) }))
const ids = id => store.detail(id).episodes.map(e => e.id)

test('adding the same title twice reuses it', () => {
  const a = store.addItem({ type: 'movie', title: 'Heat', year: 1995, imdb: 'tt0113277' })
  assert.equal(store.addItem({ type: 'movie', title: 'heat', year: 1996 }).id, a.id)
  assert.equal(store.addItem({ type: 'movie', title: 'Other name', imdb: 'tt0113277' }).id, a.id)
  assert.notEqual(store.addItem({ type: 'movie', title: 'Heat', year: 1986 }).id, a.id)
  assert.notEqual(store.addItem({ type: 'show', title: 'Heat', year: 1995 }).id, a.id)
  assert.notEqual(store.addItem({ type: 'movie', title: 'Heat', year: 1995, imdb: 'tt9999999' }).id, a.id, 'same name and year, but a different film')
})

test('watching a film sets status, rating and date; undoing clears the date', () => {
  const { id } = store.addItem({ type: 'movie', title: 'Alien', year: 1979, runtime: 117 })
  const log = store.addLog(id, { rating: 95, day: '2026-01-05' })
  let i = store.getItem(id)
  assert.deepEqual([i.status, i.rating, i.finished_at], ['done', 95, '2026-01-05'])
  store.addLog(id, { day: '2025-01-05' })
  assert.equal(store.getItem(id).finished_at, '2026-01-05', 'an older viewing does not move the date back')
  store.deleteLog(log)
  assert.equal(store.getItem(id).finished_at, '2025-01-05')
})

test('bad input is refused', () => {
  const { id } = store.addItem({ type: 'game', title: 'Tetris' })
  for (const rating of [101, -5, 'x', 2]) assert.throws(() => store.patchItem(id, { rating }))
  assert.throws(() => store.patchItem(id, { status: 'nope' }))
  assert.throws(() => store.addLog(id, { minutes: 0 }))
  assert.throws(() => store.addLog(id, { minutes: 30, day: '2026-13-40' }))
  assert.throws(() => store.addItem({ type: 'book', title: 'x' }))
  assert.throws(() => store.addItem({ type: 'movie', title: '  ' }))
  assert.throws(() => store.detail(9999), { code: 404 })
})

test('episode progress, next episode and finishing', () => {
  const { id } = store.addItem({ type: 'show', title: 'Dark', year: 2017, state: 'Ended' })
  store.mergeEpisodes(id, eps(-100, 5))
  const e = ids(id)
  assert.equal(store.getItem(id).next_ep, e[0])
  store.watchEpisodes(id, [e[0]], { when: '2026-02-01' })
  let i = store.getItem(id)
  assert.deepEqual([i.status, i.started_at, i.ep_watched, i.next_ep], ['active', '2026-02-01', 1, e[1]])
  store.watchEpisodes(id, [e[2]])
  assert.equal(store.getItem(id).next_ep, e[3], 'next follows the furthest watched')
  store.watchEpisodes(id, e, { when: 'aired' })
  i = store.getItem(id)
  assert.deepEqual([i.status, i.ep_watched, i.next_ep], ['done', 5, null])
  store.watchEpisodes(id, [e[4]], { watched: false })
  i = store.getItem(id)
  assert.deepEqual([i.status, i.finished_at, i.ep_watched], ['active', null, 4])
  assert.equal(q(`SELECT count(*) AS n FROM logs WHERE item_id = ?`).get(id).n, 4)
})

test('a running show stays in progress when caught up, and future episodes are not counted as aired', () => {
  const { id } = store.addItem({ type: 'show', title: 'Slow Horses', state: 'Running' })
  store.mergeEpisodes(id, eps(-14, 5))
  const i = store.getItem(id)
  assert.deepEqual([i.ep_total, i.ep_aired], [5, 3])
  store.watchEpisodes(id, ids(id).slice(0, 3))
  assert.equal(store.getItem(id).status, 'active')
})

test('a finished show returns when a new episode airs', () => {
  const { id } = store.addItem({ type: 'show', title: 'The Bear', state: 'Running' })
  store.mergeEpisodes(id, eps(-30, 3))
  store.watchEpisodes(id, ids(id))
  store.patchItem(id, { status: 'done' })
  store.mergeEpisodes(id, [...eps(-30, 3), { season: 2, number: 1, airdate: addDays(3) }])
  assert.equal(store.getItem(id).status, 'done', 'announced but not aired yet')
  store.recount(id, { today: addDays(3) })
  assert.equal(store.getItem(id).status, 'active')
})

test('a show marked finished without ticking episodes is left alone by updates', () => {
  const { id } = store.addItem({ type: 'show', title: 'Lost', state: 'Running' })
  store.patchItem(id, { status: 'done' })
  store.mergeEpisodes(id, eps(-30, 3))
  assert.equal(store.getItem(id).status, 'done')
})

test('refreshing episodes keeps what was watched and drops stale entries', () => {
  const { id } = store.addItem({ type: 'show', title: 'Fargo' })
  store.mergeEpisodes(id, eps(-50, 4))
  store.watchEpisodes(id, [ids(id)[3]])
  store.mergeEpisodes(id, eps(-50, 2).map(e => ({ ...e, title: 'New name' })))
  const list = store.detail(id).episodes
  assert.deepEqual(list.map(e => [e.number, e.title, e.watched]), [[1, 'New name', 0], [2, 'New name', 0], [4, 'E4', 1]])
})

test('hand-edited fields are locked', () => {
  const { id } = store.addItem({ type: 'movie', title: 'Seven', year: 1995 })
  store.patchItem(id, { title: 'Se7en', genres: ['Crime', 'Crime', ' '] })
  const i = store.getItem(id)
  assert.deepEqual([i.title, i.genres, i.locked.sort()], ['Se7en', ['Crime'], ['genres', 'title']])
})

test('trash and restore', () => {
  const { id } = store.addItem({ type: 'movie', title: 'Gone Girl', year: 2014 })
  store.addLog(id, { day: '2026-03-03' })
  store.trashItem(id)
  assert.ok(!store.library().some(i => i.id === id))
  assert.equal(store.addItem({ type: 'movie', title: 'Gone Girl', year: 2014 }).id, id, 'adding it again brings the history back')
  assert.equal(store.detail(id).logs.length, 1)
})

test('diary folds a day of episodes and pages without gaps or repeats', () => {
  const { id } = store.addItem({ type: 'show', title: 'Binge' })
  store.mergeEpisodes(id, eps(-90, 12))
  store.watchEpisodes(id, ids(id).slice(0, 8), { when: '2026-04-04' })
  const { id: m } = store.addItem({ type: 'movie', title: 'Diary film' })
  for (let n = 1; n <= 28; n++) store.addLog(m, { day: `2026-05-${String(n).padStart(2, '0')}` })
  for (let n = 0; n < 5; n++) store.addLog(m, { day: '2026-04-04' })
  const every = store.diary({ limit: 200 }).entries
  const fold = every.find(e => e.itemId === id)
  assert.deepEqual([fold.count, fold.first, fold.final], [8, 10001, 10008])
  const paged = []
  for (let before = null; ;) { const p = store.diary({ before, limit: 7 }); paged.push(...p.entries); if (!(before = p.next)) break }
  assert.deepEqual(paged.map(e => e.id), every.map(e => e.id))
})

test('stats add up', () => {
  const { id } = store.addItem({ type: 'game', title: 'Hades', year: 2020 })
  store.addLog(id, { minutes: 90, day: '2020-01-01' })
  store.addLog(id, { minutes: 30, day: '2020-01-02' })
  store.addLog(id, { kind: 'finish', day: '2020-01-02', rating: 90 })
  const s = store.stats(2020)
  const g = s.totals.find(t => t.type === 'game')
  assert.deepEqual([g.minutes, g.sessions, g.finished, s.streak, s.days.length], [120, 2, 1, 2, 2])
  assert.deepEqual(s.ratings.map(r => [r.score, r.n]), [[9, 1]])
  assert.equal(store.stats(1990).totals.length, 0)
})

test('lists keep their order', () => {
  const a = store.addItem({ type: 'movie', title: 'L1' }).id, b = store.addItem({ type: 'movie', title: 'L2' }).id
  const l = store.saveList(null, { name: 'Mine' })
  store.setListItems(l, [b, a, b, 12345])
  assert.deepEqual(store.lists().find(x => x.id === l).items, [b, a])
})
