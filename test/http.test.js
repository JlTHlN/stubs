import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { server } from './helper.js'
let s
before(async () => { s = await server() })
after(() => s.stop())
const add = async b => (await s.call('POST', '/api/items', b)).data.id

test('pages, assets and errors', async () => {
  const page = await fetch(s.base + '/item/5')
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/)
  const src = /src="(\/a\/[^"]+)"/.exec(await page.text())[1]
  assert.match((await fetch(s.base + src)).headers.get('cache-control'), /immutable/)
  assert.equal((await fetch(s.base + '/', { headers: { 'If-None-Match': page.headers.get('etag') } })).status, 304)
  for (const [p, code] of [['/nope.js', 404], ['/img/..%2f..%2flibrary.db', 404], ['/a/x/..%2f..%2fserver/db.js', 404], ['/api/nope', 404], ['/api/items/999', 404]]) assert.equal((await fetch(s.base + p)).status, code, p)
  assert.equal((await s.call('PUT', '/api/items', {})).status, 405)
  assert.equal((await s.call('POST', '/api/items', '{oops')).status, 400)
})

test('requests forged from other sites are refused', async () => {
  const r = await fetch(s.base + '/api/items', { method: 'POST', body: '{"type":"movie","title":"Forged"}', headers: { 'Content-Type': 'text/plain' } })
  assert.equal(r.status, 403)
  const pre = await fetch(s.base + '/api/items', { method: 'OPTIONS', headers: { Origin: 'http://evil.example', 'Access-Control-Request-Headers': 'x-stubs' } })
  assert.equal(pre.headers.get('access-control-allow-origin'), null)
})

test('unknown settings and folders outside the media mount are refused', async () => {
  for (const b of [{ password: 'x' }, { hookToken: 'x' }, { mediaFolders: [{ path: '../data', type: 'movie' }] }, { theme: 'pink' }, { contact: 'a\r\nX: y' }]) assert.equal((await s.call('PATCH', '/api/settings', b)).status, 400, JSON.stringify(b))
  const boot = JSON.stringify((await s.call('GET', '/api/boot')).data)
  assert.ok(!boot.includes('hookToken'))
})

test('changes reach other open screens live', async () => {
  const ctrl = new AbortController()
  const res = await fetch(s.base + '/api/live', { signal: ctrl.signal })
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let seen = ''
  const until = async re => { while (!re.test(seen)) { const { value, done } = await reader.read(); if (done) throw new Error('closed'); seen += value } }
  await until(/hello/)
  const t = performance.now()
  const id = await add({ type: 'movie', title: 'Live One', status: 'planned' })
  await until(/Live One/)
  assert.ok(performance.now() - t < 1000)
  seen = ''
  await s.call('DELETE', `/api/items/${id}`)
  await until(new RegExp(`"removed":\\[${id}\\]`))
  ctrl.abort()
})

test('posters: only real images, kept through refreshes', async () => {
  const id = await add({ type: 'movie', title: 'Poster' })
  assert.equal((await s.call('PUT', `/api/items/${id}/poster`, Buffer.from('<svg>'.repeat(50)))).status, 400)
  const png = fs.readFileSync(new URL('../web/icon-192.png', import.meta.url))
  const { data } = await s.call('PUT', `/api/items/${id}/poster`, png)
  const img = await fetch(`${s.base}/img/${data.poster}`)
  assert.equal(img.headers.get('content-type'), 'image/png')
  assert.deepEqual((await s.call('GET', `/api/items/${id}`)).data.locked, ['poster'])
})

test('webhooks record from Plex, Jellyfin and Emby, once a day', async () => {
  const { token } = (await s.call('POST', '/api/hook-token', {})).data
  const hook = (t, b) => s.call('POST', `/api/hook/${t}`, b, { 'X-Stubs': '' })
  assert.equal((await hook('wrong', {})).status, 403)
  const film = { event: 'media.scrobble', Metadata: { type: 'movie', title: 'Ran', year: 1985, Guid: [{ id: 'imdb://tt0089881' }] } }
  assert.equal((await hook(token, film)).data.recorded, true)
  assert.equal((await hook(token, film)).data.duplicate, true)
  assert.equal((await hook(token, { ...film, event: 'media.play' })).data.ignored, true)
  const ep = (await hook(token, { NotificationType: 'PlaybackStop', PlayedToCompletion: true, ItemType: 'Episode', SeriesName: 'Mr. Robot', SeasonNumber: 1, EpisodeNumber: 2, Name: 'Ones and Zeroes' })).data
  const d = (await s.call('GET', `/api/items/${ep.id}`)).data
  assert.deepEqual([d.title, d.status, d.ep_watched, d.episodes[0].title], ['Mr. Robot', 'active', 1, 'Ones and Zeroes'])
  assert.equal((await hook(token, { Event: 'playback.stop', PlaybackInfo: { PlayedToCompletion: true }, Item: { Type: 'Movie', Name: 'Ikiru', ProductionYear: 1952 } })).data.recorded, true)
})

