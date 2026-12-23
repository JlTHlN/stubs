/**
 * Builds the offline catalogue. Runs as a child process so the web server never stutters
 * and all memory is returned when it finishes.
 *
 *   titles: IMDb's official bulk files (https://developer.imdb.com/non-commercial-datasets/)
 *   games:  Wikidata, public domain
 */
import fs from 'node:fs'
import zlib from 'node:zlib'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'

const [, , what, out, arg] = process.argv
const UA = { 'User-Agent': 'Stubs/1.0 (self-hosted media log)' }
const report = (stage, pct) => process.send?.({ stage, pct })
fs.rmSync(out, { force: true })
const db = new DatabaseSync(out)
db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -64000; PRAGMA temp_store = FILE; PRAGMA locking_mode = EXCLUSIVE')

const TOKENS = `tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3', detail = none, content = ''`
/** Also index "Spider-Man" as "spiderman" and "Schindler's" as "schindlers". */
const words = (...names) => names.filter(Boolean).map(t => (/['’.\-]/.test(t) ? `${t} ${t.replace(/['’.\-]/g, '')}` : t)).join(' ')

async function* tsv(file, from, to, stage) {
  const res = await fetch(`https://datasets.imdbws.com/${file}.tsv.gz`, { headers: UA })
  if (!res.ok) throw new Error(`IMDb answered ${res.status} for ${file}`)
  const size = Number(res.headers.get('content-length')) || 1
  let got = 0, last = 0
  const src = Readable.fromWeb(res.body)
  src.on('data', c => {
    got += c.length
    const pct = Math.round(from + (to - from) * (got / size))
    if (pct !== last) report(stage, (last = pct))
  })
  const gz = zlib.createGunzip({ chunkSize: 1 << 18 })
  src.on('error', e => gz.destroy(e))
  src.pipe(gz)
  let rest = '', first = true
  gz.setEncoding('utf8')
  for await (const chunk of gz) {
    const text = rest + chunk
    const end = text.lastIndexOf('\n')
    if (end < 0) { rest = text; continue }
    rest = text.slice(end + 1)
    const lines = text.slice(0, end).split('\n')
    if (first) { lines.shift(); first = false }
    yield lines
  }
  if (rest) yield [rest]
}
const nil = s => (s === '\\N' || s === undefined ? null : s)
const num = s => (s === '\\N' ? null : Number(s) || null)

