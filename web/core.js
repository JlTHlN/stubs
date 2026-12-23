// ---------- templating ----------
class Raw { constructor(s) { this.s = s } toString() { return this.s } }
const MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const esc = s => String(s).replace(/[&<>"']/g, c => MAP[c])
const put = v => (v === null || v === undefined || v === false || v === true ? '' : v instanceof Raw ? v.s : Array.isArray(v) ? v.map(put).join('') : esc(v))
/** Tagged template. Every value is escaped unless it is itself an html`` result. */
export function html(parts, ...vals) {
  let out = parts[0]
  for (let i = 0; i < vals.length; i++) out += put(vals[i]) + parts[i + 1]
  return new Raw(out)
}
export const icon = name => html`<svg class="i" aria-hidden="true"><use href="#i-${name}"/></svg>`

const broken = new Set()
/** A picture that will not load gives way to its spare, then to a plain cover. It is remembered, so a redraw does not ask for it again. */
export function giveUp(img) {
  broken.add(img.getAttribute('src'))
  const { spare } = img.dataset
  delete img.dataset.spare
  if (spare && !broken.has(spare)) return img.setAttribute('src', spare)
  if (!img.closest('.poster, .stub') || img.previousElementSibling?.classList.contains('blank')) return img.remove()
  const name = document.createElement('b'), cover = document.createElement('span')
  name.textContent = img.dataset.title || ''
  cover.className = img.closest('.poster') ? 'blank' : 'noimg'
  cover.append(name)
  img.replaceWith(cover)
}
/** Update a live element to match new markup, keeping nodes, focus and typed text where possible. */
export function morph(el, markup) {
  const t = document.createElement('template')
  t.innerHTML = String(markup)
  if (broken.size) for (const img of t.content.querySelectorAll('img')) if (broken.has(img.getAttribute('src'))) giveUp(img)
  sync(el, t.content)
}
function sync(from, to) {
  const keyed = new Map()
  for (const c of from.children) if (c.dataset.key) keyed.set(c.dataset.key, c)
  let at = from.firstChild
  for (let next = to.firstChild; next;) {
    const after = next.nextSibling
    const key = next.dataset?.key
    let old = key ? keyed.get(key) : at && !at.dataset?.key && at.nodeName === next.nodeName ? at : null
    if (old && old.nodeName !== next.nodeName) old = null
    if (!old) from.insertBefore(next, at)
    else {
      if (old === at) at = at.nextSibling
      else from.insertBefore(old, at)
      if (old.nodeType === 1) patch(old, next)
      else if (old.data !== next.data) old.data = next.data
    }
    next = after
  }
  while (at) { const n = at.nextSibling; at.remove(); at = n }
}
function patch(old, next) {
  if (old.isEqualNode(next) && old.nodeName !== 'INPUT') return
  const active = old === document.activeElement
  for (const a of [...old.attributes]) if (!next.hasAttribute(a.name) && !(a.name === 'open' && old.nodeName === 'DETAILS')) old.removeAttribute(a.name)
  for (const a of next.attributes) if (old.getAttribute(a.name) !== a.value && !(a.name === 'open' && old.nodeName === 'DETAILS')) old.setAttribute(a.name, a.value)
  if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(old.nodeName)) return
  if (old.nodeName === 'INPUT') {
    if (old.type === 'checkbox' || old.type === 'radio') old.checked = next.hasAttribute('checked')
    else if (old.type !== 'file') old.value = next.getAttribute('value') ?? ''
    return
  }
  if (old.nodeName === 'TEXTAREA') { old.value = next.textContent; return }
  sync(old, next)
  if (old.nodeName === 'SELECT') old.value = next.querySelector('[selected]')?.value ?? next.options[0]?.value
}

// ---------- server ----------
export class ApiError extends Error { constructor(m, code) { super(m); this.code = code } }
export async function api(method, path, data, opts = {}) {
  let res
  try {
    res = await fetch('/api' + path, {
      method, signal: opts.signal, headers: method === 'GET' ? {} : { 'X-Stubs': '1', ...(data instanceof Blob ? {} : { 'Content-Type': 'application/json' }) },
      body: data === undefined ? undefined : data instanceof Blob ? data : JSON.stringify(data),
    })
  } catch (e) {
    if (e.name === 'AbortError') throw e
    throw new ApiError('Cannot reach the server. Check that it is running.', 0)
  }
  const out = await res.json().catch(() => ({}))
  if (res.status === 401 && path !== '/login') { location.reload(); throw new ApiError('Signed out', 401) }
  if (!res.ok) throw new ApiError(out.error || `The server answered ${res.status}`, res.status)
  return out
}
export const post = (p, d = {}) => api('POST', p, d)
export const patchApi = (p, d) => api('PATCH', p, d)

// ---------- state ----------
export const S = { items: new Map(), lists: [], settings: {}, today: '', catalog: {}, pending: 0, rev: null, online: true }
export const bus = new EventTarget()
const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }))

