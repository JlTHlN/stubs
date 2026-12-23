import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sandbox } from './helper.js'

const dir = sandbox()
process.env.TZ = 'Asia/Dubai'
fs.mkdirSync(process.env.DATA_DIR, { recursive: true })

// A small catalogue in the shape the builder writes, so suggestions can be checked without a download.
const cat = new DatabaseSync(path.join(process.env.DATA_DIR, 'catalog-titles.db'))
cat.exec(`CREATE TABLE titles (id INTEGER PRIMARY KEY, imdb INTEGER, type TEXT, title TEXT, original TEXT, year INTEGER, ended INTEGER, runtime INTEGER, genres TEXT, rating INTEGER, votes INTEGER, makers TEXT);
  CREATE TABLE episodes (show INTEGER, season INTEGER, number INTEGER, title TEXT, year INTEGER, runtime INTEGER, PRIMARY KEY (show, season, number)) WITHOUT ROWID;
  CREATE VIRTUAL TABLE search USING fts5(t, content = ''); CREATE TABLE meta (built INTEGER); INSERT INTO meta VALUES (1)`)
const put = cat.prepare('INSERT INTO titles VALUES (NULL, ?, ?, ?, NULL, ?, NULL, 120, ?, ?, ?, ?)')
const CRIME = 'Crime,Drama,Thriller', FUN = 'Comedy,Family'
for (let n = 1; n <= 8; n++) put.run(1000 + n, 'movie', `Crime ${n}`, 1990 + n, CRIME, 80, 500_000, n <= 2 ? '77' : String(100 + n))
for (let n = 1; n <= 8; n++) put.run(2000 + n, 'movie', `Comedy ${n}`, 1990 + n, FUN, 80, 500_000, String(200 + n))
put.run(3001, 'movie', 'Same director', 2005, 'Sport', 70, 60_000, '77')
cat.exec("INSERT INTO titles VALUES (NULL, 4001, 'show', 'Old show', NULL, 1954, 1955, 27, 'Crime', 78, 900, NULL), (NULL, 4002, 'show', 'Running show', NULL, 2020, NULL, 45, 'Drama', 80, 900, NULL)")
cat.exec("INSERT INTO episodes VALUES (4001, 1, 1, 'One', 1954, 27), (4001, 1, 2, 'Two', 1955, 27), (4002, 1, 1, 'One', 2020, 45)")
cat.close()

const store = await import('../server/store.js')
const { q, setSetting, getSetting } = await import('../server/db.js')
const { day } = await import('../server/config.js')
const { localDay, readLink } = await import('../server/providers.js')
const { calendarFile, deliver, notifyDue, outBetween } = await import('../server/notify.js')
const { suggest, dismiss } = await import('../server/suggest.js')
const { searchOffline } = await import('../server/catalog.js')
const { exportAll } = await import('../server/importers.js')
setSetting('online', false)
const addDays = n => day(new Date(Date.now() + n * 864e5))
const state = id => { const i = store.getItem(id); return [i.status, i.rating, i.started_at, i.finished_at] }
const show = (title, eps) => { const { id } = store.addItem({ type: 'show', title, year: 2020 }); store.mergeEpisodes(id, eps); return id }

const inbox = []
let answer = 200
const box = http.createServer(async (req, res) => { let b = ''; for await (const c of req) b += c; inbox.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(b) }); res.writeHead(answer).end() })
await new Promise(r => box.listen(0, '127.0.0.1', r))
const local = `127.0.0.1:${box.address().port}`
after(() => box.close())