test('import preview changes nothing until confirmed', async () => {
  const csv = 'title,type,rating\nPreviewed,movie,8'
  const p = (await s.call('POST', '/api/import?name=a.csv', csv)).data
  assert.deepEqual([p.titles, p.fresh], [1, 1])
  const has = async () => (await s.call('GET', '/api/boot')).data.items.some(i => i.title === 'Previewed')
  assert.equal(await has(), false)
  await s.call('POST', '/api/import?name=a.csv&commit=1', csv)
  assert.equal(await has(), true)
})

test('folder scan reads names and .nfo files, and an unmounted disk changes nothing', async () => {
  const m = path.join(s.dir, 'media')
  const put = (f, t = '') => { fs.mkdirSync(path.dirname(path.join(m, f)), { recursive: true }); fs.writeFileSync(path.join(m, f), t) }
  put('films/Tenet (2020)/Tenet.mkv'); put('films/Loose.Film.2012.1080p.mkv'); put('films/Tenet (2020)/extras/x.mkv')
  put('tv/Lost/Season 1/Lost.S01E01.mkv'); put('tv/Lost/Season 1/Lost.S01E01.nfo', '<episodedetails><title>Pilot</title><season>1</season><episode>1</episode><watched>true</watched></episodedetails>')
  await s.call('PATCH', '/api/settings', { mediaFolders: [{ path: 'films', type: 'movie' }, { path: 'tv', type: 'auto' }] })
  const scan = async () => { const b = (await s.call('GET', '/api/settings')).data.lastScan?.at; await s.call('POST', '/api/media/scan', {}); for (let n = 0; n < 60; n++) { const l = (await s.call('GET', '/api/settings')).data.lastScan; if (l && l.at !== b) return l; await new Promise(r => setTimeout(r, 50)) } }
  assert.deepEqual([(await scan()).seen], [3])
  const items = async () => Object.fromEntries((await s.call('GET', '/api/boot')).data.items.map(i => [i.title, i]))
  let i = await items()
  assert.deepEqual([i.Tenet.year, i['Loose Film'].year, i.Lost.epWatched, i.Tenet.owned], [2020, 2012, 1, 1])
  assert.equal((await scan()).added, 0)
  fs.renameSync(path.join(m, 'films'), path.join(m, 'gone'))
  assert.equal((await scan()).unreadable, true)
  assert.equal((await items()).Tenet.owned, 1)
})

