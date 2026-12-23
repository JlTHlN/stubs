import { get } from './net.js'
import { getSetting } from './db.js'
import { day } from './config.js'

/**
 * Metadata sources that need no account and no API key:
 *   movies: Cinemeta, Wikipedia      shows: TVmaze, Cinemeta      games: Steam store, Wikipedia + Wikidata
 * Every search returns the same candidate shape: { type, title, year, thumb, note, source, <ids> }
 */
const on = name => getSetting('sources')[name] !== false
const enc = encodeURIComponent
const strip = s => (s ? decode(s.replace(/<br\s*\/?>|<\/p>/gi, '\n').replace(/<[^>]*>/g, '')).replace(/\n{2,}/g, '\n\n').trim() || null : null)
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', reg: '®', trade: '™', copy: '©' }
export const decode = s => s.replace(/&(#x?[\da-f]+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(Number(e[1] === 'x' || e[1] === 'X' ? '0' + e.slice(1) : e.slice(1)) || 32) : ENT[e.toLowerCase()] ?? m)
const yearOf = s => Number(/\b(1[89]\d\d|20\d\d)\b/.exec(s || '')?.[1]) || null
const noTrack = u => (u ? u.split('?')[0] : null)
export const norm = s => (s || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^(the|a|an) /, '')

const metahub = (kind, size, imdb) => `https://images.metahub.space/${kind}/${size}/${imdb}/img`
const steamImg = 'https://shared.steamstatic.com/store_item_assets/'

// ---------- search ----------

const SEARCH = {
  movie: [
    ['cinemeta', async term => ((await get(`https://v3-cinemeta.strem.io/catalog/movie/top/search=${enc(term)}.json`, { urgent: true, tries: 1, timeout: 7000 }))?.metas || [])
      .slice(0, 12).map(m => ({ type: 'movie', title: m.name, year: yearOf(m.releaseInfo), imdb: m.imdb_id || m.id, thumb: m.poster, source: 'Cinemeta' }))],
  ],
  show: [
    ['tvmaze', async term => ((await get(`https://api.tvmaze.com/search/shows?q=${enc(term)}`, { urgent: true, tries: 1, timeout: 7000 })) || [])
      .slice(0, 12).map(({ show: s }) => ({
        type: 'show', title: s.name, year: yearOf(s.premiered), tvmaze: s.id, imdb: s.externals?.imdb, tvdb: s.externals?.thetvdb,
        thumb: s.image?.medium, note: [s.network?.name || s.webChannel?.name, s.status].filter(Boolean).join(', '), source: 'TVmaze',
      }))],
    ['cinemeta', async term => ((await get(`https://v3-cinemeta.strem.io/catalog/series/top/search=${enc(term)}.json`, { urgent: true, tries: 1, timeout: 7000 }))?.metas || [])
      .slice(0, 8).map(m => ({ type: 'show', title: m.name, year: yearOf(m.releaseInfo), imdb: m.imdb_id || m.id, thumb: m.poster, source: 'Cinemeta' }))],
  ],
  game: [
    ['steam', async term => ((await get(`https://store.steampowered.com/api/storesearch/?term=${enc(term)}&l=english&cc=US`, { urgent: true, tries: 1, timeout: 7000 }))?.items || [])
      .filter(g => g.type === 'app' && !/\b(soundtrack|ost|artbook|demo|season pass)\b/i.test(g.name))
      .map(g => ({ type: 'game', title: clean(g.name), steam: g.id, thumb: g.tiny_image, wide: true, source: 'Steam' }))],
    ['wikipedia', term => wikiSearch('game', term)],
  ],
}
const clean = s => s.replace(/[™®©]/g, '').trim()

const INFOBOX = { movie: 'Infobox film', game: 'Infobox video game', show: 'Infobox television' }
async function wikiSearch(type, term, limit = 10) {
  const r = await get(`https://en.wikipedia.org/w/api.php?action=query&format=json&formatversion=2&generator=search&gsrlimit=${limit}`
    + `&gsrsearch=${enc(`hastemplate:"${INFOBOX[type]}" ${term}`)}&prop=pageimages|description|pageprops&pilicense=any&piprop=original|thumbnail&pithumbsize=300&ppprop=wikibase_item`,
  { urgent: true, tries: 1, timeout: 7000 })
  return (r?.query?.pages || []).sort((a, b) => a.index - b.index).filter(p => !/franchise|series|soundtrack|list of/i.test(p.description || ''))
    .map(p => ({
      type, title: p.title.replace(/ \([^)]*(film|game|series|video)[^)]*\)$/i, ''), page: p.title, year: yearOf(p.description), wikidata: p.pageprops?.wikibase_item,
      thumb: noTrack(p.thumbnail?.source), note: p.description, source: 'Wikipedia',
    }))
}

