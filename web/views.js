import { addDays, api, attempt, bus, daysTo, debounce, duration, ep, fold, html, icon, label, longDate, monthName, morph, nf, plural, post, S, score, shortDate, STATUSES, toast, TYPE, when, whenLow } from './core.js'
import { card, confirmBox, dialog, empty, offer, offerActions, poster, standing, statusSelect, stub } from './parts.js'

const all = () => [...S.items.values()]
// Dates compare as plain text and titles share one collator, which keeps sorting quick on a big library.
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0
const titles = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
const byRecent = (a, b) => cmp(b.last || '', a.last || '') || b.updated - a.updated
const ready = i => i.type === 'show' && i.status === 'active' && i.nextId && (!i.nextAir || i.nextAir <= S.today)

// ---------- home ----------

let picks = [], cal = null, recent = null, memories = [], year = null, offers = [], asked = 0
const shuffle = () => {
  const pool = all().filter(i => i.status === 'planned' && !(i.released > S.today))
  picks = pool.map(i => [Math.random(), i.id]).sort((a, b) => a[0] - b[0]).slice(0, 8).map(x => x[1])
}
export const home = {
  title: '',
  async load() { ({ calendar: cal, recent, memories, year } = await api('GET', '/home')) },
  mounted(main, again) {
    // Suggestions take a moment to work out, so the page does not wait for them.
    if (!S.items.size || Date.now() - asked < 600_000) return
    asked = Date.now()
    api('GET', '/suggest').then(r => { offers = r.list; if (location.pathname === '/') again() }).catch(() => {})
  },
  render() {
    if (!S.items.size) return welcome()
    if (!picks.length || picks.some(id => S.items.get(id)?.status !== 'planned')) shuffle()
    const next = all().filter(ready).sort(byRecent)
    const playing = all().filter(i => i.status === 'active' && i.type !== 'show').sort(byRecent)
    const days = new Map()
    const put = (d, x) => days.get(d)?.push(x) ?? days.set(d, [x])
    for (const e of cal.episodes) if (!e.watched && e.day >= addDays(S.today, -1)) put(e.day, e)
    for (const r of cal.releases) if (r.day >= addDays(S.today, -1)) put(r.day, r)
    const agenda = [...days].sort((a, b) => cmp(a[0], b[0])).slice(0, 10)
    return html`
      ${next.length > 0 && html`<section><h2>Up next</h2><div class="nexts">${next.slice(0, 12).map(i => html`<article class="next" data-key="${i.id}">
        <a href="/item/${i.id}">${poster(i, { lazy: false })}<span><b>${i.title}</b><span>${ep(i.nextSeason, i.nextNumber)}${i.nextTitle && html`, ${i.nextTitle}`}</span>
        <small>${plural(i.epAired - (i.epWatched || 0), 'episode')} to go</small><span class="track"><i class="t-show" style="width:${((i.epWatched || 0) / i.epAired) * 100}%"></i></span></span></a>
        <button data-act="next" data-id="${i.id}" aria-label="Mark ${i.title} ${ep(i.nextSeason, i.nextNumber)} watched">${icon('check')}Watched</button></article>`)}</div></section>`}
      ${playing.length > 0 && html`<section><h2>On the go</h2><div class="nexts">${playing.slice(0, 9).map(i => html`<article class="next" data-key="${i.id}">
        <a href="/item/${i.id}">${poster(i, { lazy: false })}<span><b>${i.title}</b><span>${i.minutes ? `${duration(i.minutes)} played` : label(i.type, 'active')}</span><small>${i.platform || (i.last ? `Last: ${whenLow(i.last)}` : '')}</small></span></a>
        <button data-act="log" data-id="${i.id}">${icon('check')}${i.type === 'game' ? 'Log time' : 'Watched'}</button></article>`)}</div></section>`}
      <div class="cols">
        <section><h2>Last recorded</h2>${recent.length ? html`<div class="stubs">${recent.map(e => stub(e, { month: true }))}</div><a class="more" href="/diary">Open the diary</a>` : html`<p class="quiet">Whatever you watch or play next will show up here.</p>`}</section>
        <section><h2>Coming up</h2>${agenda.length ? html`<ol class="agenda">${agenda.map(([d, list]) => html`<li data-key="${d}"${d === S.today ? html` class="now"` : ''}><time datetime="${d}">${when(d)}<small>${daysTo(d) > 6 ? `in ${daysTo(d)} days` : ''}</small></time><div>${group(list).map(x => html`<a href="/item/${x.item.id}"><i class="dot t-${x.item.type}"></i><b>${x.item.title}</b><span>${x.text}</span></a>`)}</div></li>`)}</ol>`
          : html`<p class="quiet">No dated episodes or releases ahead. Shows you follow and unreleased titles on your lists appear here by themselves.</p>`}</section>
      </div>
      ${memories.length > 0 && html`<section><h2>On this day</h2><div class="stubs pair">${memories.map(e => stub(e, { year: true }))}</div></section>`}
      ${goalBars(year)}
      ${offers.length > 0 && html`<section><h2>For you<a class="plain" href="/suggested">See more</a></h2><div class="grid row offers">${offers.map(offer)}</div></section>`}
      ${picks.length > 0 && html`<section><h2>From your lists<button class="plain" data-act="shuffle">${icon('dice')}Shuffle</button></h2><div class="grid row">${picks.map(id => S.items.get(id)).filter(Boolean).map(i => card(i, { mixed: true }))}</div></section>`}`
  },
  actions: { shuffle() { shuffle(); return true }, ...offerActions(k => offers.find(c => c.key === k), k => { offers = offers.filter(c => c.key !== k); if (offers.length < 4) asked = 0 }) },
}