test('backup file opens as a valid database', async () => {
  const { file } = (await s.call('POST', '/api/backup', {})).data
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(path.join(s.dir, 'data', 'backups', file), { readOnly: true })
  assert.equal(d.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.ok(d.prepare('SELECT count(*) AS n FROM items').get().n > 0)
  d.close()
})

test('home, suggestions and bulk changes over the web', async () => {
  const a = await add({ type: 'movie', title: 'Bulk web 1', status: 'planned' }), b = await add({ type: 'movie', title: 'Bulk web 2', status: 'planned' })
  const home = (await s.call('GET', '/api/home')).data
  assert.ok(Array.isArray(home.recent) && Array.isArray(home.memories) && Number.isInteger(home.year.movie))
  assert.equal((await s.call('GET', '/api/suggest?type=movie')).data.ready, false, 'no catalogue here')
  assert.deepEqual((await s.call('GET', '/api/suggest')).data.list, [])
  const { data } = await s.call('POST', '/api/bulk', { ids: [a, b], status: 'done' })
  assert.equal(data.changed, 2)
  await s.call('POST', '/api/bulk', { back: data.was })
  assert.equal((await s.call('GET', `/api/items/${a}`)).data.status, 'planned')
  for (const body of [{}, { ids: 'all', remove: true }, { ids: [a], status: 'x' }, { back: [{ id: a, status: 'x' }] }]) assert.equal((await s.call('POST', '/api/bulk', body)).status, 400, JSON.stringify(body))
  assert.equal((await s.call('POST', `/api/items/${a}/merge`, { into: a })).status, 400)
  assert.equal((await s.call('POST', `/api/items/${a}/match`, {})).status, 400)
  await s.call('POST', `/api/items/${a}/merge`, { into: b })
  assert.equal((await s.call('GET', `/api/items/${a}`)).status, 404)
})

test('goals, saved views and notification settings are checked', async () => {
  for (const b of [{ goals: { movie: -1 } }, { goals: { book: 3 } }, { views: [{ name: 'x', path: 'https://evil.example' }] }, { views: [{ name: 'x', path: '//evil.example' }] }, { notify: { kind: 'fax', url: null, hour: 9 } },
    { notify: { kind: 'ntfy', url: 'javascript:alert(1)', hour: 9 } }, { notify: { kind: 'ntfy', url: null, hour: 24 } }, { feedToken: 'x' }]) assert.equal((await s.call('PATCH', '/api/settings', b)).status, 400, JSON.stringify(b))
  const r = await s.call('PATCH', '/api/settings', { goals: { movie: 10 }, views: [{ name: 'Short', path: '/movies?len=90' }], hookUser: 'Noor' })
  assert.equal(r.status, 200)
  assert.deepEqual([r.data.goals.movie, r.data.views[0].name, r.data.hookUser], [10, 'Short', 'Noor'])
})

test('one person on a shared media server is recorded, the others are not', async () => {
  const { data: { token } } = await s.call('POST', '/api/hook-token', {})
  const id = await add({ type: 'movie', title: 'Shared Night', year: 2001, status: 'planned' })
  const play = who => s.call('POST', `/api/hook/${token}`, { NotificationType: 'PlaybackStop', PlayedToCompletion: true, ItemType: 'Movie', Name: 'Shared Night', Year: 2001, NotificationUsername: who })
  await play('Someone else')
  assert.equal((await s.call('GET', `/api/items/${id}`)).data.logs.length, 0)
  await play('noor')
  assert.equal((await s.call('GET', `/api/items/${id}`)).data.logs.length, 1)
  await s.call('PATCH', '/api/settings', { hookUser: null })
})

test('the calendar opens with its secret address only, and shows nothing else', async () => {
  const { data: { token } } = await s.call('POST', '/api/feed-token', {})
  assert.ok(token.length >= 20)
  const get = t => fetch(`${s.base}/api/calendar/${t}.ics`)
  const ok = await get(token)
  assert.match(ok.headers.get('content-type'), /text\/calendar/)
  assert.match(await ok.text(), /^BEGIN:VCALENDAR/)
  assert.ok((await get(token.slice(0, -1))).status >= 400)
  const { data } = await s.call('POST', '/api/feed-token', { renew: true })
  assert.ok((await get(token)).status >= 400, 'the old address stops working')
  assert.equal((await get(data.token)).status, 200)
  assert.ok(!JSON.stringify((await s.call('GET', '/api/boot')).data).includes(data.token))
})

test('password: locks everything, limits guessing', async () => {
  const set = await s.call('POST', '/api/password', { next: 'correct horse' })
  const cookie = set.headers.get('set-cookie').split(';')[0]
  assert.match(set.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/)
  for (const p of ['/api/boot', '/api/live', '/api/export.json', '/img/p-00000000000000000000.jpg']) assert.equal((await s.call('GET', p)).status, 401, p)
  assert.equal((await s.call('GET', '/api/boot', undefined, { cookie })).status, 200)
  assert.equal((await s.call('POST', '/api/password', { next: null }, { cookie })).status, 403)
  assert.equal((await s.call('POST', '/api/login', { password: 'correct horse' })).status, 200)
  for (let n = 0; n < 5; n++) assert.equal((await s.call('POST', '/api/login', { password: 'no' })).status, 401)
  assert.equal((await s.call('POST', '/api/login', { password: 'correct horse' })).status, 429)
})

test('nothing unexpected was logged', () => assert.doesNotMatch(s.log(), /Error|unhandled/))
