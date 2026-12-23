import fs from 'node:fs/promises'
import path from 'node:path'
import { MEDIA, log, now } from './config.js'
import { getSetting, q, setSetting, tx } from './db.js'
import { addItem, addLog, ensureEpisode, findExisting, patchItem, recount, watchEpisodes, isDay } from './store.js'
import { decode } from './providers.js'
import { saveImage } from './images.js'
import { send, touch } from './live.js'

/**
 * Reads what is already on the NAS: Kodi/Jellyfin/Emby .nfo files when they exist,
 * otherwise folder and file names such as "Heat (1995)" or "Show.S01E02.1080p.mkv".
 */
const VIDEO = /\.(mkv|mp4|avi|m4v|mov|ts|m2ts|wmv|webm|iso|mpg)$/i
const SKIP = /^(\.|@|#|\$|lost\+found|extras?$|featurettes$|trailers?$|samples?$|subs$|subtitles$|behind the scenes$|deleted scenes$)/i
const EPISODE = /[ ._-]s(\d{1,2})[ ._-]?e(\d{1,3})|[ ._-](\d{1,2})x(\d{2,3})\b/i

export function parseName(name) {
  let s = name.replace(VIDEO, '').replace(/\{[^}]*\}|\[[^\]]*\]/g, ' ')
  const imdb = /\btt\d{7,}\b/.exec(name)?.[0] || null
  const paren = /^(.+?)\s*\(((?:19|20)\d\d)\)/.exec(s)
  if (paren) return { title: tidy(paren[1]), year: Number(paren[2]), imdb }
  s = s.replace(/[._]+/g, ' ')
  const ep = /\bs\d{1,2} ?e\d{1,3}\b/i.exec(s)
  if (ep) s = s.slice(0, ep.index)
  // The last plausible year that is not the first word ends the title.
  const years = [...s.matchAll(/\b(19\d\d|20\d\d)\b/g)].filter(m => m.index > 0)
  if (years.length) return { title: tidy(s.slice(0, years.at(-1).index)), year: Number(years.at(-1)[1]), imdb }
  return { title: tidy(s.replace(/\b(2160p|1080p|720p|480p|4k|uhd|bluray|blu-ray|web-?dl|webrip|hdtv|dvdrip|remux|x26[45]|h ?26[45]|hevc|gog|repack|v\d+(\.\d+)*)\b.*$/i, '')), year: null, imdb }
}
const tidy = s => s.replace(/[\s\-([]+$/, '').replace(/\s+/g, ' ').trim()

const tag = (x, t) => { const m = new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`, 'i').exec(x); return m ? decode(m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '').trim()) || null : null }
const tags = (x, t) => [...x.matchAll(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`, 'gi'))].map(m => decode(m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '').trim())).filter(Boolean)

export function parseNfo(xml) {
  const id = kind => new RegExp(`<uniqueid[^>]*type="${kind}"[^>]*>\\s*([^<\\s]+)`, 'i').exec(xml)?.[1]
  const actors = tags(xml, 'actor').map(a => tag(a, 'name')).filter(Boolean)
  const head = xml.replace(/<actor>[\s\S]*?<\/actor>/gi, '')
  const date = tag(head, 'premiered') || tag(head, 'releasedate') || tag(head, 'aired')
  const played = tag(head, 'lastplayed')?.slice(0, 10)
  const mine = Number(tag(head, 'userrating'))
  return {
    title: tag(head, 'title'), original: tag(head, 'originaltitle'), year: Number(tag(head, 'year')) || Number(date?.slice(0, 4)) || null,
    release_date: isDay(date) ? date : null, overview: tag(head, 'plot'), runtime: Number(tag(head, 'runtime')) || null,
    genres: tags(head, 'genre'), creators: tags(head, 'director'), cast_list: actors.slice(0, 12), studio: tag(head, 'studio'),
    imdb: id('imdb') || /\btt\d{7,}\b/.exec(head)?.[0] || null, tvdb: Number(id('tvdb')) || null, tmdb: Number(id('tmdb')) || null,
    season: Number(tag(head, 'season') ?? NaN), episode: Number(tag(head, 'episode') ?? NaN),
    watched: Number(tag(head, 'playcount')) > 0 || tag(head, 'watched') === 'true', played: isDay(played) ? played : null,
    rating: mine > 0 && mine <= 10 ? Math.round(mine * 10) : null,
  }
}

