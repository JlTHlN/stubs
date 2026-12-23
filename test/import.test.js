import { test } from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { sandbox } from './helper.js'
sandbox()
const imp = await import('../server/importers.js')
const store = await import('../server/store.js')
const { parseName, parseNfo } = await import('../server/scan.js')
const { merge, norm, splitYear } = await import('../server/providers.js')
const { sniff } = await import('../server/images.js')
const { readPayload } = await import('../server/scrobble.js')
const run = (name, text) => imp.recognise(name, Buffer.from(text))
const by = t => store.library().find(i => i.title === t)

function zip(files) {
  const parts = [], dir = []
  let at = 0
  for (const [name, text] of files) {
    const n = Buffer.from(name), raw = Buffer.from(text), c = zlib.deflateRawSync(raw)
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(8, 8); l.writeUInt32LE(c.length, 18); l.writeUInt32LE(raw.length, 22); l.writeUInt16LE(n.length, 26)
    const d = Buffer.alloc(46); d.writeUInt32LE(0x02014b50, 0); d.writeUInt16LE(8, 10); d.writeUInt32LE(c.length, 20); d.writeUInt32LE(raw.length, 24); d.writeUInt16LE(n.length, 28); d.writeUInt32LE(at, 42)
    parts.push(l, n, c); dir.push(d, n); at += 30 + n.length + c.length
  }
  const cd = Buffer.concat(dir), e = Buffer.alloc(22)
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(at, 16)
  return Buffer.concat([...parts, cd, e])
}

test('CSV reader copes with quotes, line breaks, BOM and other separators', () => {
  assert.deepEqual(imp.parseCsv('\uFEFFTitle,Notes\r\n"A, ""B""","two\nlines"\r\nC,\r\n'), [{ title: 'A, "B"', notes: 'two\nlines' }, { title: 'C', notes: '' }])
  assert.deepEqual(imp.parseCsv('title;rating\nX;7,5'), [{ title: 'X', rating: '7,5' }])
})

test('Letterboxd zip: diary dates and reviews win, plain lists fill the gaps, nothing doubles', () => {
  const file = zip([
    ['watched.csv', 'Date,Name,Year,Letterboxd URI\n2024-01-09,Parasite,2019,x\n2024-01-09,Tar,2022,x'],
    ['ratings.csv', 'Date,Name,Year,Letterboxd URI,Rating\n2024-01-09,Parasite,2019,x,4.5\n2024-01-09,Tar,2022,x,4'],
    ['diary.csv', 'Date,Name,Year,Letterboxd URI,Rating,Rewatch,Tags,Watched Date\n2024-01-09,Parasite,2019,x,4.5,,"cinema, fav",2024-01-08\n2024-06-01,Parasite,2019,x,5,Yes,,2024-05-30'],
    ['watchlist.csv', 'Date,Name,Year,Letterboxd URI\n2024-01-01,Ran,1985,x'],
    ['likes/films.csv', 'Date,Name,Year,Letterboxd URI\n2024-01-01,Ignored,1985,x'],
  ])
  const found = imp.recognise('letterboxd.zip', file)
  assert.equal(found.source, 'Letterboxd')
  assert.deepEqual([imp.preview(found).titles, imp.preview(found).fresh], [3, 3])
  imp.commit(found)
  const p = store.detail(by('Parasite').id)
  assert.deepEqual(p.logs.map(l => l.day), ['2024-05-30', '2024-01-08'])
  assert.deepEqual([p.rating, p.status, p.finished_at, p.tags], [90, 'done', '2024-05-30', ['cinema', 'fav']])
  assert.deepEqual([by('Tar').rating, by('Tar').status, by('Ran').status, by('Ignored')], [80, 'done', 'planned', undefined])
  const n = store.library().length
  assert.equal(imp.commit(found).logs, 0, 'importing twice adds nothing')
  assert.equal(store.library().length, n)
})

test('IMDb export', () => {
  imp.commit(run('ratings.csv', 'Const,Your Rating,Date Rated,Title,Original Title,URL,Title Type,IMDb Rating,Runtime (mins),Year,Genres\ntt0903747,10,2020-02-02,Breaking Bad,Breaking Bad,u,TV Series,9.5,49,2008,"Crime, Drama"\ntt0959621,9,2020-02-02,Pilot,Pilot,u,TV Episode,9.0,58,2008,Crime\ntt1,8,2020-01-01,Zelda,Zelda,u,Video Game,9,,2017,'))
  assert.deepEqual([by('Breaking Bad').type, by('Breaking Bad').rating, by('Breaking Bad').status, by('Zelda').type, by('Pilot')], ['show', 100, 'done', 'game', undefined])
})

test('Trakt history', () => {
  imp.commit(run('history.json', JSON.stringify([
    { watched_at: '2024-03-01T20:00:00.000Z', type: 'episode', episode: { season: 1, number: 2, title: 'Two' }, show: { title: 'Andor', year: 2022, ids: { imdb: 'tt9253284', tvdb: 393189 } } },
    { watched_at: '2024-03-02T20:00:00.000Z', type: 'movie', movie: { title: 'Drive', year: 2011, ids: { imdb: 'tt0780504' } } },
    { listed_at: '2024-03-02T20:00:00.000Z', type: 'movie', movie: { title: 'Collateral', year: 2004, ids: {} } }])))
  assert.deepEqual([by('Andor').epWatched, by('Andor').status, by('Drive').finished, by('Collateral').status], [1, 'active', '2024-03-02', 'planned'])
})