/** Progress towards this year's goals. Nothing is shown for a type without one. */
export function goalBars(done) {
  const goals = S.settings.goals || {}, y = S.today.slice(0, 4)
  const set = ['movie', 'show', 'game'].filter(t => goals[t] > 0)
  if (!set.length) return ''
  // Where an even pace would be today.
  const part = 1 - daysTo(`${y}-12-31`) / 365
  return html`<section class="goals"><h2>${y} so far</h2><div>${set.map(t => { const n = done[t] || 0, g = goals[t], ahead = n - Math.floor(g * part)
    return html`<div class="goal"><b>${nf.format(n)}<small> of ${nf.format(g)} ${TYPE[t].many.toLowerCase()}</small></b><span class="track"><i class="t-${t}" style="width:${Math.min(100, (n / g) * 100)}%"></i></span>
      <small>${n >= g ? 'Goal reached' : ahead >= 0 ? (ahead ? `${ahead} ahead of pace` : 'On pace') : `${-ahead} behind pace`}</small></div>` })}</div></section>`
}
function group(list) {
  const out = new Map()
  for (const x of list) {
    const item = S.items.get(x.itemId)
    if (!item) continue
    const g = out.get(item.id)
    if (g) { g.n++; g.text = `${plural(g.n, 'episode')} from ${g.first}`; continue }
    const first = x.season ? ep(x.season, x.number) : ''
    out.set(item.id, { item, n: 1, first, text: x.season ? `${first}${x.title && !/^(episode \d+|tba)$/i.test(x.title) ? `, ${x.title}` : ''}` : item.type === 'game' ? 'Out' : 'In release' })
  }
  return [...out.values()]
}
const welcome = () => html`<section class="welcome"><h1>Keep the stub.</h1><p>Log every film, show and game: what you thought, when you finished, and what comes next.</p>
  <div class="starts">
    <button data-act="search">${icon('search')}<b>Add your first title</b><span>Search, pick a status, done.</span></button>
    <a href="/settings#catalog">${icon('list')}<b>Download the offline catalogue</b><span>Over 750,000 titles, searchable without internet. Takes about a minute.</span></a>
    <a href="/settings#import">${icon('sync')}<b>Bring your history</b><span>Letterboxd, IMDb, Trakt or any spreadsheet.</span></a>
    <a href="/settings#folders">${icon('home')}<b>Read your media folders</b><span>Turn what is on this server into a library.</span></a>
  </div></section>`

// ---------- library ----------