/** A pasted link or id names exactly one title: { imdb }, { steam } or { tvmaze }. */
export function readLink(term) {
  const imdb = /\btt\d{7,9}\b/.exec(term)?.[0]
  if (imdb) return { imdb }
  const steam = Number(/store\.steampowered\.com\/(?:agecheck\/)?app\/(\d+)/.exec(term)?.[1])
  if (steam) return { steam }
  const tvmaze = Number(/tvmaze\.com\/shows\/(\d+)/.exec(term)?.[1])
  return tvmaze ? { tvmaze } : null
}
async function byLink({ imdb, steam, tvmaze }) {
  const as = (type, d, source) => (d ? [{ type, ...d.fields, thumb: d.poster?.[0], wide: false, source }] : [])
  if (steam) return on('steam') ? as('game', await steamDetails(steam), 'Steam') : []
  if (tvmaze) return on('tvmaze') ? as('show', await show({ tvmaze }), 'TVmaze') : []
  if (!on('cinemeta')) return []
  const [m, s] = await Promise.all(['movie', 'series'].map(k => cinemeta(k, imdb).catch(() => null)))
  return s ? as('show', s, 'Cinemeta') : as('movie', m, 'Cinemeta')
}

/** Ask all enabled sources at once. A slow or broken source never blocks the others. */
const recent = new Map()
export async function searchOnline(term, types = ['movie', 'show', 'game']) {
  const key = `${types}|${term.toLowerCase()}`
  const hit = recent.get(key)
  if (hit && Date.now() - hit.at < 600_000) return hit.value
  const errors = []
  const link = readLink(term)
  if (link) return { results: await byLink(link).catch(e => { errors.push(e.message); return [] }), errors }
  const jobs = types.flatMap(t => SEARCH[t].filter(([n]) => on(n)).map(([n, fn]) => fn(term).catch(e => { errors.push(e.message); return [] })))
  const value = { results: merge((await Promise.all(jobs)).flat(), term), errors }
  if (!errors.length) recent.set(key, { at: Date.now(), value })
  if (recent.size > 200) recent.delete(recent.keys().next().value)
  return value
}

/** Fold duplicates from different sources into one candidate and rank by closeness to the query. */
export function merge(list, term) {
  const out = []
  const byKey = new Map()
  for (const c of list) {
    const title = norm(c.title)
    const keys = [c.imdb && `i${c.imdb}`, c.steam && `s${c.steam}`, c.wikidata && `w${c.wikidata}`, c.year ? `${c.type}|${title}|${c.year}` : `${c.type}|${title}|`].filter(Boolean)
    let hit = keys.map(k => byKey.get(k)).find(Boolean)
    // Steam search has no year, so a single same-named game is treated as the same one.
    if (!hit && c.type === 'game') hit = out.find(o => o.type === 'game' && norm(o.title) === title && (!o.year || !c.year))
    if (hit) {
      for (const k in c) if (hit[k] === undefined || hit[k] === null) hit[k] = c[k]
      if (hit.wide && c.thumb && !c.wide) { hit.thumb = c.thumb; hit.wide = false }
    } else out.push((hit = { ...c }))
    for (const k of keys) byKey.set(k, hit)
  }
  const { text, year } = splitYear(term)
  const want = norm(text)
  const score = c => {
    const t = norm(c.title)
    return (t === want ? 100 : t.startsWith(want + ' ') ? 60 : t.startsWith(want) ? 50 : t.includes(want) ? 25 : 0)
      + (year && c.year === year ? 80 : 0) + (c.votes ? Math.log10(c.votes) * 9 : 0) + (c.thumb ? 4 : 0)
  }
  return out.map((c, n) => [score(c) - n * 0.6, c]).sort((a, b) => b[0] - a[0]).map(x => x[1])
}
export function splitYear(term) {
  const m = /^(.+?)[\s(]+((?:19|20)\d\d)\)?$/.exec(term.trim())
  return m ? { text: m[1], year: Number(m[2]) } : { text: term.trim(), year: null }
}