test('any spreadsheet: scale, status words and hours are worked out', () => {
  imp.commit(run('games.csv', 'Game,Platform,Status,Score,Hours\nCeleste,Switch,Beaten,95,12.5\nBalatro,PC,Playing,80,3\nSilksong,PC,Backlog,,'))
  assert.deepEqual([by('Celeste').rating, by('Celeste').status, by('Celeste').minutes, by('Celeste').platform], [95, 'done', 750, 'Switch'])
  assert.deepEqual([by('Balatro').status, by('Silksong').status], ['active', 'planned'])
  assert.throws(() => run('x.json', '{"a":1}'))
  assert.throws(() => run('x.json', '{broken'))
  assert.equal(run('x.csv', 'foo,bar\n1,2').entries.length, 0)
})

test('a backup restores into an empty library exactly', async () => {
  const id = by('Parasite').id
  store.patchItem(id, { review: 'Great', favorite: true, genres: ['Thriller'] })
  store.setListItems(store.saveList(null, { name: 'Best' }), [id])
  const copy = JSON.parse(JSON.stringify(imp.exportAll()))
  const { db } = await import('../server/db.js')
  for (const i of store.library()) store.trashItem(i.id)
  db.exec('DELETE FROM items; DELETE FROM lists')
  imp.commit(run('backup.json', JSON.stringify(copy)))
  const strip = x => ({
    items: x.items.map(({ id, added_at, updated_at, ...i }) => ({ ...i, next_ep: null, locked: i.locked })).sort((a, b) => a.title.localeCompare(b.title)),
    logs: x.logs.map(l => [l.kind, l.day, l.minutes, l.rating, l.note]).sort(), tags: x.tags.length, lists: x.lists.map(l => l.name), li: x.list_items.length, eps: x.episodes.map(e => [e.season, e.number, e.watched, e.watched_on]).sort(),
  })
  assert.deepEqual(strip(imp.exportAll()), strip(copy))
})

test('spreadsheet export cannot smuggle in formulas', () => {
  store.addItem({ type: 'movie', title: '=HYPERLINK("x")' })
  assert.match(imp.exportCsv(), /"'=HYPERLINK\(""x""\)"/)
})

test('file names', () => {
  const t = n => { const p = parseName(n); return [p.title, p.year] }
  assert.deepEqual(t('Heat (1995)'), ['Heat', 1995])
  assert.deepEqual(t('Blade.Runner.2049.2017.2160p.UHD.mkv'), ['Blade Runner 2049', 2017])
  assert.deepEqual(t('2001.A.Space.Odyssey.1968.mkv'), ['2001 A Space Odyssey', 1968])
  assert.deepEqual(t('1917 (2019) [imdbid-tt8579674]'), ['1917', 2019])
  assert.equal(parseName('1917 (2019) [imdbid-tt8579674]').imdb, 'tt8579674')
  assert.deepEqual(t('The.Office.US.S03E04.720p.mkv'), ['The Office US', null])
  assert.deepEqual(t('Paddington 2.mkv'), ['Paddington 2', null])
})

test('.nfo files', () => {
  const n = parseNfo('<movie><title>Tom &amp; Jerry</title><year>1992</year><genre>Kids</genre><genre>Comedy</genre><actor><name>A B</name><title>no</title></actor><uniqueid type="tmdb">5</uniqueid><uniqueid type="imdb" default="true">tt0105616</uniqueid><plot><![CDATA[Cat & mouse]]></plot><userrating>7.5</userrating><playcount>2</playcount></movie>')
  assert.deepEqual([n.title, n.year, n.genres, n.cast_list, n.imdb, n.tmdb, n.overview, n.rating, n.watched], ['Tom & Jerry', 1992, ['Kids', 'Comedy'], ['A B'], 'tt0105616', 5, 'Cat & mouse', 75, true])
})

test('search helpers', () => {
  assert.equal(norm('The Amélie & Co.'), 'amelie and co')
  assert.deepEqual(splitYear('dune 2021'), { text: 'dune', year: 2021 })
  assert.deepEqual(splitYear('1917'), { text: '1917', year: null })
  const m = merge([{ type: 'movie', title: 'Dune', year: 1984, imdb: 'a' }, { type: 'movie', title: 'Dune', year: 2021, imdb: 'b' }, { type: 'movie', title: 'Dune', year: 2021, thumb: 'x' }], 'dune 2021')
  assert.deepEqual(m.map(c => [c.year, c.imdb, c.thumb]), [[2021, 'b', 'x'], [1984, 'a', undefined]])
})

test('image and webhook parsing', () => {
  assert.equal(sniff(Buffer.from('<svg onload=alert(1)>')), null)
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpg')
  const form = '--XX\r\nContent-Disposition: form-data; name="payload"\r\nContent-Type: application/json\r\n\r\n{"event":"media.scrobble"}\r\n--XX\r\nContent-Disposition: form-data; name="thumb"\r\n\r\njunk\r\n--XX--'
  assert.deepEqual(readPayload(Buffer.from(form), 'multipart/form-data; boundary=XX'), { event: 'media.scrobble' })
})