/** Extra filters that answer "what can I do with this list right now". */
const ONLY = {
  fav: ['Favourites', i => i.favorite], unrated: ['Finished, not rated', i => i.status === 'done' && !i.rating], owned: ['On this server', i => i.owned],
  waiting: ['Episodes waiting', i => ready(i)], stalled: ['Untouched for two months', i => i.status === 'active' && (i.last || '') < addDays(S.today, -60)], soon: ['Not out yet', i => i.released > S.today],
}
const LENGTH = { 30: 'Up to 30 minutes', 60: 'Up to an hour', 90: 'Up to an hour and a half', 120: 'Up to two hours', over: 'Over two hours' }
/** Minutes still ahead in a list. Games have no known length, so they are left out. */
const ahead = list => list.reduce((s, i) => s + (i.type === 'movie' ? (i.status === 'planned' || i.status === 'active' ? i.runtime || 0 : 0)
  : i.type === 'show' && i.status !== 'done' && i.status !== 'dropped' ? Math.max(0, (i.epAired || 0) - (i.epWatched || 0)) * (i.runtime || 0) : 0), 0)

const SORTS = {
  recent: ['Last activity', byRecent],
  added: ['Date added', (a, b) => b.added - a.added || b.id - a.id],
  title: ['Title', (a, b) => titles.compare(a.sort, b.sort)],
  rating: ['Your rating', (a, b) => (b.rating || 0) - (a.rating || 0) || (b.ext || 0) - (a.ext || 0)],
  ext: ['Public rating', (a, b) => (b.ext || 0) - (a.ext || 0)],
  year: ['Release date', (a, b) => cmp(b.released || String(b.year || ''), a.released || String(a.year || ''))],
  runtime: ['Length', (a, b) => (a.minutes || a.runtime || 1e9) - (b.minutes || b.runtime || 1e9)],
}
let shown = 120, picked = null
export function library(type) {
  const p = () => new URLSearchParams(location.search)
  const filtered = () => {
    const f = Object.fromEntries(p())
    const words = f.q ? fold(f.q).split(/\s+/) : null
    const base = all().filter(i => (!type || i.type === type) && (!f.genre || i.genres?.includes(f.genre)) && (!f.tag || i.tags?.includes(f.tag))
      && (!f.on || i.platform === f.on || i.platforms?.includes(f.on)) && (!ONLY[f.only] || ONLY[f.only][1](i)) && (!LENGTH[f.len] || (i.runtime > 0 && (f.len === 'over' ? i.runtime > 120 : i.runtime <= Number(f.len))))
      && (!f.decade || Math.floor(i.year / 10) * 10 === Number(f.decade)) && (!words || words.every(w => fold(i.title).includes(w))))
    const counts = {}
    for (const i of base) counts[i.status] = (counts[i.status] || 0) + 1
    const list = f.status ? base.filter(i => i.status === f.status) : base
    return { f, base, counts, list: list.sort((SORTS[f.sort] || SORTS.recent)[1]) }
  }
  const options = key => {
    const n = new Map()
    for (const i of S.items.values()) if (!type || i.type === type) for (const v of key(i)) if (v) n.set(v, (n.get(v) || 0) + 1)
    return [...n].sort((a, b) => b[1] - a[1]).map(x => x[0])
  }
  const pickBox = (name, title, list, f, text = x => x) => list.length > 0 && html`<select data-filter="${name}" aria-label="${title}" ${f[name] ? html`class="on"` : ''}><option value="">${title}</option>${list.slice(0, 80).map(v => html`<option value="${v}" ${String(v) === f[name] ? html`selected` : ''}>${text(v)}</option>`)}</select>`
  const here = () => location.pathname + (p().size ? `?${p()}` : '')
  return {
    title: type ? TYPE[type].many : 'Library',
    enter() { shown = history.state?.shown || 120; picked = null },
    leave() { return { shown } },
    render() {
      const { f, base, counts, list } = filtered()
      const table = localStorage.layout === 'table'
      const active = ['genre', 'tag', 'on', 'only', 'len', 'decade', 'q', 'status'].some(k => f[k])
      const views = S.settings.views || [], saved = views.find(v => v.path === here())
      const left = ['planned', 'active', 'paused'].includes(f.status) ? ahead(list) : 0
      return html`
        <div class="types" role="navigation" aria-label="Type">${[['All', '/all', ''], ['Films', '/movies', 'movie'], ['Shows', '/shows', 'show'], ['Games', '/games', 'game']].map(([l, h, t]) => html`<a href="${h}" ${t === (type || '') ? html`aria-current="page"` : ''}>${l}</a>`)}</div>
        <div class="bar">
          <div class="chips" role="group" aria-label="Status"><button data-act="status" data-v="" aria-pressed="${String(!f.status)}">All <small>${nf.format(base.length)}</small></button>${STATUSES.filter(s => counts[s] || f.status === s).map(s => html`<button data-act="status" data-v="${s}" aria-pressed="${String(f.status === s)}">${label(type, s)} <small>${nf.format(counts[s] || 0)}</small></button>`)}</div>
          <div class="tools"><button class="icon-btn" data-act="layout" aria-label="${table ? 'Show posters' : 'Show as a table'}" data-tip="${table ? 'Posters' : 'Table'}">${icon(table ? 'grid' : 'rows')}</button><button class="plain" data-act="select" aria-pressed="${String(!!picked)}">${picked ? 'Done' : 'Select'}</button></div>
        </div>
        <div class="filters"><input type="search" data-filter="q" value="${f.q || ''}" placeholder="Filter by title" aria-label="Filter by title">
          ${pickBox('genre', 'Genre', options(i => i.genres || []), f)}${pickBox('on', 'Platform', type === 'game' || !type ? options(i => i.type === 'game' ? new Set([i.platform, ...(i.platforms || [])]) : []) : [], f)}
          ${pickBox('decade', 'Decade', options(i => [i.year && Math.floor(i.year / 10) * 10]).sort((a, b) => b - a), f, d => `${d}s`)}${pickBox('tag', 'Tag', options(i => i.tags || []), f)}
          ${type !== 'game' && pickBox('len', 'Length', type === 'show' ? ['30', '60'] : type === 'movie' ? ['90', '120', 'over'] : Object.keys(LENGTH), f, v => LENGTH[v])}${pickBox('only', 'More', Object.keys(ONLY), f, v => ONLY[v][0])}
          <select data-filter="sort" aria-label="Sort by">${Object.entries(SORTS).map(([k, [l]]) => html`<option value="${k}" ${k === (f.sort || 'recent') ? html`selected` : ''}>${l}</option>`)}</select>
          ${active && html`<button class="plain" data-act="clear">Clear</button>${saved ? html`<button class="plain" data-act="forget">Forget this view</button>` : html`<button class="plain" data-act="keep">Save this view</button>`}`}
          ${views.length > 0 && html`<select data-view aria-label="Saved views"><option value="">Saved views</option>${views.map(v => html`<option value="${v.path}" ${v === saved ? html`selected` : ''}>${v.name}</option>`)}</select>`}</div>
        ${left > 0 && html`<p class="quiet left">${plural(list.length, 'title')}, about ${plural(Math.round(left / 60), 'hour')} to watch${list.some(i => i.type === 'game') && ' without the games'}</p>`}
        ${list.length ? (table ? rowsView(list.slice(0, shown), type) : html`<div class="grid">${list.slice(0, shown).map(i => card(i, { select: !!picked, picked: picked?.has(i.id), mixed: !type }))}</div>`)
          : S.items.size && active ? empty('Nothing matches', 'Try fewer filters.', html`<button data-act="clear">Clear filters</button>`)
          : empty(`No ${type ? TYPE[type].many.toLowerCase() : 'titles'} yet`, 'Search for one to add it.', html`<button class="main" data-act="search" data-type="${type || ''}">${icon('plus')}Add a title</button>`)}
        ${list.length > shown && html`<div id="more" data-n="${shown}"></div>`}
        ${picked && html`<div class="bulk" role="toolbar" aria-label="Selected titles"><b>${plural(picked.size, 'title')} selected</b><button data-act="pick-all">Select all ${nf.format(list.length)}</button>
          ${statusSelect(type, '', html`data-bulk="status" aria-label="Set status"`)}<button data-act="bulk-tag">Add tag</button><button data-act="bulk-list">Add to list</button><button class="danger" data-act="bulk-drop">Remove</button></div>`}`
    },
    mounted(main, again) {
      const m = main.querySelector('#more')
      if (m && !m.seen) {
        m.seen = new IntersectionObserver(e => { if (e[0].isIntersecting) { m.seen.disconnect(); m.seen = null; shown += 180; again() } }, { rootMargin: '1200px' })
        m.seen.observe(m)
      }
      const s = main.querySelector('[data-bulk=status]')
      if (s && !s.dataset.ready) { s.dataset.ready = 1; s.insertAdjacentHTML('afterbegin', '<option value="" selected>Set status</option>'); s.value = '' }
    },
    filter(name, value) {
      const q = p()
      if (value && !(name === 'sort' && value === 'recent')) q.set(name, value)
      else q.delete(name)
      history.replaceState(history.state, '', location.pathname + (q.size ? `?${q}` : ''))
      shown = 120
    },
    actions: {
      status(b) { this.filter('status', b.dataset.v); return true },
      clear() { const s = p().get('sort'); history.replaceState(history.state, '', location.pathname + (s ? `?sort=${s}` : '')); return true },
      layout() { localStorage.layout = localStorage.layout === 'table' ? '' : 'table'; return true },
      select() { picked = picked ? null : new Set(); if (picked) localStorage.layout = ''; return true },
      pick(b) { const id = Number(b.dataset.id); picked.delete(id) || picked.add(id); return true },
      'pick-all'() { picked = new Set(filtered().list.map(i => i.id)); return true },
      keep() {
        const path = here()
        dialog(html`<h2>Save this view</h2><p class="quiet">Keeps the filters and the order, and always shows what matches at that moment.</p><label class="lab">Name<input name="name" required maxlength="80" placeholder="Short films on the server" autofocus></label><footer><button type="button" data-close>Cancel</button><button type="submit" class="main">Save</button></footer>`,
          async f => { S.settings = await api('PATCH', '/settings', { views: [...(S.settings.views || []), { name: f.get('name').trim(), path }] }); toast('View saved') })
      },
      async forget() { S.settings = await api('PATCH', '/settings', { views: S.settings.views.filter(v => v.path !== here()) }); return true },
      'bulk-tag'() { bulkTag([...picked]) }, 'bulk-list'() { bulkList([...picked]) },
      async 'bulk-drop'() {
        const ids = [...picked]
        if (!ids.length) return
        confirmBox(`Remove ${plural(ids.length, 'title')}?`, 'Their history goes with them. They can be brought back from Settings for 30 days.', 'Remove', async () => {
          await post('/bulk', { ids, remove: true })
          picked?.clear()
          toast(`${plural(ids.length, 'title')} removed`, 'Undo', () => post('/bulk', { ids, restore: true }))
        })
      },
    },
    async bulk(status) {
      if (!picked.size) return
      const { was, changed } = await post('/bulk', { ids: [...picked], status })
      toast(`${plural(changed, 'title')} set to ${label(type, status)}`, 'Undo', () => post('/bulk', { back: was }))
    },
  }
}
function bulkTag(ids) {
  if (!ids.length) return
  dialog(html`<h2>Tag ${plural(ids.length, 'title')}</h2><label class="lab">Tag<input name="tag" required maxlength="60" list="tags" autofocus></label><footer><button type="button" data-close>Cancel</button><button type="submit" class="main">Add tag</button></footer>`,
    async f => { await post('/bulk', { ids, tag: f.get('tag') }); toast(`${plural(ids.length, 'title')} tagged`) })
}
function bulkList(ids) {
  if (!ids.length) return
  dialog(html`<h2>Add ${plural(ids.length, 'title')} to a list</h2><label class="lab">List<select name="list">${S.lists.map(l => html`<option value="${l.id}">${l.name}</option>`)}<option value="">New list</option></select></label><label class="lab">Name for a new list<input name="name" maxlength="200"></label><footer><button type="button" data-close>Cancel</button><button type="submit" class="main">Add</button></footer>`,
    async f => {
      const id = Number(f.get('list')) || (await post('/lists', { name: f.get('name') })).id
      await post('/bulk', { ids, list: id })
      toast('Added to the list')
    })
}
const rowsView = (list, type) => html`<div class="scroll"><table class="rows"><thead><tr><th>Title</th>${!type && html`<th>Type</th>`}<th class="num">Year</th><th>Status</th><th>Progress</th><th class="num">Rating</th><th class="num">Public</th><th>Last</th></tr></thead>
  <tbody>${list.map(i => html`<tr data-key="${i.id}"><td><a href="/item/${i.id}">${i.title}</a></td>${!type && html`<td><i class="dot t-${i.type}"></i>${TYPE[i.type].one}</td>`}<td class="num">${i.year}</td><td>${label(i.type, i.status)}</td>
    <td>${i.type === 'show' && i.epTotal ? `${i.epWatched || 0} of ${i.epTotal}` : i.minutes ? duration(i.minutes) : ''}</td><td class="num"><b>${score(i.rating)}</b></td><td class="num">${score(i.ext)}</td><td>${i.last ? shortDate(i.last) : ''}</td></tr>`)}</tbody></table></div>`

