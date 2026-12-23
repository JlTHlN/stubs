import { api, attempt, bus, debounce, fold, html, icon, join, label, morph, post, S, toast, TYPE } from './core.js'
import { poster } from './parts.js'

/** Search and add, in one box: your library first, then the offline catalogue, then online sources. */
let box = null
export function openSearch(term = '', type = '') {
  if (box) return box.querySelector('input').focus()
  box = document.createElement('dialog')
  box.className = 'search'
  box.innerHTML = String(html`<form method="dialog"><div class="field">${icon('search')}<input type="text" name="q" value="${term}" placeholder="Title, title and year, or a link" autocomplete="off" spellcheck="false" enterkeyhint="search" aria-label="Search or add a title"><button type="button" class="icon-btn" data-shut aria-label="Close">${icon('x')}</button></div>
    <fieldset class="seg"><legend class="sr">Type</legend>${[['', 'Everything'], ['movie', 'Films'], ['show', 'Shows'], ['game', 'Games']].map(([v, l]) => html`<label><input type="radio" name="t" value="${v}" ${v === type ? html`checked` : ''}>${l}</label>`)}</fieldset></form>
    <div class="results" id="results"></div>`)
  document.body.append(box)
  const input = box.querySelector('input')
  const out = box.querySelector('#results')
  let abort = null, local = [], online = [], busy = false, errors = [], at = -1, fresh = new Map()

  const q = () => input.value.trim()
  const kind = () => box.querySelector('[name=t]:checked').value
  const same = (a, b) => (a.imdb && a.imdb === b.imdb) || (a.steam && a.steam === b.steam) || (a.wikidata && a.wikidata === b.wikidata) || (a.type === b.type && fold(a.title) === fold(b.title) && (!a.year || !b.year || Math.abs(a.year - b.year) <= 1))

  const isLink = () => /https?:\/\/|\btt\d{7,9}\b/.test(q())
  function mine() {
    if (isLink()) return [...S.items.values()].filter(i => [...local, ...online].some(c => same(i, c)))
    const words = fold(q()).split(/\s+/)
    const hits = []
    for (const i of S.items.values()) {
      if (kind() && i.type !== kind()) continue
      const t = fold(i.title) + ' ' + (i.year || '')
      if (words.every(w => t.includes(w))) hits.push(i)
    }
    return hits.sort((a, b) => fold(b.title).startsWith(words[0]) - fold(a.title).startsWith(words[0]) || a.title.length - b.title.length).slice(0, 6)
  }
  let candidates = []
  function draw() {
    if (q().length < 2) {
      candidates = []
      return morph(out, html`<p class="hint">Type at least two letters. Add a year to narrow it down, like <b>dune 2021</b>, or paste a link from IMDb, Steam or TVmaze.</p>`)
    }
    const have = mine()
    candidates = []
    for (const c of [...local, ...online]) {
      if (kind() && c.type !== kind()) continue
      const twin = candidates.find(x => same(x, c))
      if (twin) { join(twin, c); continue }
      candidates.push({ ...c })
    }
    candidates = candidates.filter(c => !have.some(h => same(h, c))).slice(0, 40)
    const manual = kind() ? [kind()] : ['movie', 'show', 'game']
    morph(out, html`
      ${have.length > 0 && html`<h3>In your library</h3>${have.map(i => html`<a class="hit" href="/item/${i.id}" data-key="h${i.id}">${poster(i)}<span><b>${i.title}</b><small>${i.year ? `${i.year}, ` : ''}${label(i.type, i.status)}</small></span></a>`)}`}
      ${candidates.length > 0 && html`<h3>Add to your library</h3>${candidates.map((c, n) => html`<div class="hit" data-key="c${c.type}${c.imdb || c.steam || c.wikidata || c.tvmaze || c.title}">
        <div class="poster t-${c.type}${c.wide ? ' wide' : ''}"><span class="blank"></span>${c.thumb && html`<img src="${c.thumb}" ${c.spare ? html`data-spare="${c.spare}"` : ''} alt="" loading="lazy" referrerpolicy="no-referrer">`}</div>
        <span><b>${c.title}</b><small><i class="dot t-${c.type}"></i>${[TYPE[c.type].one, c.year, c.note && !/film|video game/i.test(c.note) ? c.note : null].filter(Boolean).join(', ')}</small></span>
        <span class="add"><button data-add="${n}" data-status="planned">${icon('plus')}${label(c.type, 'planned')}</button><button data-add="${n}" data-status="${c.type === 'movie' ? 'done' : 'active'}">${label(c.type, c.type === 'movie' ? 'done' : 'active')}</button></span></div>`)}`}
      ${busy && html`<p class="hint busy">Looking online</p>`}
      ${!busy && errors.map(e => html`<p class="hint">${e}</p>`)}
      ${!busy && !candidates.length && !have.length && html`<p class="hint">Nothing found for “${q()}”.</p>`}
      ${!busy && !isLink() && html`<div class="manual"><span>Not listed? Add “${q()}” by hand as a</span>${manual.map(t => html`<button data-manual="${t}">${TYPE[t].one}</button>`)}</div>`}`)
    at = Math.min(at, rows().length - 1)
  }
  const rows = () => [...out.querySelectorAll('.hit')]

  const goOnline = debounce(async (term, t, signal) => {
    try {
      const r = await api('GET', `/search/online?q=${encodeURIComponent(term)}&type=${t}`, undefined, { signal })
      online = r.results
      errors = r.off ? ['Online lookups are off in Settings.'] : r.errors
    } catch (e) { if (e.name === 'AbortError') return; errors = [e.message] }
    busy = false
    draw()
  }, 320)
  async function run() {
    abort?.abort()
    abort = new AbortController()
    const { signal } = abort
    const term = q()
    online = []; errors = []; at = -1
    busy = term.length >= 2 && S.settings.online
    if (term.length < 2) { local = []; return draw() }
    draw()
    try { local = (await api('GET', `/search?q=${encodeURIComponent(term)}&type=${kind()}`, undefined, { signal })).results } catch (e) { if (e.name === 'AbortError') return; local = [] }
    draw()
    if (S.settings.online) goOnline(term, kind(), signal)
  }

  async function add(c, status) {
    const { id } = await post('/items', { ...c, status, thumb: undefined, ext_rating: c.ext_rating, day: S.today })
    fresh.set(id, true)
    toast(`${c.title} added`, 'Open', () => { close(); bus.dispatchEvent(new CustomEvent('go', { detail: `/item/${id}` })) })
  }
  box.addEventListener('click', e => {
    if (e.target === box || e.target.closest('[data-shut]')) return close()
    if (e.target.closest('a.hit')) return setTimeout(close)
    const b = e.target.closest('[data-add]')
    if (b) return attempt(() => add(candidates[b.dataset.add], b.dataset.status))
    const m = e.target.closest('[data-manual]')
    if (m) {
      const y = /^(.+?)\s+\(?((?:19|20)\d\d)\)?$/.exec(q())
      attempt(() => add({ type: m.dataset.manual, title: y ? y[1] : q(), year: y ? Number(y[2]) : null }, 'planned'))
    }
  })
  box.addEventListener('error', e => { if (e.target.nodeName === 'IMG') e.target.remove() }, true)
  box.addEventListener('keydown', e => {
    const list = rows()
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      list[at]?.classList.remove('at')
      at = Math.max(-1, Math.min(list.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))
      list[at]?.classList.add('at')
      list[at]?.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'Enter' && e.target === input) {
      e.preventDefault()
      const r = list[Math.max(at, 0)]
      if (r) (r.matches('a') ? r : r.querySelector('[data-add]')).click()
    }
  })
  const onChange = () => draw()
  const close = () => box?.close()
  input.addEventListener('input', run)
  box.querySelector('fieldset').addEventListener('change', () => { run(); input.focus() })
  bus.addEventListener('change', onChange)
  box.addEventListener('close', () => { abort?.abort(); bus.removeEventListener('change', onChange); box.remove(); box = null })
  box.querySelector('form').addEventListener('submit', e => e.preventDefault())
  box.showModal()
  input.focus()
  run()
}