test('undo puts a title back exactly as it was', () => {
  const { id } = store.addItem({ type: 'movie', title: 'Watchlisted', year: 2001 })
  let was = store.standing(id)
  store.deleteLog(store.addLog(id, { rating: 90 }), was)
  assert.deepEqual(state(id), ['planned', null, null, null])
  store.addLog(id, { rating: 70, day: '2024-01-01' })
  was = store.standing(id)
  store.deleteLog(store.addLog(id, { rating: 90 }), was)
  assert.deepEqual(state(id), ['done', 70, '2024-01-01', '2024-01-01'], 'an earlier viewing is untouched')
  const s = show('Undo show', [{ season: 1, number: 1 }, { season: 1, number: 2 }])
  const ids = store.detail(s).episodes.map(e => e.id)
  was = store.standing(s)
  store.watchEpisodes(s, [ids[0]])
  assert.equal(state(s)[0], 'active')
  store.watchEpisodes(s, [ids[0]], { watched: false, was })
  assert.deepEqual(state(s), ['planned', null, null, null])
  assert.throws(() => store.deleteLog(store.addLog(id, {}), { status: 'nonsense' }))
})

test('many titles change in one step, and back', () => {
  const ids = [1, 2, 3].map(n => store.addItem({ type: 'movie', title: `Bulk ${n}`, year: 2000 + n }).id)
  store.addLog(ids[0], { day: '2020-02-02', rating: 80 })
  const { was, changed } = store.bulk([...ids, 99999], { status: 'dropped' })
  assert.equal(changed, 3)
  assert.deepEqual(ids.map(i => state(i)[0]), ['dropped', 'dropped', 'dropped'])
  store.bulk(null, { back: was })
  assert.deepEqual(state(ids[0]), ['done', 80, '2020-02-02', '2020-02-02'])
  assert.deepEqual(state(ids[1]), ['planned', null, null, null])
  store.bulk(ids, { tag: '#noir' }); store.bulk(ids, { tag: 'noir' })
  assert.deepEqual(store.detail(ids[2]).tags, ['noir'])
  const l = store.saveList(null, { name: 'Bulk' })
  store.bulk([ids[2]], { list: l }); store.bulk(ids, { list: l })
  assert.deepEqual(store.lists().find(x => x.id === l).items, [ids[2], ids[0], ids[1]], 'added at the end, once')
  store.bulk(ids, { remove: true })
  assert.equal(store.trash().filter(t => ids.includes(t.id)).length, 3)
  store.bulk(ids, { restore: true })
  assert.equal(store.trash().length, 0)
  assert.throws(() => store.bulk([], { remove: true }))
  assert.throws(() => store.bulk(ids, { status: 'nope' }))
  assert.equal(state(ids[0])[0], 'done', 'a refused change changes nothing')
})

test('a wrong match can be corrected without losing history', () => {
  const { id } = store.addItem({ type: 'show', title: 'The Office', year: 2001, imdb: 'tt0290978', overview: 'Slough', genres: ['Comedy'] })
  store.mergeEpisodes(id, [{ season: 1, number: 1 }, { season: 1, number: 2 }])
  store.watchEpisodes(id, [store.detail(id).episodes[0].id], { when: '2024-03-01' })
  store.patchItem(id, { rating: 90, overview: 'Edited' })
  store.rematch(id, { title: 'The Office', year: 2005, imdb: 'tt0386676', tvmaze: 526 })
  const d = store.detail(id)
  assert.deepEqual([d.year, d.imdb, d.tvmaze, d.overview, d.genres, d.rating, d.locked], [2005, 'tt0386676', 526, null, [], 90, []])
  assert.deepEqual(d.episodes.map(e => [e.number, e.watched]), [[1, 1]], 'only what was watched is kept until the new list arrives')
  const other = store.addItem({ type: 'show', title: 'Taken', imdb: 'tt0000099' }).id
  assert.throws(() => store.rematch(id, { title: 'Taken', imdb: 'tt0000099' }), { code: 409, twin: other })
  assert.equal(store.getItem(id).title, 'The Office')
})