// ---------- diary ----------

export const diary = {
  title: 'Diary', entries: [], next: null, type: '', words: '',
  query() { return `type=${this.type}&q=${encodeURIComponent(this.words)}` },
  find: debounce(words => { diary.words = words.trim(); diary.entries = []; attempt(async () => { await diary.load(); if (location.pathname === '/diary') diary.again() }) }, 250),
  async load() {
    this.type = new URLSearchParams(location.search).get('type') || ''
    const asked = this.query()
    const r = await api('GET', `/diary?limit=${Math.min(Math.max(this.entries.length, 60), 200)}&${asked}`)
    if (asked !== this.query()) return // more was typed in the meantime
    this.entries = r.entries; this.next = r.next
  },
  enter() { this.entries = []; this.words = '' },
  render() {
    const months = Map.groupBy(this.entries, e => e.day.slice(0, 7))
    return html`<header class="head"><h1>Diary</h1><div class="chips">${[['', 'Everything'], ['movie', 'Films'], ['show', 'Shows'], ['game', 'Games']].map(([v, l]) => html`<a href="/diary${v && `?type=${v}`}" ${v === this.type ? html`aria-current="page"` : ''}>${l}</a>`)}</div><input type="search" class="seek" data-filter="find" value="${this.words}" placeholder="Search titles and notes" aria-label="Search titles and notes"></header>
      ${this.entries.length ? [...months].map(([m, list]) => html`<section class="month" data-key="${m}"><h2>${monthName(m)}</h2><div class="stubs">${list.map(e => stub(e))}</div></section>`)
        : this.words ? empty('Nothing matches', 'Try another word. The search looks at titles, diary notes and your notes on a title.')
        : empty('No entries yet', 'Mark something watched or log a session and its stub lands here.', html`<button class="main" data-act="search">${icon('plus')}Add a title</button>`)}
      ${this.next && html`<div id="more" data-n="${this.next}"></div>`}`
  },
  mounted(main, again) {
    const m = main.querySelector('#more')
    if (!m || m.seen) return
    m.seen = new IntersectionObserver(async e => {
      if (!e[0].isIntersecting) return
      m.seen.disconnect(); m.seen = null
      const r = await attempt(() => api('GET', `/diary?before=${this.next}&limit=60&${this.query()}`))
      if (!r) return
      this.entries.push(...r.entries); this.next = r.next
      again()
    }, { rootMargin: '1200px' })
    m.seen.observe(m)
  },
}

