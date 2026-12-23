import { VERSION } from './config.js'
import { getSetting } from './db.js'

const UA = `Stubs/${VERSION} (self-hosted media log)`

/**
 * Wikimedia allows 10 requests a minute from anonymous tools and 200 from tools that give contact details.
 * The contact is optional, set by the owner, and only ever sent to Wikimedia. Background work leaves room for searches.
 */
const isWiki = host => /(^|\.)(wikipedia|wikidata)\.org$/.test(host) && host !== 'query.wikidata.org'
let wikiCalls = []
async function wikiTurn(urgent) {
  for (;;) {
    const cap = (getSetting('contact') ? 180 : 9) - (urgent ? 0 : 3)
    wikiCalls = wikiCalls.filter(t => t > Date.now() - 61_000)
    if (wikiCalls.length < cap) return void wikiCalls.push(Date.now())
    const wait = wikiCalls[wikiCalls.length - cap] + 61_000 - Date.now()
    if (urgent) throw new Error(`Wikipedia is catching its breath, back in ${Math.ceil(wait / 1000)} seconds`)
    await new Promise(r => setTimeout(r, wait + Math.random() * 500))
  }
}
const GAP = { 'api.tvmaze.com': 550, 'store.steampowered.com': 1500, 'query.wikidata.org': 1000 }
const slot = new Map()

export class Offline extends Error {}

/** Polite fetch: per-host spacing, timeout, and retries when a source is busy. */
export async function get(url, { timeout = 12_000, tries = 3, headers = {}, urgent = false, body, raw = false } = {}) {
  if (!getSetting('online')) throw new Offline('Online lookups are turned off')
  const host = new URL(url).host
  for (let n = 1; ; n++) {
    if (isWiki(host)) await wikiTurn(urgent)
    const gap = urgent ? 0 : GAP[host] || 60
    const at = Math.max(Date.now(), slot.get(host) || 0)
    slot.set(host, at + gap)
    if (at > Date.now()) await new Promise(r => setTimeout(r, at - Date.now()))
    let res
    try {
      res = await fetch(url, { headers: { 'User-Agent': isWiki(host) && getSetting('contact') ? `Stubs/${VERSION} (${getSetting('contact')})` : UA, ...headers }, signal: AbortSignal.timeout(timeout), method: body ? 'POST' : 'GET', body })
    } catch (e) {
      if (n >= tries) throw new Error(`${host} did not answer`, { cause: e })
      await new Promise(r => setTimeout(r, 700 * n))
      continue
    }
    if (res.ok) return raw ? res : res.json()
    await res.body?.cancel()
    if (res.status === 404) return null
    if ((res.status === 429 || res.status >= 500) && n < tries) {
      const wait = Math.min(Number(res.headers.get('retry-after')) * 1000 || 1500 * n * n, 60_000)
      slot.set(host, Date.now() + wait)
      await new Promise(r => setTimeout(r, wait))
      continue
    }
    throw new Error(`${host} answered ${res.status}`)
  }
}
