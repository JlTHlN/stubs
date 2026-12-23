import { api, attempt, bus, connect, giveUp, html, loadAll, morph, post, S, toast } from './core.js'
import { logDialog, watchNext } from './parts.js'
import { diary, home, library, lists, listView } from './views.js'
import { detail } from './detail.js'
import { openSearch } from './search.js'

const main = document.getElementById('main')
const $ = s => document.querySelector(s)
let view = null, turn = 0

// ---------- routes ----------
const lazy = (file, name) => () => import(file).then(m => m[name])
const ROUTES = [
  [/^\/$/, () => home], [/^\/all$/, () => library()], [/^\/movies$/, () => library('movie')], [/^\/shows$/, () => library('show')], [/^\/games$/, () => library('game')],
  [/^\/item\/(\d+)$/, m => detail(Number(m[1]))], [/^\/diary$/, () => diary], [/^\/lists$/, () => lists], [/^\/list\/(\d+)$/, m => listView(Number(m[1]))],
  [/^\/suggested$/, lazy('./suggested.js', 'suggested')], [/^\/stats$/, lazy('./stats.js', 'stats')], [/^\/settings$/, lazy('./settings.js', 'settings')],
]

async function show(scroll = 0) {
  const mine = ++turn
  const hit = ROUTES.map(([re, f]) => [re.exec(location.pathname), f]).find(x => x[0])
  if (!hit) return go('/', true)
  const next = await hit[1](hit[0])
  next.enter?.()
  try { await next.load?.() } catch (e) {
    if (mine === turn) main.innerHTML = String(html`<section class="empty"><h2>That did not load</h2><p>${e.message}</p><div><button data-act="retry">Try again</button></div></section>`)
    return
  }
  if (mine !== turn) return
  view = next
  view.again = draw
  main.innerHTML = String(view.render())
  after()
  const anchor = location.hash && document.getElementById(location.hash.slice(1))
  if (anchor) anchor.scrollIntoView()
  else scrollTo(0, scroll)
}
function draw() {
  if (!view) return
  morph(main, view.render())
  after()
}
function after() {
  view.mounted?.(main, draw)
  document.title = view.title ? `${view.title} · Stubs` : 'Stubs'
  const p = location.pathname
  for (const a of document.querySelectorAll('.nav a, .tabs a')) {
    const on = a.pathname === p || (a.pathname === '/lists' && p.startsWith('/list/')) || (a.pathname === '/' && p === '/suggested') || (a.hasAttribute('data-lib') && /^\/(movies|shows|games|item)/.test(p))
    on ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')
  }
}
export function go(path, replace = false) {
  if (!replace) history.replaceState({ ...history.state, y: scrollY, ...view?.leave?.() }, '')
  history[replace ? 'replaceState' : 'pushState']({}, '', path)
  return show()
}
history.scrollRestoration = 'manual'
addEventListener('popstate', () => show(history.state?.y || 0))
// Keep the position for back and forward, which leave the page before we can note it.
addEventListener('scrollend', () => history.replaceState({ ...history.state, y: scrollY, ...view?.leave?.() }, ''))
bus.addEventListener('go', e => go(e.detail))

// ---------- live changes ----------
let waiting = false
const reload = async m => {
  if (!view) return
  const v = view
  if (v.wants && !v.wants(m)) return
  try { await v.load?.() } catch { return }
  if (v === view) draw()
}
bus.addEventListener('change', e => {
  theme()
  if (document.querySelector('.drag')) return
  // Many titles refreshing at once should not redraw the page for each one.
  if (waiting) { waiting.push(e.detail); return }
  waiting = []
  reload(e.detail).finally(() => setTimeout(() => {
    const later = waiting
    waiting = false
    if (later.length) reload({ all: later.some(x => x.all || x.reload), ids: later.flatMap(x => x.ids || []), kinds: later.flatMap(x => x.kinds || []) })
  }, 400))
})
for (const t of ['queue', 'catalog', 'scan']) bus.addEventListener(t, () => { if (location.pathname === '/settings') draw() })
bus.addEventListener('online', () => document.body.classList.toggle('offline', !S.online))