// ---------- lists ----------

const listForm = l => html`<h2>${l ? 'Edit list' : 'New list'}</h2><label class="lab">Name<input name="name" value="${l?.name}" required maxlength="200" autofocus></label><label class="lab">Description<textarea name="description" rows="2">${l?.description || ''}</textarea></label><footer><button type="button" data-close>Cancel</button><button type="submit" class="main">${l ? 'Save' : 'Create'}</button></footer>`
const go = path => bus.dispatchEvent(new CustomEvent('go', { detail: path }))
export const lists = {
  title: 'Lists',
  render: () => html`<header class="head"><h1>Lists</h1><button class="main" data-act="new-list">${icon('plus')}New list</button></header>
    ${S.lists.length ? html`<div class="lists">${S.lists.map(l => html`<a href="/list/${l.id}" data-key="${l.id}"><span class="fan">${l.items.slice(0, 5).map(id => S.items.get(id)).filter(Boolean).map(i => poster(i))}</span><b>${l.name}</b><small>${plural(l.items.length, 'title')}</small></a>`)}</div>`
      : empty('No lists yet', 'Group titles any way you like: a yearly top ten, a Halloween marathon, co-op games.')}
    ${S.settings.views?.length > 0 && html`<section class="views"><h2>Saved views</h2>${S.settings.views.map(v => html`<a class="btn" href="${v.path}">${v.name}</a>`)}</section>`}`,
  actions: { async 'new-list'() { dialog(listForm(), async f => go(`/list/${(await post('/lists', Object.fromEntries(f))).id}`)) } },
}
export const listView = id => ({
  title: S.lists.find(l => l.id === id)?.name || 'List',
  render() {
    const l = S.lists.find(x => x.id === id)
    if (!l) return empty('That list is gone', 'It may have been deleted on another screen.', html`<a class="btn" href="/lists">All lists</a>`)
    const items = l.items.map(x => S.items.get(x)).filter(Boolean)
    const done = items.filter(i => i.status === 'done').length
    return html`<header class="head"><div><h1>${l.name}</h1><p>${l.description}</p><p class="quiet">${plural(items.length, 'title')}, ${done} finished</p></div><div><button data-act="edit-list">Edit</button><button class="danger" data-act="drop-list">Delete</button></div></header>
      ${items.length ? html`<ol class="ranked">${items.map((i, n) => html`<li data-key="${i.id}" draggable="true" data-id="${i.id}"><span class="n">${n + 1}</span><a href="/item/${i.id}">${poster(i)}<span><b>${i.title}</b><small><i class="dot t-${i.type}"></i>${standing(i)}</small></span></a><span class="mark">${score(i.rating)}</span>
        <span class="moves"><button data-act="up" data-id="${i.id}" aria-label="Move ${i.title} up" ${n === 0 ? 'disabled' : ''}>↑</button><button data-act="down" data-id="${i.id}" aria-label="Move ${i.title} down" ${n === items.length - 1 ? 'disabled' : ''}>↓</button><button data-act="out" data-id="${i.id}" aria-label="Take ${i.title} off the list">${icon('x')}</button></span></li>`)}</ol>`
        : empty('This list is empty', 'Open any title and choose this list, or select several in the library.')}`
  },
  async order(ids) { S.lists.find(l => l.id === id).items = ids; await api('PUT', `/lists/${id}/items`, { ids }) },
  mounted(main) {
    const ol = main.querySelector('.ranked')
    if (!ol || ol.ready) return
    ol.ready = true
    let drag = null
    ol.addEventListener('dragstart', e => { drag = e.target.closest('li'); drag?.classList.add('drag') })
    ol.addEventListener('dragover', e => {
      e.preventDefault()
      const over = e.target.closest('li')
      if (!drag || !over || over === drag) return
      const r = over.getBoundingClientRect()
      over[e.clientY > r.top + r.height / 2 ? 'after' : 'before'](drag)
    })
    ol.addEventListener('dragend', () => { drag?.classList.remove('drag'); drag = null; attempt(() => this.order([...ol.children].map(li => Number(li.dataset.id)))) })
  },
  actions: {
    async 'edit-list'() { dialog(listForm(S.lists.find(l => l.id === id)), f => api('PATCH', `/lists/${id}`, Object.fromEntries(f))) },
    async 'drop-list'() { confirmBox('Delete this list?', 'The titles on it stay in your library.', 'Delete list', async () => { await api('DELETE', `/lists/${id}`); go('/lists') }) },
    async up(b) { await this.move(b, -1); return true }, async down(b) { await this.move(b, 1); return true },
    async out(b) { await this.order(S.lists.find(l => l.id === id).items.filter(x => x !== Number(b.dataset.id))); return true },
  },
  move(b, by) {
    const ids = [...S.lists.find(l => l.id === id).items], n = ids.indexOf(Number(b.dataset.id))
    ;[ids[n], ids[n + by]] = [ids[n + by], ids[n]]
    return this.order(ids)
  },
})
export { longDate, morph }