const same = (item, c) => norm(c.title) === norm(item.title) && (!item.year || !c.year || Math.abs(c.year - item.year) <= 1)

// ---------- full details ----------
// Each returns { fields, episodes?, poster?: [urls to try], backdrop?: [urls] } or null.

export async function fetchDetails(item) {
  if (item.type === 'movie') return movie(item)
  if (item.type === 'show') return show(item)
  return game(item)
}

const minutes = s => {
  const h = /(\d+)\s*h/.exec(s || ''), m = /(\d+)\s*min/.exec(s || '')
  return (h ? h[1] * 60 : 0) + (m ? Number(m[1]) : 0) || null
}
const dayOf = s => (/^\d{4}-\d\d-\d\d/.test(s || '') && !s.startsWith('0000') ? s.slice(0, 10) : null)
/** The date here at the moment something airs: a Saturday night show in New York is out on Sunday in Dubai. */
export const localDay = stamp => (!dayOf(stamp) || /T00:00:00(\.0+)?(Z|\+00:00)$/.test(stamp) || !stamp.includes('T') ? dayOf(stamp) : day(new Date(stamp)))

async function cinemeta(kind, imdb) {
  const m = (await get(`https://v3-cinemeta.strem.io/meta/${kind}/${imdb}.json`))?.meta
  if (!m?.name) return null
  return {
    fields: {
      imdb, tmdb: m.moviedb_id, title: m.name, year: yearOf(m.year || m.releaseInfo), release_date: dayOf(m.released), runtime: minutes(m.runtime),
      overview: strip(m.description), genres: m.genres || m.genre, creators: m.director || m.writer, cast_list: m.cast,
      ext_rating: Math.round(Number(m.imdbRating) * 10) || null,
      state: kind === 'series' ? (/[–-]\s*\d{4}/.test(m.releaseInfo || '') ? 'Ended' : /[–-]$/.test(m.releaseInfo || '') ? 'Running' : null) : null,
    },
    episodes: kind === 'series' ? (m.videos || []).map(v => ({ season: v.season, number: v.number ?? v.episode, title: v.name || v.title, airdate: localDay(v.released || v.firstAired), overview: v.overview || v.description })) : null,
    poster: [metahub('poster', 'medium', imdb), m.poster].filter(Boolean),
    backdrop: [metahub('background', 'medium', imdb)],
  }
}

async function movie(item) {
  let { imdb } = item
  if (!imdb && on('cinemeta')) imdb = (await SEARCH.movie[0][1](item.title)).find(c => same(item, c))?.imdb
  const main = imdb && on('cinemeta') ? await cinemeta('movie', imdb) : null
  if (main?.fields.overview) return main
  const wiki = on('wikipedia') ? await wikiDetails(item) : null
  return combine(main, wiki)
}