// ---------- clicks, typing, keys ----------
const GLOBAL = {
  search: b => openSearch('', b.dataset.type || ''),
  next: b => watchNext(S.items.get(Number(b.dataset.id))),
  log: b => logDialog(S.items.get(Number(b.dataset.id))),
  retry: () => show(),
  async 'edit-log'(b) {
    const d = await api('GET', `/items/${b.dataset.id}`)
    const l = d.logs.find(x => x.id === Number(b.dataset.log))
    if (l) logDialog({ id: d.id, type: d.type, title: d.title, rating: d.rating }, l)
  },
  async 'drop-log'(b) { await api('DELETE', `/logs/${b.dataset.log}`); toast('Entry deleted') },
}
document.addEventListener('error', e => { if (e.target.tagName === 'IMG') giveUp(e.target) }, true)
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]')
  if (b) {
    if (b.nodeName === 'A') e.preventDefault()
    const own = view?.actions?.[b.dataset.act]
    return void attempt(async () => { if (await (own ? own.call(view, b) : GLOBAL[b.dataset.act]?.(b))) draw() })
  }
  const a = e.target.closest('a[href]')
  if (!a || a.target || a.hasAttribute('download') || a.origin !== location.origin || a.pathname.startsWith('/api/') || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button || a.classList.contains('skip')) return
  e.preventDefault()
  const place = a.hash && a.pathname === location.pathname && a.search === location.search && document.getElementById(a.hash.slice(1))
  if (place) { history.replaceState(history.state, '', a.hash); return place.scrollIntoView() }
  go(a.pathname + a.search + a.hash)
})
document.addEventListener('change', e => {
  const t = e.target
  if (t.closest('dialog')) return
  if (t.dataset.view !== undefined) return t.value && go(t.value)
  if (t.dataset.filter) { if (t.dataset.filter !== 'find') { view.filter(t.dataset.filter, t.value); draw() } return }
  if (t.dataset.bulk === 'status') return void attempt(() => view.bulk(t.value))
  if (view?.change) attempt(async () => { if (await view.change(t)) draw() })
})
document.addEventListener('input', e => {
  if (e.target.dataset.filter === 'q') { view.filter('q', e.target.value); draw() }
  if (e.target.dataset.filter === 'find') view.find(e.target.value)
  if (e.target.nodeName === 'TEXTAREA' && e.target.dataset.save) view.typed(view, e.target.dataset.save, e.target.value)
})
document.addEventListener('keydown', e => {
  if (((e.key === '/' && !e.target.closest('input, textarea, select, dialog')) || (e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey))) && !e.altKey) { e.preventDefault(); openSearch() }
})

// ---------- tooltips ----------
const tip = $('#tip')
const showTip = el => {
  tip.textContent = el.dataset.tip
  tip.hidden = false
  const r = el.getBoundingClientRect(), t = tip.getBoundingClientRect()
  tip.style.left = `${Math.max(8, Math.min(innerWidth - t.width - 8, r.left + r.width / 2 - t.width / 2))}px`
  tip.style.top = `${r.top - t.height - 8 < 8 ? r.bottom + 8 : r.top - t.height - 8}px`
}
for (const [on, off] of [['pointerover', 'pointerout'], ['focusin', 'focusout']]) {
  document.addEventListener(on, e => { const el = e.target.closest?.('[data-tip]'); if (el) showTip(el) })
  document.addEventListener(off, () => { tip.hidden = true })
}

// ---------- start ----------
function theme() {
  const t = S.settings.theme || 'auto'
  if (t === 'auto') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = t
  localStorage.theme = t
}
if (localStorage.theme && localStorage.theme !== 'auto') document.documentElement.dataset.theme = localStorage.theme

function signIn() {
  main.innerHTML = String(html`<form class="signin"><h1>Stubs</h1><label class="lab">Password<input type="password" name="password" autocomplete="current-password" required autofocus></label><button class="main">Sign in</button><p class="err" role="alert"></p></form>`)
  main.querySelector('form').addEventListener('submit', async e => {
    e.preventDefault()
    try { await post('/login', Object.fromEntries(new FormData(e.target))); begin() } catch (x) { main.querySelector('.err').textContent = x.message }
  })
}
async function begin() {
  try { await loadAll() } catch (e) {
    if (e.code === 401) return signIn()
    main.innerHTML = String(html`<section class="empty"><h2>Cannot reach the server</h2><p>Check that the app is running, then reload this page.</p></section>`)
    return setTimeout(begin, 4000)
  }
  theme()
  $('#top').hidden = $('#tabs').hidden = false
  await show(history.state?.y || 0)
  connect()
  // Something shared to the installed app, or a link from elsewhere: /?add=title or address.
  const p = new URLSearchParams(location.search), shared = [p.get('url'), p.get('add'), p.get('name')].filter(Boolean)
  if (location.pathname === '/' && shared.length) {
    history.replaceState({}, '', '/')
    openSearch(shared.find(x => /https?:\/\//.test(x)) || shared[0])
  }
}
begin()
if ('serviceWorker' in navigator && isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {})
