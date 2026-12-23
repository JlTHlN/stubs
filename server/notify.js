import { day, log, now } from './config.js'
import { getSetting, setSetting } from './db.js'
import { Bad, calendar, getItem } from './store.js'

/**
 * One message a day with what came out: new episodes of shows being followed and releases on the
 * watchlist. It goes to a single address the owner enters, and nowhere else.
 */

/** Turn dated entries into one line per title. */
export function outBetween(from, to) {
  const { episodes, releases } = calendar(from, to, 1000)
  const out = new Map()
  for (const e of episodes) {
    if (e.watched) continue
    const key = `${e.itemId}|${e.day}`
    const hit = out.get(key)
    if (hit) { hit.count++; hit.last = e; continue }
    const i = getItem(e.itemId)
    out.set(key, { itemId: i.id, type: 'show', title: i.title, day: e.day, count: 1, first: e, last: e })
  }
  const code = e => `S${e.season} E${e.number}`
  const list = [...out.values()].map(({ first, last, count, ...x }) => ({
    ...x, id: `e${first.id}`, text: count > 1 ? `${code(first)} to ${code(last)}` : `${code(first)}${first.title && !/^(episode \d+|tba)$/i.test(first.title) ? `, ${first.title}` : ''}`,
  }))
  for (const r of releases) { const i = getItem(r.itemId); list.push({ itemId: i.id, id: `r${i.id}`, type: i.type, title: i.title, day: r.day, text: i.type === 'game' ? 'released' : 'in release' }) }
  return list.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
}

export const KINDS = ['ntfy', 'discord', 'gotify', 'other']

/** Deliver a message. Throws with a readable reason when the address does not accept it. */
export async function deliver({ title, message, items = [] }, { kind, url } = getSetting('notify')) {
  let to
  try { to = new URL(url) } catch { throw new Bad('That is not a web address') }
  if (!/^https?:$/.test(to.protocol)) throw new Bad('The address has to start with http or https')
  const headers = { 'Content-Type': 'application/json' }
  if (to.username || to.password) {
    headers.Authorization = `Basic ${Buffer.from(`${decodeURIComponent(to.username)}:${decodeURIComponent(to.password)}`).toString('base64')}`
    to.username = to.password = ''
  }
  let body
  if (kind === 'ntfy') {
    // ntfy takes the topic from the message when it is sent as JSON, which also allows any script in titles.
    const parts = to.pathname.split('/').filter(Boolean)
    const topic = parts.pop()
    if (!topic) throw new Bad('Add the topic to the end of the address, like https://ntfy.sh/my-topic')
    to.pathname = '/' + parts.join('/')
    body = { topic, title, message, tags: ['ticket'] }
  } else if (kind === 'discord') body = { content: `**${title}**\n${message}`.slice(0, 1990), allowed_mentions: { parse: [] } }
  else if (kind === 'gotify') body = { title, message, priority: 5 }
  else body = { title, message, text: `${title}\n${message}`, items: items.map(({ type, title, text, day }) => ({ type, title, text, day })) }
  let res
  try { res = await fetch(to, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) }) } catch { throw new Bad(`${to.host} did not answer`, 502) }
  await res.body?.cancel()
  if (!res.ok) throw new Bad(`${to.host} answered ${res.status}`, 502)
}

let retry = 0
/** Called every few minutes. Sends once a day, and catches up on up to three days if the server was off. */
export async function notifyDue(clock = new Date()) {
  const n = getSetting('notify')
  const today = day(clock), last = getSetting('notified')
  if (!n?.url || last === today || clock.getHours() < n.hour || now() < retry) return false
  const back = by => day(new Date(clock.getTime() - by * 864e5))
  let from = today
  for (let d = 1; d <= 3 && last && last < back(d); d++) from = back(d)
  const items = outBetween(from, today)
  if (items.length) {
    try {
      const line = i => `${i.title}: ${i.text}${i.day === today ? '' : i.day === back(1) ? ' (yesterday)' : ` (${i.day})`}`
      const shown = items.slice(0, 20).map(line)
      if (items.length > 20) shown.push(`and ${items.length - 20} more`)
      await deliver({ title: 'Out today', message: shown.join('\n'), items })
      setSetting('notifyError', null)
    } catch (e) {
      retry = now() + 36e5
      setSetting('notifyError', { at: now(), text: e.message })
      log('notification:', e.message)
      return false
    }
  }
  setSetting('notified', today)
  return items.length > 0
}

// ---------- calendar feed ----------

const plain = s => String(s).replace(/[\\;,]/g, '\\$&').replace(/\r?\n/g, '\\n')
/** Lines in a calendar file may be 75 bytes long, and a character must not be cut in two. */
function fold(line) {
  const out = []
  let part = '', size = 0
  for (const ch of line) {
    const n = Buffer.byteLength(ch)
    if (size + n > 74) { out.push(part); part = ' '; size = 1 }
    part += ch
    size += n
  }
  return [...out, part].join('\r\n')
}

/** The coming year and the past month as an iCalendar file that phones and mail programs can subscribe to. */
export function calendarFile() {
  const at = n => day(new Date(now() + n * 864e5))
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '')
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Stubs//Releases//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Stubs', 'REFRESH-INTERVAL;VALUE=DURATION:PT6H', 'X-PUBLISHED-TTL:PT6H']
  for (const e of outBetween(at(-30), at(365))) lines.push('BEGIN:VEVENT', `UID:${e.id}-${e.day}@stubs`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${e.day.replaceAll('-', '')}`,
    fold(`SUMMARY:${plain(`${e.title}: ${e.text}`)}`), 'TRANSP:TRANSPARENT', 'END:VEVENT')
  return [...lines, 'END:VCALENDAR', ''].join('\r\n')
}