export async function loadAll() {
  const res = await fetch('/api/boot')
  if (res.status === 401) throw new ApiError('Sign in', 401)
  if (!res.ok) throw new ApiError('The server could not load your library', res.status)
  const b = await res.json()
  if (S.build && S.build !== b.build) return location.reload() // the app itself was updated
  S.items = new Map(b.items.map(i => [i.id, i]))
  for (const k of ['lists', 'settings', 'today', 'catalog', 'pending', 'rev', 'build', 'version']) S[k] = b[k]
}

let source = null
// Handled one at a time and in order, so a slow full reload can never overwrite a newer change.
let turn = Promise.resolve()
const inOrder = fn => e => { const m = JSON.parse(e.data); turn = turn.then(() => fn(m)).catch(x => console.error(x)) }
/** Live connection: anything recorded on another screen, or refreshed in the background, shows up here. */
export function connect() {
  if (source || document.hidden) return
  source = new EventSource('/api/live')
  source.addEventListener('hello', inOrder(async m => {
    S.online = true
    broken.clear()
    S.pending = m.pending
    if (m.rev !== S.rev) { await loadAll().catch(() => {}); emit('change', { all: true }) }
    emit('online')
  }))
  source.addEventListener('change', inOrder(async m => {
    S.rev = m.rev
    if (m.reload || m.kinds.length) await loadAll().catch(() => {})
    for (const i of m.items || []) S.items.set(i.id, i)
    for (const id of m.removed || []) S.items.delete(id)
    emit('change', m)
  }))
  source.addEventListener('day', inOrder(async () => { await loadAll().catch(() => {}); emit('change', { all: true }) }))
  source.addEventListener('queue', e => { S.pending = JSON.parse(e.data).pending; emit('queue') })
  source.addEventListener('catalog', e => { S.catalog = JSON.parse(e.data); emit('catalog') })
  source.addEventListener('scan', e => { S.scan = JSON.parse(e.data); emit('scan') })
  source.addEventListener('notice', e => toast(JSON.parse(e.data).text))
  source.onerror = () => { S.online = false; emit('online') }
}
// Browsers allow only six connections per server, so tabs in the background let go of theirs.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { source?.close(); source = null } else connect()
})