test('two copies of one title are found and merged', () => {
  const a = store.addItem({ type: 'movie', title: 'Seven', year: 1995 }).id
  const b = store.addItem({ type: 'movie', title: 'Se7en', year: 1995 }).id
  q('UPDATE items SET imdb = ? WHERE id IN (?, ?)').run('tt0114369', a, b)
  assert.deepEqual(store.duplicates(), [[a, b]])
  store.addLog(a, { day: '2020-01-01', rating: 95 }); store.addLog(a, { day: '2021-01-01' })
  store.addLog(b, { day: '2021-01-01' })
  store.patchItem(a, { tags: ['noir'], review: 'Box' }); store.patchItem(b, { review: 'Rain', status: 'planned' })
  const l = store.saveList(null, { name: 'Fincher' }); store.setListItems(l, [a])
  store.mergeItems(a, b)
  const d = store.detail(b)
  assert.deepEqual([d.title, d.status, d.rating, d.review, d.tags, d.lists], ['Se7en', 'done', 95, 'Rain\n\nBox', ['noir'], [l]])
  assert.deepEqual(d.logs.map(x => x.day), ['2021-01-01', '2020-01-01'], 'the viewing both had is kept once')
  assert.equal(d.finished_at, '2021-01-01')
  assert.throws(() => store.getItem(a), { code: 404 })
  assert.deepEqual(store.duplicates(), [])

  const s = show('Twin', [{ season: 1, number: 1 }, { season: 1, number: 2 }, { season: 1, number: 3 }])
  const t = store.addItem({ type: 'show', title: 'Twin (TV)', year: 2020 }).id
  store.mergeEpisodes(t, [{ season: 1, number: 1 }, { season: 1, number: 2 }, { season: 1, number: 3 }])
  const [e1, e2] = store.detail(s).episodes, [f1] = store.detail(t).episodes
  store.watchEpisodes(s, [e1.id, e2.id], { when: '2024-01-01' }); store.watchEpisodes(t, [f1.id], { when: '2024-01-01' })
  store.mergeItems(s, t)
  const m = store.detail(t)
  assert.deepEqual([m.ep_watched, m.episodes.map(e => e.watched), m.logs.length], [2, [1, 1, 0], 2])
  assert.throws(() => store.mergeItems(t, b), /same kind/)
  assert.throws(() => store.mergeItems(t, t))
})

test('air dates follow the clock here, not the broadcaster’s', () => {
  assert.equal(localDay('2027-01-24T04:29:00+00:00'), '2027-01-24', 'Saturday Night Live, listed for the 23rd in New York')
  assert.equal(localDay('2026-03-01T21:30:00Z'), '2026-03-02')
  assert.equal(localDay('2026-03-01T00:00:00.000Z'), '2026-03-01', 'a bare date stays as it is')
  assert.equal(localDay('2026-03-01'), '2026-03-01')
  assert.equal(localDay(null), null)
})

test('without internet, a show that has ended is finished with its last episode', async () => {
  const { refreshItem } = await import('../server/refresh.js')
  const run = async (title, year) => {
    const { id } = store.addItem({ type: 'show', title, year })
    await refreshItem(id)
    store.watchEpisodes(id, store.detail(id).episodes.map(e => e.id), { when: '2026-01-02' })
    return state(id)
  }
  assert.deepEqual(await run('Old show', 1954), ['done', null, '2026-01-02', '2026-01-02'])
  assert.equal((await run('Running show', 2020))[0], 'active', 'more may come')
})

test('pasted links are understood', () => {
  assert.deepEqual(readLink('Look: https://www.imdb.com/title/tt0113277/?ref_=x'), { imdb: 'tt0113277' })
  assert.deepEqual(readLink('https://store.steampowered.com/app/367520/Hollow_Knight/'), { steam: 367520 })
  assert.deepEqual(readLink('https://www.tvmaze.com/shows/526/the-office'), { tvmaze: 526 })
  assert.equal(readLink('tt is not a title'), null)
  assert.deepEqual(searchOffline('https://m.imdb.com/title/tt0001003/').map(r => r.title), ['Crime 3'])
})