async function show(item) {
  let main = null
  if (on('tvmaze')) {
    let id = item.tvmaze
    if (!id && item.imdb) id = (await get(`https://api.tvmaze.com/lookup/shows?imdb=${item.imdb}`))?.id
    if (!id && item.tvdb) id = (await get(`https://api.tvmaze.com/lookup/shows?thetvdb=${item.tvdb}`))?.id
    if (!id && !item.imdb) id = (await SEARCH.show[0][1](item.title)).find(c => same(item, c))?.tvmaze
    const s = id ? await get(`https://api.tvmaze.com/shows/${id}?embed[]=episodes&embed[]=cast`) : null
    if (s) {
      const imdb = s.externals?.imdb || item.imdb
      main = {
        fields: {
          tvmaze: s.id, imdb, tvdb: s.externals?.thetvdb, title: s.name, year: yearOf(s.premiered), release_date: s.premiered, end_date: s.ended,
          runtime: s.averageRuntime || s.runtime, overview: strip(s.summary), genres: s.genres?.length ? s.genres : s.type ? [s.type] : null,
          studio: s.network?.name || s.webChannel?.name, state: s.status === 'To Be Determined' ? 'Running' : s.status,
          cast_list: (s._embedded?.cast || []).slice(0, 12).map(c => c.person.name),
          ext_rating: s.rating?.average ? Math.round(s.rating.average * 10) : null,
        },
        episodes: (s._embedded?.episodes || []).map(e => ({ season: e.season, number: e.number, title: e.name, airdate: (e.airtime && localDay(e.airstamp)) || e.airdate || null, runtime: e.runtime, overview: strip(e.summary) })),
        poster: [imdb && metahub('poster', 'medium', imdb), s.image?.original, s.image?.medium].filter(Boolean),
        backdrop: imdb ? [metahub('background', 'medium', imdb)] : [],
      }
    }
  }
  if (main) return main
  let { imdb } = item
  if (!on('cinemeta')) return null
  if (!imdb) imdb = (await SEARCH.show[1][1](item.title)).find(c => same(item, c))?.imdb
  return imdb ? cinemeta('series', imdb) : null
}

async function game(item) {
  let { steam } = item
  let found = null
  if (!steam && !item.wikidata) {
    const { results } = await searchOnline(item.title, ['game'])
    found = results.find(c => same(item, c))
    steam = found?.steam
  }
  const a = steam && on('steam') ? await steamDetails(steam).catch(() => null) : null
  // Steam plus the offline catalogue already cover a PC game, so save the small Wikipedia allowance for the rest.
  if (a?.fields.overview && item.wikidata && item.platforms?.length) return a
  const b = on('wikipedia') ? await wikiDetails({ ...item, wikidata: item.wikidata || found?.wikidata, page: found?.page }).catch(() => null) : null
  if (!a && b?.fields.steam && on('steam')) return combine(await steamDetails(b.fields.steam).catch(() => null), b)
  return combine(a, b)
}

async function steamDetails(id) {
  const [info, assets] = await Promise.all([
    get(`https://store.steampowered.com/api/appdetails?appids=${id}&l=english`),
    get(`https://api.steampowered.com/IStoreBrowseService/GetItems/v1?input_json=${enc(JSON.stringify({
      ids: [{ appid: id }], context: { language: 'english', country_code: 'US' }, data_request: { include_assets: true, include_release: true, include_reviews: true },
    }))}`).catch(() => null),
  ])
  const d = info?.[id]?.data
  const s = assets?.response?.store_items?.[0]
  if (!d && !s?.name) return null
  const url = f => (f ? steamImg + s.assets.asset_url_format.replace('${FILENAME}', f) : null)
  const at = s?.release?.original_release_date || s?.release?.steam_release_date || s?.release?.original_steam_release_date
  const date = at ? new Date(at * 1000).toISOString().slice(0, 10) : null
  const p = d?.platforms || {}
  return {
    fields: {
      steam: id, title: clean(d?.name || s.name), year: yearOf(date) || yearOf(d?.release_date?.date), release_date: date,
      overview: strip(d?.short_description), genres: d?.genres?.map(g => g.description).filter(g => !/early access|free to play/i.test(g)),
      creators: d?.developers, studio: d?.publishers?.join(', '), platforms: [p.windows && 'PC', p.mac && 'Mac', p.linux && 'Linux'].filter(Boolean),
      ext_rating: d?.metacritic?.score || s?.reviews?.summary_filtered?.percent_positive || null,
      state: d?.release_date?.coming_soon ? 'Upcoming' : null,
    },
    poster: s?.assets ? [url(s.assets.library_capsule_2x), url(s.assets.library_capsule), url(s.assets.header)].filter(Boolean)
      : [`${steamImg}steam/apps/${id}/library_600x900.jpg`, d?.header_image].filter(Boolean),
    backdrop: s?.assets ? [url(s.assets.library_hero)].filter(Boolean) : [],
  }
}

