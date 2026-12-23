import { addDays, api, attempt, duration, ep, html, icon, label, patchApi, post, S, score, STATUSES, toast, TYPE, monthShort, weekday, plural, whenLow } from './core.js'

export function poster(i, { lazy = true } = {}) {
  return html`<div class="poster t-${i.type}">${i.poster
    ? html`<img src="/img/${i.poster}" alt="" data-title="${i.title}" ${lazy ? html`loading="lazy"` : ''} decoding="async">`
    : html`<span class="blank"><b>${i.title}</b><small>${i.year || TYPE[i.type].one}</small></span>`}</div>`
}

/** One line that says where you are with a title. */
export function standing(i) {
  if (i.type === 'show' && i.status === 'active') {
    if (i.nextId && (!i.nextAir || i.nextAir <= S.today)) return `Next ${ep(i.nextSeason, i.nextNumber)}`
    if (i.nextId && i.nextAir) return `Back ${whenLow(i.nextAir)}`
    return 'Caught up'
  }
  if (i.type === 'game' && i.minutes) return `${duration(i.minutes)} played`
  if (i.released > S.today) return `Out ${whenLow(i.released)}`
  return i.year || ''
}

export function card(i, { select = false, picked = false, mixed = false } = {}) {
  const quick = i.type === 'show' ? (i.nextId && (!i.nextAir || i.nextAir <= S.today) ? ['next', `Watched ${ep(i.nextSeason, i.nextNumber)}`] : null)
    : i.type === 'game' ? ['log', 'Log session'] : ['log', i.status === 'done' ? 'Watched again' : 'Watched']
  const part = i.type === 'show' && i.epWatched && i.epAired ? Math.min(100, (i.epWatched / i.epAired) * 100) : 0
  return html`<article class="card${picked ? ' picked' : ''}" data-key="${i.id}">
    <a href="/item/${i.id}" ${select ? html`data-act="pick" data-id="${i.id}" aria-pressed="${String(picked)}"` : ''}>
      ${poster(i)}
      ${i.rating && html`<span class="score">${score(i.rating)}</span>`}
      ${i.favorite && html`<span class="fav" title="Favourite">${icon('heart')}</span>`}
      <span class="track">${part > 0 && part < 100 && html`<i class="t-${i.type}" style="width:${part.toFixed(0)}%"></i>`}</span>
      <b>${i.title}</b><small>${mixed && html`<i class="dot t-${i.type}" title="${TYPE[i.type].one}"></i>`}${standing(i)}</small>
    </a>
    ${!select && quick && html`<button class="quick" data-act="${quick[0]}" data-id="${i.id}">${icon('check')}${quick[1]}</button>`}
  </article>`
}

/** The signature piece: every recorded entry is a ticket stub, torn on the date side. */
export function stub(e, { month = false, year = false } = {}) {
  const what = e.kind === 'episode' ? (e.count === 1 ? html`${span(e.first)}${e.episode && html`, ${e.episode}`}` : html`${span(e.first)} to ${span(e.final)}, ${plural(e.count, 'episode')}`)
    : e.kind === 'session' ? `Played ${duration(e.minutes)}`
    : e.kind === 'watch' ? (e.earlier ? `Watched again, ${ordinal(e.earlier + 1)} time` : 'Watched') : e.earlier ? `Finished again, ${ordinal(e.earlier + 1)} time` : 'Finished'
  const one = e.kind !== 'episode' || e.count === 1
  const r = e.rating || (e.kind === 'watch' || e.kind === 'finish' ? e.itemRating : null)
  return html`<article class="stub t-${e.type}" data-key="${e.id}">
    <a href="/item/${e.itemId}">${e.poster ? html`<img src="/img/${e.poster}" alt="" loading="lazy" decoding="async">` : html`<span class="noimg"></span>`}
      <span class="body"><b>${e.title}</b><span>${what}</span>${e.note && html`<q>${e.note}</q>`}</span>
      ${r && html`<span class="mark">${score(r)}</span>`}</a>
    <button class="tear" ${one ? html`data-act="edit-log" data-log="${e.id}" data-id="${e.itemId}" aria-label="Edit this entry"` : 'disabled'}>
      <b>${year ? e.day.slice(0, 4) : Number(e.day.slice(8))}</b><span>${year ? `${plural(S.today.slice(0, 4) - e.day.slice(0, 4), 'year')} ago` : month ? monthShort(e.day) : weekday(e.day)}</span></button>
  </article>`
}
const span = n => ep(Math.floor(n / 10000), n % 10000)
const ordinal = n => n + (['th', 'st', 'nd', 'rd'][n % 100 > 10 && n % 100 < 14 ? 0 : n % 10] || 'th')