test('the diary can be searched by title and note', () => {
  const { id } = store.addItem({ type: 'movie', title: 'Paprika', year: 2006 })
  store.addLog(id, { day: '2023-05-05', note: 'Seen at the 100% packed cinema with Noor' })
  const find = t => store.diary({ find: t }).entries.map(e => e.title)
  assert.deepEqual(find('noor'), ['Paprika'])
  assert.deepEqual(find('papri'), ['Paprika'])
  assert.deepEqual(find('0% pack'), ['Paprika'])
  assert.deepEqual(find('%zzz'), [])
  assert.deepEqual(find('_'), [], 'wildcards are ordinary characters')
})

test('on this day and the year so far', () => {
  const ago = n => `${Number(day().slice(0, 4)) - n}${day().slice(4)}`
  const before = store.yearSoFar()
  const { id } = store.addItem({ type: 'movie', title: 'Anniversary', year: 1999 })
  store.addLog(id, { day: ago(2) }); store.addLog(id, { day: ago(3) }); store.addLog(id, {})
  assert.deepEqual(store.onThisDay().filter(e => e.itemId === id).map(e => e.day), [ago(2), ago(3)])
  assert.equal(store.yearSoFar().movie, before.movie + 1)
})

test('one message a day about what came out, in the format each service expects', async () => {
  q('DELETE FROM items').run()
  const s = show('Severance', [{ season: 2, number: 1, title: 'Hello, Ms. Cobel', airdate: addDays(0) }, { season: 2, number: 2, airdate: addDays(1) }])
  store.patchItem(s, { status: 'active' })
  const p = show('Not started', [{ season: 3, number: 4, airdate: addDays(0) }])
  const g = store.addItem({ type: 'game', title: 'ペルソナ', release_date: addDays(0) }).id
  assert.equal(store.getItem(p).status, 'planned')
  assert.deepEqual(outBetween(addDays(0), addDays(0)).map(x => [x.itemId, x.text]).sort((a, b) => a[0] - b[0]), [[s, 'S2 E1, Hello, Ms. Cobel'], [g, 'released']])

  const at = h => { const d = new Date(); d.setHours(h, 0, 0, 0); return d }
  setSetting('notify', { kind: 'ntfy', url: `http://user:pa%20ss@${local}/sub/my-topic`, hour: 9 })
  assert.equal(await notifyDue(at(8)), false, 'too early')
  assert.equal(await notifyDue(at(9)), true)
  assert.equal(await notifyDue(at(10)), false, 'once a day')
  assert.equal(inbox.length, 1)
  assert.deepEqual([inbox[0].url, inbox[0].auth, inbox[0].body.topic], ['/sub', `Basic ${Buffer.from('user:pa ss').toString('base64')}`, 'my-topic'])
  assert.equal(inbox[0].body.message, 'Severance: S2 E1, Hello, Ms. Cobel\nペルソナ: released')

  setSetting('notified', addDays(-2))
  store.mergeEpisodes(s, [{ season: 2, number: 0, airdate: addDays(-1) }, { season: 2, number: 1, title: 'Hello, Ms. Cobel', airdate: addDays(0) }])
  assert.equal(await notifyDue(at(23)), true)
  assert.match(inbox[1].body.message, /^Severance: S2 E0 \(yesterday\)\n/, 'days the server missed are included')

  const msg = { title: 'T', message: 'M', items: [] }
  await deliver(msg, { kind: 'discord', url: `http://${local}/api/webhooks/1/x` })
  await deliver(msg, { kind: 'gotify', url: `http://${local}/message?token=abc` })
  await deliver(msg, { kind: 'other', url: `http://${local}/hook` })
  assert.deepEqual(inbox.slice(2).map(m => m.body.content || m.body.text || m.body.message), ['**T**\nM', 'M', 'T\nM'])
  await assert.rejects(deliver(msg, { kind: 'ntfy', url: `http://${local}/` }), /topic/)
  await assert.rejects(deliver(msg, { kind: 'other', url: 'file:///etc/passwd' }), /http/)
  answer = 403
  await assert.rejects(deliver(msg, { kind: 'other', url: `http://${local}/hook` }), /answered 403/)
  setSetting('notified', addDays(-1))
  assert.equal(await notifyDue(at(23)), false)
  assert.match(getSetting('notifyError').text, /answered 403/)
  assert.equal(getSetting('notified'), addDays(-1), 'a failed message is tried again later')
})