const list = async dir => { try { return await fs.readdir(dir, { withFileTypes: true }) } catch { return [] } }
const readNfo = async file => {
  try {
    if ((await fs.stat(file)).size > 1_000_000) return null
    return parseNfo(await fs.readFile(file, 'utf8'))
  } catch { return null }
}
const inside = p => p === MEDIA || p.startsWith(MEDIA + path.sep)

export async function mediaFolders() {
  const out = []
  for (const a of (await list(MEDIA)).filter(d => d.isDirectory() && !SKIP.test(d.name))) {
    out.push(a.name)
    for (const b of (await list(path.join(MEDIA, a.name))).filter(d => d.isDirectory() && !SKIP.test(d.name)).slice(0, 40)) out.push(`${a.name}/${b.name}`)
    if (out.length > 400) break
  }
  return out
}

let scanning = null
export const isScanning = () => !!scanning
export function scanFolders(enqueue) {
  scanning ??= run(enqueue).finally(() => { scanning = null })
  return scanning
}

async function run(enqueue) {
  const result = { added: 0, seen: 0 }
  const present = new Set()
  let last = 0
  const tell = () => { if (Date.now() - last > 500) { last = Date.now(); send('scan', { ...result, running: true }) } }

  const record = async (info, dir, files, posterNames) => {
    if (!info.title) return null
    result.seen++
    // The folder identifies a title even after it was renamed or matched to another name.
    const old = q('SELECT id, owned_path, deleted_at FROM items WHERE owned_path = ? ORDER BY deleted_at IS NOT NULL').get(dir)
      || findExisting(info) && q('SELECT id, owned_path, deleted_at FROM items WHERE id = ?').get(findExisting(info).id)
    if (old && old.owned_path !== dir && !present.has(old.id)) { q('UPDATE items SET owned_path = ? WHERE id = ?').run(dir, old.id); if (!old.deleted_at) touch(old.id) }
    if (old) present.add(old.id)
    // Taken out of the library by hand, so it stays out for as long as the files are there.
    if (old?.deleted_at) return null
    const { id, created } = old ? { id: old.id, created: false } : addItem({ ...info, owned_path: dir })
    present.add(id)
    if (created) {
      result.added++
      const art = files.find(f => posterNames.test(f.name))
      if (art) {
        const name = await fs.readFile(path.join(art.parentPath || dir, art.name)).then(b => saveImage(b, 'p')).catch(() => null)
        if (name) q('UPDATE items SET poster = coalesce(poster, ?) WHERE id = ?').run(name, id)
      }
      if (info.rating) patchItem(id, { rating: info.rating })
      enqueue(id)
    }
    if (info.watched && info.type === 'movie' && !q('SELECT 1 FROM logs WHERE item_id = ? LIMIT 1').get(id))
      addLog(id, { kind: 'watch', day: info.played, source: 'folder' })
    tell()
    return id
  }

  const POSTER = /^(poster|folder|cover)\.(jpe?g|png|webp)$/i

  const showDir = async (dir, files, guess) => {
    const nfo = files.some(f => f.name.toLowerCase() === 'tvshow.nfo') ? await readNfo(path.join(dir, 'tvshow.nfo')) : null
    const id = await record({ ...(nfo?.title ? nfo : guess), type: 'show' }, dir, files, POSTER)
    if (!id) return
    // Episodes marked watched in the media server's own files.
    const seen = []
    for (const s of [{ name: '' }, ...files.filter(f => f.isDirectory() && !SKIP.test(f.name))])
      for (const f of await list(path.join(dir, s.name))) {
        if (!/\.nfo$/i.test(f.name) || !EPISODE.test(f.name)) continue
        const e = await readNfo(path.join(dir, s.name, f.name))
        if (e?.watched && Number.isInteger(e.season) && Number.isInteger(e.episode)) seen.push(e)
      }
    if (seen.length) tx(() => {
      for (const e of seen) {
        const ep = ensureEpisode(id, e.season, e.episode, { title: e.title, airdate: e.release_date })
        if (!ep.watched) watchEpisodes(id, [ep.id], { when: e.played, source: 'folder' })
      }
      recount(id)
    })
  }

  const walk = async (dir, type, depth) => {
    if (depth > 6) return
    const files = (await list(dir)).filter(f => !SKIP.test(f.name))
    const dirs = files.filter(f => f.isDirectory())
    const videos = files.filter(f => f.isFile() && VIDEO.test(f.name))
    const nfos = files.filter(f => f.isFile() && /\.nfo$/i.test(f.name))
    const base = path.basename(dir)

    if (type === 'game') {
      for (const f of files) {
        if (f.isFile() && !/\.(zip|7z|rar|iso|chd|rvz|cso|nsp|xci|pkg|exe|gba|nds|3ds|sfc|smc|nes|z64|n64|gb|gbc|cue|wbfs)$/i.test(f.name)) continue
        const p = parseName(f.isFile() ? f.name.replace(/\.[^.]+$/, '') : f.name)
        await record({ ...p, title: p.title.replace(/\s*\((usa|europe|japan|world|en|rev)[^)]*\)/gi, ''), imdb: null, type: 'game' }, path.join(dir, f.name), [], POSTER)
      }
      return
    }
    const isShow = files.some(f => f.name.toLowerCase() === 'tvshow.nfo')
      || (type !== 'movie' && depth > 0 && (dirs.some(d => /^(season|series|staffel|s)[ ._-]?\d+$/i.test(d.name)) || videos.some(v => EPISODE.test(v.name))))
    if (isShow) return showDir(dir, files, parseName(base))

    if (type !== 'show') {
      const movies = videos.filter(v => !EPISODE.test(v.name) && !/\b(sample|trailer)\b/i.test(v.name))
      const own = nfos.find(n => n.name.toLowerCase() === 'movie.nfo')
      const single = movies.length > 0 && depth > 0 && (movies.length === 1 || own || movies.every(v => /\b(cd|part|disc)[ ._-]?\d/i.test(v.name)) || movies.every(v => v.name.startsWith(base)))
      if (single) {
        const file = own || nfos.find(n => n.name.replace(/\.nfo$/i, '') === movies[0].name.replace(VIDEO, '')) || (nfos.length === 1 ? nfos[0] : null)
        const nfo = file ? await readNfo(path.join(dir, file.name)) : null
        const fromDir = parseName(base), fromFile = parseName(movies[0].name)
        const guess = fromDir.year || !fromFile.year ? fromDir : fromFile
        await record({ ...(nfo?.title ? nfo : guess), type: 'movie' }, dir, files, /^(.*-)?(poster|folder|cover)\.(jpe?g|png|webp)$/i)
        return
      }
      for (const v of movies) {
        const stem = v.name.replace(VIDEO, '')
        const nfo = nfos.find(n => n.name.replace(/\.nfo$/i, '') === stem)
        const info = nfo ? await readNfo(path.join(dir, nfo.name)) : null
        const art = files.filter(f => f.name.startsWith(stem))
        await record({ ...(info?.title ? info : parseName(v.name)), type: 'movie' }, path.join(dir, v.name), art, /-(poster|cover)\.(jpe?g|png|webp)$/i)
      }
    }
    for (const d of dirs) await walk(path.join(dir, d.name), type, depth + 1)
  }

  const roots = getSetting('mediaFolders')
  let readable = true
  for (const r of roots) {
    const dir = path.resolve(MEDIA, r.path)
    if (!inside(dir)) continue
    if (!(await list(dir)).length) { readable = false; continue }
    await walk(dir, r.type, 0)
  }
  // Only clear "on this server" marks when every folder could be read, so an unmounted disk changes nothing.
  if (readable && roots.length)
    for (const i of q('SELECT id FROM items WHERE owned_path IS NOT NULL').all())
      if (!present.has(i.id)) { q('UPDATE items SET owned_path = NULL WHERE id = ?').run(i.id); touch(i.id) }
  setSetting('lastScan', { at: now(), ...result, unreadable: !readable })
  log(`scan: ${result.seen} titles found, ${result.added} new`)
  send('scan', { ...result, running: false })
  return result
}