export const rater = (value, name = 'rating') => html`<div class="rater" style="--v:${(value || 0) / 100}">
  <input type="range" name="${name}" min="0" max="10" step="0.5" value="${(value || 0) / 10}" aria-label="Rating out of 10">
  <output>${value ? score(value) : 'Not rated'}</output></div>`
document.addEventListener('input', e => {
  if (!e.target.closest('.rater')) return
  const box = e.target.closest('.rater'), v = Number(e.target.value)
  box.style.setProperty('--v', v / 10)
  box.querySelector('output').textContent = v ? score(v * 10) : 'Not rated'
})

// ---------- dialogs ----------

/** Open a dialog. submit(formData, dialog) runs on confirm; throwing keeps it open with the reason shown. */
export function dialog(content, submit, { wide = false } = {}) {
  const d = document.createElement('dialog')
  d.className = wide ? 'wide' : ''
  d.innerHTML = String(html`<form method="dialog">${content}<p class="err" role="alert" hidden></p></form>`)
  document.body.append(d)
  d.addEventListener('click', e => { if (e.target === d || e.target.closest('[data-close]')) d.close() })
  d.addEventListener('close', () => d.remove())
  d.querySelector('form').addEventListener('submit', async e => {
    e.preventDefault()
    const go = d.querySelector('[type=submit]')
    go.disabled = true
    try { await submit(new FormData(e.target, e.submitter), d); d.close() } catch (x) {
      const p = d.querySelector('.err')
      p.textContent = x.message
      p.hidden = false
    }
    go.disabled = false
  })
  d.showModal()
  return d
}
export const confirmBox = (title, text, action, run) => dialog(html`<h2>${title}</h2><p>${text}</p><footer><button type="button" data-close>Cancel</button><button type="submit" class="main danger">${action}</button></footer>`, run)

export const datePick = (value, { unknown = true, name = 'day' } = {}) => html`<fieldset class="dates"><legend>When</legend>
  <label><input type="radio" name="${name}-pick" value="${S.today}" ${value === S.today ? html`checked` : ''}>Today</label>
  <label><input type="radio" name="${name}-pick" value="${addDays(S.today, -1)}" ${value === addDays(S.today, -1) ? html`checked` : ''}>Yesterday</label>
  <label><input type="radio" name="${name}-pick" value="other" ${value && value < addDays(S.today, -1) ? html`checked` : ''}><input type="date" name="${name}" max="${S.today}" value="${value || S.today}" aria-label="Another date"></label>
  ${unknown && html`<label><input type="radio" name="${name}-pick" value="" ${value ? '' : html`checked`}>Don't know</label>`}</fieldset>`
document.addEventListener('focusin', e => { if (e.target.type === 'date') { const r = e.target.closest('label')?.querySelector('[type=radio]'); if (r) r.checked = true } })
export const readDate = (f, name = 'day') => { const p = f.get(`${name}-pick`); return p === 'other' ? f.get(name) || null : p || null }

/** Record a viewing, session or finished playthrough, or edit one. */
export function logDialog(i, entry = null) {
  const game = i.type === 'game'
  const kind = entry?.kind || (game ? 'session' : i.type === 'movie' ? 'watch' : 'finish')
  const rating = entry ? entry.rating : i.rating
  dialog(html`<h2>${i.title}</h2>
    ${game && !entry && html`<fieldset class="seg"><legend class="sr">What to record</legend>
      <label><input type="radio" name="kind" value="session" checked>Played a session</label><label><input type="radio" name="kind" value="finish">Finished it</label></fieldset>`}
    ${game && kind !== 'finish' && html`<div class="time" data-only="session"><label>Hours<input type="number" name="h" min="0" max="999" inputmode="numeric" value="${entry ? Math.floor(entry.minutes / 60) : ''}"></label>
      <label>Minutes<input type="number" name="m" min="0" max="59" inputmode="numeric" value="${entry ? entry.minutes % 60 : ''}"></label></div>`}
    ${datePick(entry ? entry.day : S.today)}
    ${kind !== 'episode' && html`<div data-only="finish"><span class="lab">Rating</span>${rater(rating)}</div>`}
    <label class="lab">Notes<textarea name="note" rows="3">${entry?.note || ''}</textarea></label>
    <footer>${entry && html`<button type="button" class="danger" data-act="drop-log" data-log="${entry.id}" data-id="${i.id}" data-close>Delete entry</button>`}<button type="button" data-close>Cancel</button><button type="submit" class="main">${entry ? 'Save' : 'Record'}</button></footer>`,
  async (f, d) => {
    const k = f.get('kind') || kind
    const out = { day: readDate(f), note: f.get('note') }
    if (k === 'session') out.minutes = Number(f.get('h') || 0) * 60 + Number(f.get('m') || 0)
    else if (f.has('rating')) out.rating = Number(f.get('rating')) * 10
    if (k === 'session' && !out.minutes) throw new Error('Enter how long you played')
    if (entry) return patchApi(`/logs/${entry.id}`, out)
    const { id, was } = await post(`/items/${i.id}/logs`, { ...out, kind: k })
    toast(k === 'session' ? `${duration(out.minutes)} of ${i.title} recorded` : `${i.title} recorded`, 'Undo', () => api('DELETE', `/logs/${id}`, { was }))
  }).querySelector('form').classList.toggle('is-game', game && !entry)
}