test('the calendar file is valid for long and unusual titles', () => {
  const { id } = store.addItem({ type: 'movie', title: `Commas, semicolons; and ${'長い題名'.repeat(12)}`, release_date: addDays(40) })
  assert.ok(id)
  const text = calendarFile()
  assert.match(text, /^BEGIN:VCALENDAR\r\nVERSION:2\.0\r\n/)
  assert.ok(text.endsWith('END:VCALENDAR\r\n'))
  for (const line of text.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, line)
  const whole = text.replace(/\r\n /g, '')
  assert.ok(whole.includes(`SUMMARY:Commas\\, semicolons\\; and ${'長い題名'.repeat(12)}: in release`))
  assert.ok(whole.includes(`DTSTART;VALUE=DATE:${addDays(40).replaceAll('-', '')}`))
  assert.equal(text.match(/BEGIN:VEVENT/g).length, text.match(/END:VEVENT/g).length)
})

test('suggestions follow the ratings given, explain themselves and can be waved away', () => {
  q('DELETE FROM items').run()
  assert.equal(suggest('movie').need, 5)
  for (let n = 1; n <= 4; n++) store.addLog(store.addItem({ type: 'movie', title: `Crime ${n}`, year: 1990 + n, imdb: `tt000100${n}` }).id, { rating: 90 })
  for (let n = 1; n <= 4; n++) store.addLog(store.addItem({ type: 'movie', title: `Comedy ${n}`, year: 1990 + n, imdb: `tt000200${n}` }).id, { rating: 30 })
  store.addItem({ type: 'movie', title: 'Crime 5', year: 1995 })
  const { list } = suggest('movie')
  const names = list.map(c => c.title)
  const same = list.find(c => c.title === 'Same director')
  assert.deepEqual([same.why, /^Crime [12]$/.test(same.like)], ['From the director of', true])
  const crime = list.find(c => c.title === 'Crime 6')
  assert.deepEqual([crime.why, /^Crime/.test(crime.like)], ['Because you liked', true])
  assert.ok(!names.some((t, n) => t.startsWith('Comedy') && names.slice(n).some(x => !x.startsWith('Comedy'))), 'what was rated low comes last')
  assert.ok(!names.includes('Crime 1') && !names.includes('Crime 5'), 'nothing already in the library, even without an id')
  dismiss('tt0003001')
  assert.ok(!suggest('movie').list.some(c => c.key === 'tt0003001'))
  dismiss('tt0003001', true)
  assert.ok(suggest('movie').list.some(c => c.key === 'tt0003001'))
  assert.equal(suggest('game').ready, false, 'no games catalogue here')
})

test('a database from the first version is upgraded and a copy kept', async () => {
  const old = path.join(dir, 'old'), { spawnSync } = await import('node:child_process')
  fs.mkdirSync(old)
  q(`VACUUM INTO '${path.join(old, 'library.db').replaceAll("'", "''")}'`).run()
  const d = new DatabaseSync(path.join(old, 'library.db'))
  d.exec('DROP TABLE dismissed; DROP INDEX items_owned; PRAGMA user_version = 1')
  const n = d.prepare('SELECT count(*) AS n FROM items').get().n
  d.close()
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const { db } = await import(${JSON.stringify(new URL('../server/db.js', import.meta.url).href)}); console.log(db.prepare('PRAGMA user_version').get().user_version, db.prepare('SELECT count(*) AS n FROM items').get().n, db.prepare('SELECT count(*) AS n FROM dismissed').get().n)`], { env: { ...process.env, DATA_DIR: old }, encoding: 'utf8' })
  assert.equal(r.stdout.trim(), `2 ${n} 0`, r.stderr)
  assert.ok(fs.existsSync(path.join(old, 'backups', 'before-update-1.db')))
  assert.equal(exportAll().items.length, n)
})