const CLAIMS = { P178: 'creators', P123: 'studio', P400: 'platforms', P136: 'genres', P57: 'creators', P161: 'cast_list' }
async function wikiDetails(item) {
  let { wikidata: qid, page } = item
  if (!qid && !page) {
    const hit = (await wikiSearch(item.type, item.title)).find(c => same(item, c))
    if (!hit) return null
    qid = hit.wikidata
    page = hit.page
  }
  const fields = { wikidata: qid }
  if (qid) {
    const e = (await get(`https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&ids=${qid}&props=claims|sitelinks|labels&languages=en|mul&sitefilter=enwiki`))?.entities?.[qid]
    if (e?.claims) {
      page = e.sitelinks?.enwiki?.title || page
      fields.title = e.labels?.en?.value || e.labels?.mul?.value
      const val = p => (e.claims[p] || []).filter(c => c.rank !== 'deprecated').map(c => c.mainsnak?.datavalue?.value).filter(Boolean)
      const dates = val('P577').map(v => v.time.slice(1, 11)).sort()
      if (dates.length) {
        fields.year = Number(dates[0].slice(0, 4))
        fields.release_date = dates.find(d => !d.includes('-00') && Number(d.slice(0, 4)) === fields.year) || null
      }
      fields.imdb = val('P345')[0]
      fields.steam = Number(val('P1733')[0]) || null
      const wanted = Object.keys(CLAIMS).flatMap(p => val(p).slice(0, 10).map(v => [CLAIMS[p], v.id]))
      if (wanted.length) {
        const ids = [...new Set(wanted.map(w => w[1]))].slice(0, 50)
        const names = (await get(`https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&ids=${ids.join('|')}&props=labels&languages=en|mul`))?.entities || {}
        for (const [field, id] of wanted) {
          const l = names[id]?.labels?.en?.value || names[id]?.labels?.mul?.value
          if (!l) continue
          if (field === 'studio') fields.studio ??= l
          else (fields[field] ??= []).push(field === 'genres' ? genre(l) : field === 'platforms' ? PLATFORM[l] || l : l)
        }
      }
    }
  }
  const p = page && (await get(`https://en.wikipedia.org/w/api.php?action=query&format=json&formatversion=2&redirects=1&titles=${enc(page)}&prop=pageimages|extracts&pilicense=any&piprop=original&exintro=1&explaintext=1`))?.query?.pages?.[0]
  if (p?.extract) fields.overview = p.extract.split('\n')[0].slice(0, 1500)
  return { fields, poster: [noTrack(p?.original?.source)].filter(u => u && /\.(jpe?g|png|webp|gif)$/i.test(u)) }
}
export const PLATFORM = {
  'Microsoft Windows': 'PC', Windows: 'PC', macOS: 'Mac', 'PlayStation 5': 'PS5', 'PlayStation 4': 'PS4', 'PlayStation 3': 'PS3', 'PlayStation 2': 'PS2',
  'Nintendo Switch': 'Switch', 'Nintendo Switch 2': 'Switch 2', 'Xbox Series X and Series S': 'Xbox Series', 'Xbox Series X/S': 'Xbox Series',
  'Nintendo Entertainment System': 'NES', 'Super Nintendo Entertainment System': 'SNES', 'Nintendo GameCube': 'GameCube',
}
const genre = g => { g = g.replace(/ (video )?game$| film$/i, ''); return g[0].toUpperCase() + g.slice(1) }

function combine(a, b) {
  if (!a || !b) return a || b
  const fields = { ...b.fields }
  for (const k in a.fields) if (a.fields[k] !== null && a.fields[k] !== undefined && a.fields[k] !== '') fields[k] = a.fields[k]
  // Steam only knows PC platforms, and its date is the Steam release, so prefer the original ones.
  if (a.fields.platforms && b.fields.platforms) fields.platforms = [...new Set([...a.fields.platforms, ...b.fields.platforms])]
  // A gap of more than two years means a later port, not an early-access start.
  if (b.fields.year && a.fields.year && b.fields.year < a.fields.year - 2) { fields.year = b.fields.year; fields.release_date = b.fields.release_date }
  return { fields, episodes: a.episodes || b.episodes, poster: [...(a.poster || []), ...(b.poster || [])], backdrop: a.backdrop || b.backdrop }
}