async function titles() {
  const minVotes = Number(arg) || 500
  const thisYear = new Date().getFullYear()
  // tconst number -> votes * 128 + rating (rating is 10..100, so it fits in 7 bits)
  const votes = new Map()
  for await (const lines of tsv('title.ratings', 0, 5, 'Reading ratings'))
    for (const l of lines) {
      const [id, r, v] = l.split('\t')
      votes.set(Number(id.slice(2)), Number(v) * 128 + Math.round(Number(r) * 10))
    }
  // Who made the better known ones, as bare id numbers: directors for films, writers for shows.
  const makers = new Map()
  const people = s => (s === '\\N' || !s ? null : s.split(',').slice(0, 3).map(n => Number(n.slice(2))).join(','))
  for await (const lines of tsv('title.crew', 5, 20, 'Reading directors'))
    for (const l of lines) {
      const id = Number(l.slice(2, l.indexOf('\t')))
      if ((votes.get(id) || 0) < 1000 * 128) continue
      const c = l.split('\t')
      makers.set(id, [people(c[1]), people(c[2])])
    }
  // Episodes of well-known shows: episode number -> [show, season, number] in flat arrays.
  const slots = new Map()
  const show = [], season = [], number = []
  if (arg !== '0')
    for await (const lines of tsv('title.episode', 20, 35, 'Reading episode lists'))
      for (const l of lines) {
        const [id, p, s, n] = l.split('\t')
        if (s === '\\N' || n === '\\N') continue
        const parent = Number(p.slice(2))
        if ((votes.get(parent) || 0) < minVotes * 128) continue
        slots.set(Number(id.slice(2)), show.length)
        show.push(parent); season.push(Number(s)); number.push(Number(n))
      }
  db.exec(`CREATE TEMP TABLE raw (imdb INTEGER, type TEXT, title TEXT, original TEXT, year INTEGER, ended INTEGER, runtime INTEGER, genres TEXT, rating INTEGER, votes INTEGER, makers TEXT);
           CREATE TABLE episodes (show INTEGER, season INTEGER, number INTEGER, title TEXT, year INTEGER, runtime INTEGER, PRIMARY KEY (show, season, number)) WITHOUT ROWID;
           BEGIN`)
  const addTitle = db.prepare('INSERT INTO raw VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const addEp = db.prepare('INSERT OR IGNORE INTO episodes VALUES (?, ?, ?, ?, ?, ?)')
  const MAIN = { movie: 'movie', tvMovie: 'movie', tvSeries: 'show', tvMiniSeries: 'show' }
  const MINOR = { short: 'movie', video: 'movie', tvSpecial: 'movie', tvShort: 'movie' }
  for await (const lines of tsv('title.basics', 35, 85, 'Reading titles'))
    for (const l of lines) {
      const tab = l.indexOf('\t')
      const id = Number(l.slice(2, tab))
      const kind = l.slice(tab + 1, l.indexOf('\t', tab + 1))
      if (kind === 'tvEpisode') {
        const s = slots.get(id)
        if (s === undefined) continue
        const c = l.split('\t')
        addEp.run(show[s], season[s], number[s], /^Episode #\d+\.\d+$/.test(c[2]) ? null : c[2], num(c[5]), num(c[7]))
        continue
      }
      const type = MAIN[kind] || MINOR[kind]
      if (!type) continue
      const packed = votes.get(id) || 0
      const v = Math.floor(packed / 128)
      const c = l.split('\t')
      if (c[4] === '1') continue
      const year = num(c[5])
      if (MAIN[kind] ? !v && !(year >= thisYear - 1) : v < 100) continue
      addTitle.run(id, type, c[2], c[3] !== c[2] ? c[3] : null, year, num(c[6]), num(c[7]), nil(c[8]), packed % 128 || null, v, (([d, w]) => (type === 'show' ? w || d : d))(makers.get(id) || []) ?? null)
    }
  report('Sorting by popularity', 87)
  // rowid = popularity rank, so "best matches first" is simply "lowest rowid first".
  db.exec(`COMMIT; BEGIN;
    CREATE TABLE titles (id INTEGER PRIMARY KEY, imdb INTEGER, type TEXT, title TEXT, original TEXT, year INTEGER, ended INTEGER, runtime INTEGER, genres TEXT, rating INTEGER, votes INTEGER, makers TEXT);
    INSERT INTO titles SELECT NULL, * FROM raw ORDER BY votes DESC, year DESC; DROP TABLE raw; COMMIT`)
  index('SELECT id, title, original FROM titles')
  report('Indexing', 97)
  db.exec('CREATE INDEX titles_imdb ON titles(imdb); CREATE INDEX titles_name ON titles(title COLLATE NOCASE)')
}

function index(sql) {
  report('Indexing', 92)
  db.exec(`CREATE VIRTUAL TABLE search USING fts5(t, ${TOKENS}); BEGIN`)
  const add = db.prepare('INSERT INTO search(rowid, t) VALUES (?, ?)')
  for (const r of db.prepare(sql).iterate()) add.run(r.id, words(r.title, r.original))
  db.exec(`COMMIT; INSERT INTO search(search) VALUES ('optimize')`)
}

const PREFIX = 'PREFIX wd: <http://www.wikidata.org/entity/> PREFIX wdt: <http://www.wikidata.org/prop/direct/> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> '
  + 'PREFIX wikibase: <http://wikiba.se/ontology#> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> '
async function sparql(host, query, timeout, tries = 1) {
  const res = await fetch(host, {
    method: 'POST', body: new URLSearchParams({ query: PREFIX + query }), headers: { ...UA, Accept: 'application/sparql-results+json' }, signal: AbortSignal.timeout(timeout),
  })
  if (!res.ok) {
    const wait = Math.min(Number(res.headers.get('retry-after')) * 1000 || 5000, 60_000)
    await new Promise(r => setTimeout(r, wait))
    if (tries > 1) return sparql(host, query, timeout, tries - 1)
    throw new Error(`answered ${res.status}`)
  }
  return (await res.json()).results.bindings
}
const qidOf = b => Number(b.value.split('/Q')[1])

/** What games have in common, as bare Wikidata numbers. Used for suggestions only, so it may fail. */
async function gameTraits() {
  const out = { series: new Map(), makers: new Map(), genres: new Map() }
  await Promise.all([['series', 'P179'], ['makers', 'P178'], ['genres', 'P136']].map(async ([k, p]) => {
    const res = await fetch('https://query.wikidata.org/sparql', {
      method: 'POST', body: new URLSearchParams({ query: `SELECT ?g ?x WHERE { ?g wdt:P31 wd:Q7889 ; wdt:${p} ?x }` }), headers: { ...UA, Accept: 'text/csv' }, signal: AbortSignal.timeout(90_000),
    })
    if (!res.ok) throw new Error(`answered ${res.status}`)
    for (const m of (await res.text()).matchAll(/\/Q(\d+),\S*?\/Q(\d+)/g)) {
      const list = out[k].get(Number(m[1]))
      if (!list) out[k].set(Number(m[1]), [Number(m[2])])
      else if (list.length < 6 && !list.includes(Number(m[2]))) list.push(Number(m[2]))
    }
  }).map(p => p.catch(e => console.error('Wikidata traits:', e.message))))
  return out
}

async function games() {
  const found = new Map()
  const extra = gameTraits()
  const keep = r => {
    const id = qidOf(r.g), date = r.date?.value.slice(0, 10)
    if (!id || !/^\d{4}-/.test(date || '')) return
    const old = found.get(id)
    if (!old) found.set(id, [id, r.title.value, date, Number(r.steam?.value) || null, Number(r.links.value), null])
    else if (date < old[2]) old[2] = date
  }
  try {
    // QLever hosts a public copy of Wikidata that can answer for every game at once.
    report('Reading games', 10)
    const host = 'https://qlever.dev/api/wikidata'
    const [main, where] = await Promise.all([
      sparql(host, `SELECT ?g (SAMPLE(?t) AS ?title) (MIN(?d) AS ?date) (SAMPLE(?s) AS ?steam) (SAMPLE(?n) AS ?links) WHERE {
        ?g wdt:P31 wd:Q7889 ; wdt:P577 ?d ; wikibase:sitelinks ?n ; rdfs:label ?t . FILTER(LANG(?t) = "en" || LANG(?t) = "mul") OPTIONAL { ?g wdt:P1733 ?s } } GROUP BY ?g`, 120_000, 3),
      sparql(host, `SELECT ?g (GROUP_CONCAT(DISTINCT ?pl; separator="|") AS ?on) WHERE {
        ?g wdt:P31 wd:Q7889 ; wdt:P400 ?p . ?p rdfs:label ?pl . FILTER(LANG(?pl) = "en") } GROUP BY ?g`, 120_000, 3),
    ])
    report('Reading games', 70)
    main.forEach(keep)
    for (const r of where) { const g = found.get(qidOf(r.g)); if (g) g[5] = r.on.value.split('|').filter(p => !/architecture|virtual machine|^Ouya$|web browser/i.test(p)).join('|') || null }
  } catch (e) {
    console.error('QLever:', e.message, '- using Wikidata directly')
    found.clear()
  }
  if (found.size < 1000) {
    // Slower route: Wikidata's own service, one release year at a time, two at once.
    const spans = [[1950, 1979]]
    for (let y = 1980; y <= new Date().getFullYear() + 2; y++) spans.push([y, y])
    let done = 0, missed = 0
    const work = async () => {
      for (let s; (s = spans.shift());) {
        let rows = null
        for (let t = 0; t < 3 && !rows; t++) rows = await sparql('https://query.wikidata.org/sparql', `SELECT ?g (?t AS ?title) (?d AS ?date) (?s AS ?steam) (?n AS ?links) WHERE { hint:Query hint:optimizer "None" .
          ?g wdt:P31 wd:Q7889 . ?g wdt:P577 ?d . FILTER(?d >= "${s[0]}-01-01T00:00:00Z"^^xsd:dateTime && ?d < "${s[1] + 1}-01-01T00:00:00Z"^^xsd:dateTime)
          ?g wikibase:sitelinks ?n . ?g rdfs:label ?t . FILTER(LANG(?t) IN ("en", "mul")) OPTIONAL { ?g wdt:P1733 ?s } }`.replace('hint:Query', '<http://www.bigdata.com/queryHints#Query>').replace('hint:optimizer', '<http://www.bigdata.com/queryHints#optimizer>'), 75_000).catch(() => null)
        if (rows) rows.forEach(keep)
        else missed++
        report('Reading games, slower route', Math.round((++done / (done + spans.length)) * 85))
      }
    }
    await Promise.all([work(), work()])
    if (missed > 10 || found.size < 1000) throw new Error('Wikidata was too busy, try again later')
  }
  db.exec('CREATE TABLE games (id INTEGER PRIMARY KEY, qid INTEGER, title TEXT, date TEXT, steam INTEGER, links INTEGER, platforms TEXT, series TEXT, makers TEXT, genres TEXT); BEGIN')
  const traits = await extra
  const t = (k, id) => traits[k].get(id)?.join(',') ?? null
  const add = db.prepare('INSERT INTO games(qid, title, date, steam, links, platforms, series, makers, genres) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  for (const g of [...found.values()].sort((a, b) => b[4] - a[4] || (b[3] ? 1 : 0) - (a[3] ? 1 : 0))) add.run(...g, t('series', g[0]), t('makers', g[0]), t('genres', g[0]))
  db.exec('COMMIT; CREATE INDEX games_qid ON games(qid); CREATE INDEX games_steam ON games(steam) WHERE steam IS NOT NULL; CREATE INDEX games_name ON games(title COLLATE NOCASE)')
  index('SELECT id, title, NULL AS original FROM games')
}

try {
  await (what === 'games' ? games() : titles())
  db.exec(`CREATE TABLE meta (built INTEGER); INSERT INTO meta VALUES (${Date.now()}); ANALYZE`)
  db.close()
  console.log('peak MB', Math.round(process.resourceUsage().maxRSS / 1024), 'seconds', Math.round(process.uptime()))
  report('Done', 100)
  process.exitCode = 0
} catch (e) {
  console.error(e)
  process.send?.({ error: e.message })
  try { db.close() } catch {}
  fs.rmSync(out, { force: true })
  process.exitCode = 1
}
process.disconnect?.()