// ---------- words and numbers ----------
export const TYPE = {
  movie: { one: 'Film', many: 'Films', path: '/movies' },
  show: { one: 'Show', many: 'Shows', path: '/shows' },
  game: { one: 'Game', many: 'Games', path: '/games' },
}
const LABEL = {
  movie: { planned: 'Watchlist', active: 'Watching', done: 'Watched', paused: 'Paused', dropped: 'Dropped' },
  show: { planned: 'Watchlist', active: 'Watching', done: 'Finished', paused: 'Paused', dropped: 'Dropped' },
  game: { planned: 'Backlog', active: 'Playing', done: 'Finished', paused: 'Paused', dropped: 'Dropped' },
  any: { planned: 'Planned', active: 'In progress', done: 'Finished', paused: 'Paused', dropped: 'Dropped' },
}
export const STATUSES = ['planned', 'active', 'done', 'paused', 'dropped']
export const label = (type, status) => LABEL[type || 'any'][status]
export const nf = new Intl.NumberFormat()
export const plural = (n, one, many = one + 's') => `${nf.format(n)} ${n === 1 ? one : many}`
export const score = r => (r ? (r % 10 ? (r / 10).toFixed(1) : String(r / 10)) : '')
export const ep = (s, n) => `S${s} E${n}`
export function duration(min) {
  min = Math.round(min || 0)
  const h = Math.floor(min / 60), m = min % 60
  return h ? (m ? `${nf.format(h)}h ${m}m` : `${nf.format(h)}h`) : `${m}m`
}
const at = d => new Date(d + 'T12:00:00')
const F = o => new Intl.DateTimeFormat(undefined, o)
const fLong = F({ day: 'numeric', month: 'short', year: 'numeric' }), fShort = F({ day: 'numeric', month: 'short' }), fWeek = F({ weekday: 'long' }), fWd = F({ weekday: 'short' }), fMonth = F({ month: 'long', year: 'numeric' }), fMon = F({ month: 'short' })
export const longDate = d => fLong.format(at(d))
export const shortDate = d => (d.slice(0, 4) === S.today.slice(0, 4) ? fShort : fLong).format(at(d))
export const monthName = d => fMonth.format(at(d.length === 7 ? d + '-01' : d))
export const monthShort = d => fMon.format(at(d.length === 7 ? d + '-01' : d))
export const weekday = d => fWd.format(at(d))
export const addDays = (d, n) => { const t = at(d); t.setDate(t.getDate() + n); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}` }
export const daysTo = d => Math.round((at(d) - at(S.today)) / 864e5)
export function when(d) {
  const n = daysTo(d)
  if (n === 0) return 'Today'
  if (n === 1) return 'Tomorrow'
  if (n === -1) return 'Yesterday'
  if (n > 1 && n < 7) return fWeek.format(at(d))
  return shortDate(d)
}
/** The same, for use in the middle of a sentence. */
export const whenLow = d => (Math.abs(daysTo(d)) < 2 ? when(d).toLowerCase() : when(d))
export function ago(ts) {
  const m = Math.round((Date.now() - ts) / 60000)
  if (m < 2) return 'just now'
  if (m < 60) return `${m} minutes ago`
  if (m < 1440) return `${plural(Math.round(m / 60), 'hour')} ago`
  return `${plural(Math.round(m / 1440), 'day')} ago`
}
export const size = b => (b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`)
export const fold = s => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()

// ---------- toasts ----------
export function toast(text, action, run) {
  const box = document.getElementById('toasts')
  const el = document.createElement('div')
  el.className = 'toast'
  el.innerHTML = String(html`<span>${text}</span>${action && html`<button>${action}</button>`}`)
  const close = () => { el.classList.add('out'); setTimeout(() => el.remove(), 200) }
  el.querySelector('button')?.addEventListener('click', () => { close(); attempt(run) })
  while (box.children.length > 2) box.firstChild.remove()
  box.append(el)
  setTimeout(close, action ? 8000 : 4000)
}
/** Run something and show the reason if it fails. */
export async function attempt(fn) {
  try { return await fn() } catch (e) { if (e.name !== 'AbortError') toast(e.message); if (!(e instanceof ApiError)) console.error(e) }
}
export const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms) } }

/** Two search results for the same title, as one. What an online source shows is known to exist, so it becomes the spare picture. */
export function join(to, from) {
  if (to.thumb && from.thumb && from.thumb !== to.thumb) to.spare = from.thumb
  for (const k in from) to[k] ??= from[k]
}
