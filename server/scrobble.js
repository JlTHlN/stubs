import { day, now } from './config.js'
import { getSetting, q } from './db.js'
import { addItem, addLog, Bad, ensureEpisode, findExisting, recount, watchEpisodes } from './store.js'
import { titleByImdb } from './catalog.js'

/** Turn a Plex, Jellyfin or Emby webhook into a recorded viewing. Returns what happened. */
export function scrobble(p, enqueue) {
  const ev = plex(p) || jellyfin(p) || emby(p)
  if (!ev) return { ignored: true }
  // Several people often share one media server, so entries can be limited to one of them.
  const only = getSetting('hookUser')?.toLowerCase()
  const who = p.Account?.title || p.NotificationUsername || p.User?.Name
  if (only && who && String(who).toLowerCase() !== only) return { ignored: true, user: who }
  if (!ev.title) throw new Bad('The webhook did not name a title')
  const info = { type: ev.type, title: ev.title, year: ev.year, imdb: ev.type === 'movie' ? ev.imdb : null, tvdb: null }
  if (info.imdb && !findExisting(info)) Object.assign(info, { runtime: titleByImdb(info.imdb)?.runtime })
  const { id, created } = addItem(info)
  if (created) enqueue(id, { front: true })
  const today = day()
  // Media servers sometimes report the same viewing twice, also on either side of midnight.
  const again = now() - 3 * 36e5
  if (ev.type === 'movie') {
    if (q(`SELECT 1 FROM logs WHERE item_id = ? AND kind = 'watch' AND (day = ? OR created_at > ?)`).get(id, today, again)) return { id, duplicate: true }
    addLog(id, { kind: 'watch', source: ev.source })
  } else {
    const e = ensureEpisode(id, ev.season, ev.number, { title: ev.episode })
    recount(id)
    if (e.watched_on === today || q('SELECT 1 FROM logs WHERE episode_id = ? AND created_at > ?').get(e.id, again)) return { id, duplicate: true }
    watchEpisodes(id, [e.id], { again: true, source: ev.source })
  }
  return { id, recorded: true }
}

function plex(p) {
  const m = p?.Metadata
  if (!p?.event || !m) return null
  if (p.event !== 'media.scrobble') return null
  const imdb = m.Guid?.map(g => /imdb:\/\/(tt\d+)/.exec(g.id)?.[1]).find(Boolean)
  if (m.type === 'movie') return { source: 'plex', type: 'movie', title: m.title, year: m.year, imdb }
  if (m.type === 'episode' && Number.isInteger(m.parentIndex) && Number.isInteger(m.index))
    return { source: 'plex', type: 'show', title: m.grandparentTitle, season: m.parentIndex, number: m.index, episode: m.title }
  return null
}
function jellyfin(p) {
  if (p?.NotificationType !== 'PlaybackStop' || String(p.PlayedToCompletion).toLowerCase() !== 'true') return null
  if (p.ItemType === 'Movie') return { source: 'jellyfin', type: 'movie', title: p.Name, year: Number(p.Year) || null, imdb: p.Provider_imdb }
  if (p.ItemType === 'Episode' && p.SeasonNumber !== undefined && p.EpisodeNumber !== undefined)
    return { source: 'jellyfin', type: 'show', title: p.SeriesName, season: Number(p.SeasonNumber), number: Number(p.EpisodeNumber), episode: p.Name }
  return null
}
function emby(p) {
  const i = p?.Item
  if (p?.Event !== 'playback.stop' || !i || !p.PlaybackInfo?.PlayedToCompletion) return null
  if (i.Type === 'Movie') return { source: 'emby', type: 'movie', title: i.Name, year: i.ProductionYear, imdb: i.ProviderIds?.Imdb }
  if (i.Type === 'Episode' && Number.isInteger(i.ParentIndexNumber) && Number.isInteger(i.IndexNumber))
    return { source: 'emby', type: 'show', title: i.SeriesName, season: i.ParentIndexNumber, number: i.IndexNumber, episode: i.Name }
  return null
}

/** Plex posts multipart forms; the JSON sits in the "payload" part. */
export function readPayload(buf, contentType = '') {
  try {
    if (/multipart/i.test(contentType)) {
      const s = buf.toString('utf8')
      const at = s.indexOf('name="payload"')
      const from = s.indexOf('\r\n\r\n', at) + 4
      const boundary = /boundary="?([^";]+)/i.exec(contentType)[1]
      return JSON.parse(s.slice(from, s.indexOf(`\r\n--${boundary}`, from)))
    }
    return JSON.parse(buf.toString('utf8'))
  } catch { throw new Bad('Could not read the webhook') }
}