export async function watchNext(i) {
  const id = i.nextId
  const name = `${i.title} ${ep(i.nextSeason, i.nextNumber)}`
  const { was } = await post(`/items/${i.id}/episodes`, { ids: [id], watched: true, when: S.today })
  toast(`${name} watched`, 'Undo', () => post(`/items/${i.id}/episodes`, { ids: [id], watched: false, was }))
}
export async function setStatus(i, status) {
  await patchApi(`/items/${i.id}`, { status })
  const left = i.epAired - (i.epWatched || 0)
  if (status === 'done' && i.type === 'show' && left > 0) toast(`${plural(left, 'episode')} still unticked`, 'Tick them all', () => markAired(i.id))
}
export async function markAired(id, when = null) {
  const d = await api('GET', `/items/${id}`)
  await post(`/items/${id}/episodes`, { ids: d.episodes.filter(e => !e.watched && e.season > 0 && (!e.airdate || e.airdate <= S.today)).map(e => e.id), watched: true, when })
}
export const statusSelect = (type, value, extra = '') => html`<select ${extra}>${STATUSES.map(s => html`<option value="${s}" ${s === value ? html`selected` : ''}>${label(type, s)}</option>`)}</select>`

export function removeItem(i, then) {
  return attempt(async () => {
    await api('DELETE', `/items/${i.id}`)
    then?.()
    toast(`${i.title} removed`, 'Undo', () => post(`/items/${i.id}/restore`))
  })
}
/** A title from the catalogue that is not in the library yet, with the reason it was picked. */
export const offer = c => html`<article class="card offer" data-key="${c.key}">
  <div class="poster t-${c.type}"><span class="blank"><b>${c.title}</b><small>${c.year}</small></span>${c.thumb && html`<img class="over" src="${c.thumb}" ${c.spare ? html`data-spare="${c.spare}"` : ''} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">`}</div>
  <b title="${c.title}">${c.title}</b><small><i class="dot t-${c.type}" title="${TYPE[c.type].one}"></i>${[c.year, c.ext_rating && `public ${score(c.ext_rating)}`].filter(Boolean).join(', ')}</small>
  <small class="why">${c.why}${c.like && ` ${c.like}`}</small>
  <span class="picks"><button data-act="want" data-key="${c.key}">${icon('plus')}${label(c.type, 'planned')}</button><button class="icon-btn" data-act="had" data-key="${c.key}" aria-label="Already ${c.type === 'game' ? 'played' : 'seen'} ${c.title}" data-tip="Already ${c.type === 'game' ? 'played' : 'seen'} it">${icon('check')}</button><button class="icon-btn" data-act="pass" data-key="${c.key}" aria-label="Not interested in ${c.title}" data-tip="Not interested">${icon('x')}</button></span></article>`
/** What the buttons on an offer do. `find` looks an offer up by key, `gone` takes it off the page. */
export const offerActions = (find, gone) => ({
  async want(b) { const c = find(b.dataset.key); gone(c.key); const { id } = await post('/items', { ...c, thumb: undefined, status: 'planned' }); toast(`${c.title} added`, 'Undo', () => api('DELETE', `/items/${id}`)); return true },
  async had(b) {
    const c = find(b.dataset.key)
    gone(c.key)
    const { id } = await post('/items', { ...c, thumb: undefined, status: c.type === 'show' ? 'done' : 'planned' })
    if (c.type !== 'show') await post(`/items/${id}/logs`, { kind: c.type === 'movie' ? 'watch' : 'finish', day: null })
    rateDialog({ id, type: c.type, title: c.title })
    return true
  },
  async pass(b) { const c = find(b.dataset.key); gone(c.key); await post('/suggest', { key: c.key }); toast(`No more ${c.title}`, 'Undo', () => post('/suggest', { key: c.key, undo: true })); return true },
})
const rateDialog = i => dialog(html`<h2>${i.title}</h2><p class="quiet">Added as ${label(i.type, 'done').toLowerCase()}, without a date. How was it?</p>${rater(null)}<footer><button type="button" data-close>Skip</button><button type="submit" class="main">Save rating</button></footer>`,
  f => patchApi(`/items/${i.id}`, { rating: Number(f.get('rating')) * 10 }))

export const empty = (title, text, actions = '') => html`<section class="empty"><h2>${title}</h2><p>${text}</p><div>${actions}</div></section>`
