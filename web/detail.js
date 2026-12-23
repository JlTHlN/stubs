import { ago, api, attempt, bus, debounce, duration, ep, html, icon, join, label, longDate, morph, patchApi, plural, post, S, score, shortDate, STATUSES, toast, TYPE, when, whenLow } from './core.js'
import { datePick, dialog, empty, logDialog, poster, rater, readDate, removeItem, setStatus } from './parts.js'

const list = v => v.join(', ')
const open = new Map() // item id -> season numbers left open
/** Pick the right title when the wrong one was found, or fold this one into a copy already in the library. */
function matchDialog(d, done) {
  let found = [], run = 0
  const box = dialog(html`<h2>Find the right title</h2><p class="quiet">Your rating, history, notes and tags stay. The details, poster and episode list are replaced.</p>
    <label class="lab">Search, or paste a link from IMDb, Steam or TVmaze<input name="q" value="${d.title}${d.year ? ` ${d.year}` : ''}" autocomplete="off" autofocus></label><div class="results matches"></div>
    <footer><button type="button" data-close>Cancel</button></footer>`, () => { throw new Error('Pick a title from the list') }, { wide: true })
  const out = box.querySelector('.matches')
  const show = busy => {
    const mine = [...S.items.values()].filter(i => i.id !== d.id && i.type === d.type && found.some(c => c.title.toLowerCase() === i.title.toLowerCase() && (!c.year || !i.year || Math.abs(c.year - i.year) <= 1))).slice(0, 4)
    morph(out, html`${mine.length > 0 && html`<h3>Already in your library</h3>${mine.map(i => html`<div class="hit" data-key="m${i.id}">${poster(i)}<span><b>${i.title}</b><small>${i.year}, ${label(i.type, i.status)}</small></span><span class="add"><button type="button" data-merge="${i.id}">Merge into this</button></span></div>`)}`}
      ${found.length > 0 && html`<h3>Use the details of</h3>${found.map((c, n) => html`<div class="hit" data-key="c${c.imdb || c.steam || c.wikidata || c.tvmaze}"><div class="poster t-${c.type}"><span class="blank"></span>${c.thumb && html`<img src="${c.thumb}" ${c.spare ? html`data-spare="${c.spare}"` : ''} alt="" loading="lazy" referrerpolicy="no-referrer">`}</div>
        <span><b>${c.title}</b><small>${[c.year, c.note, c.genres?.slice(0, 3).join(', ')].filter(Boolean).join(', ')}</small></span><span class="add"><button type="button" data-use="${n}">Use this</button></span></div>`)}`}
      ${busy ? html`<p class="hint busy">Searching</p>` : !found.length && html`<p class="hint">Nothing found. Try fewer words, or paste a link.</p>`}`)
  }
  const search = async () => {
    const mine = ++run, q = encodeURIComponent(box.querySelector('[name=q]').value.trim())
    found = []
    show(true)
    const same = (a, b) => ['imdb', 'steam', 'wikidata', 'tvmaze'].some(k => a[k] && a[k] === b[k])
    const add = list => { for (const c of list) { if (c.type !== d.type) continue; const twin = found.find(x => same(x, c)); if (twin) join(twin, c); else found.push({ ...c }) } }
    const local = await attempt(() => api('GET', `/search?q=${q}&type=${d.type}`))
    if (mine !== run) return
    add(local?.results || [])
    show(S.settings.online)
    if (!S.settings.online) return
    const online = await api('GET', `/search/online?q=${q}&type=${d.type}`).catch(() => null)
    if (mine !== run) return
    add(online?.results || [])
    show(false)
  }
  box.querySelector('[name=q]').addEventListener('input', debounce(search, 350))
  box.addEventListener('click', e => {
    const use = e.target.closest('[data-use]'), merge = e.target.closest('[data-merge]')
    if (!use && !merge) return
    e.target.closest('button').disabled = true
    attempt(async () => {
      if (use) {
        const { title, year, imdb, tvmaze, tvdb, steam, wikidata } = found[use.dataset.use]
        try { await post(`/items/${d.id}/match`, { title, year, imdb, tvmaze, tvdb, steam, wikidata }) } catch (x) { if (x.code !== 409) throw x; throw new Error('That one is already in your library. Use “Merge into this” instead.') }
        box.close()
        toast('Details replaced')
        return done()
      }
      const into = Number(merge.dataset.merge)
      await post(`/items/${d.id}/merge`, { into })
      box.close()
      toast('The two titles are one now')
      bus.dispatchEvent(new CustomEvent('go', { detail: `/item/${into}` }))
    }).finally(() => { if (box.isConnected) show(false) })
  })
  search()
}
const link = (href, text) => html`<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`

export const detail = id => ({
  d: null,
  get title() { return this.d?.title || 'Title' },
  async load() { try { this.d = await api('GET', `/items/${id}`) } catch (e) { if (e.code !== 404) throw e; this.d = null } },
  wants: m => m.all || m.ids?.includes(id) || m.kinds?.includes('lists'),
  render() {
    const d = this.d
    if (!d || d.deleted_at) return empty('This title is not in your library', 'It may have been removed on another screen.', d ? html`<button class="main" data-act="restore">Bring it back</button>` : html`<a class="btn" href="/all">Open the library</a>`)
    const t = d.type
    const facts = [
      ['Released', d.release_date ? longDate(d.release_date) : d.year], ['Ended', d.end_date && longDate(d.end_date)], [t === 'show' ? 'Episode length' : 'Length', d.runtime && duration(d.runtime)],
      [t === 'movie' ? 'Directed by' : t === 'game' ? 'Developer' : 'Created by', list(d.creators)], [t === 'show' ? 'Network' : t === 'game' ? 'Publisher' : 'Studio', d.studio],
      ['Platforms', list(d.platforms)], ['Cast', list(d.cast_list)], ['On this server', d.owned_path],
    ].filter(f => f[1])
    const again = t !== 'game' && d.logs.some(l => l.kind === 'watch' || l.kind === 'finish')
    return html`<article class="detail t-${t}">
      ${d.backdrop && html`<div class="back" aria-hidden="true"><img src="/img/${d.backdrop}" alt=""></div>`}
      <div class="lead">
        <div class="art">${poster(d, { lazy: false })}<label class="swap" data-tip="Use your own image">${icon('image')}<span class="sr">Change poster</span><input type="file" accept="image/*" data-poster></label></div>
        <div class="intro">
          <h1>${d.title}</h1>
          <p class="meta"><span class="kind">${TYPE[t].one}</span>${[d.year, t === 'show' && d.ep_total ? plural(d.ep_total, 'episode') : null, d.runtime && t === 'movie' ? duration(d.runtime) : null, d.state === 'Ended' ? 'Ended' : d.state === 'Running' ? 'Still running' : d.release_date > S.today ? `Out ${whenLow(d.release_date)}` : null, d.genres.slice(0, 4).join(', ')].filter(Boolean).map(x => html`<span>${x}</span>`)}${d.ext_rating && html`<span data-tip="Public rating from the metadata source">Public ${score(d.ext_rating)}</span>`}</p>
          ${d.original && d.original !== d.title && html`<p class="quiet">${d.original}</p>`}
          <div class="statuses" role="group" aria-label="Status">${STATUSES.map(s => html`<button data-act="set" data-v="${s}" aria-pressed="${String(d.status === s)}">${label(t, s)}</button>`)}</div>
          <div class="mine">${rater(d.rating)}
            <button class="icon-btn heart" data-act="fav" aria-pressed="${String(!!d.favorite)}" aria-label="Favourite">${icon('heart')}</button>
            ${t !== 'show' && html`<button class="main" data-act="log-this">${icon('check')}${t === 'game' ? 'Log time' : again ? 'Watched again' : 'Record viewing'}</button>`}</div>
          ${d.overview && html`<p class="overview">${d.overview}</p>`}
        </div>
      </div>
      <div class="body">
        <div>
          ${t === 'show' && this.episodes(d)}
          ${t === 'game' && html`<section class="played"><h2>Time played</h2><p><b>${duration(d.minutes)}</b> over ${plural(d.logs.filter(l => l.kind === 'session').length, 'session')}</p></section>`}
          ${this.history(d)}
        </div>
        <aside>
          <section><h2>Your notes</h2><textarea data-save="review" rows="${Math.min(12, Math.max(4, (d.review || '').split('\n').length + 1))}" placeholder="What did you think?" aria-label="Your notes">${d.review || ''}</textarea></section>
          <section class="own">
            ${t === 'game' && html`<label class="lab">Played on<input data-save="platform" value="${d.platform || ''}" list="plats" maxlength="100"><datalist id="plats">${[...new Set([...d.platforms, 'PC', 'PS5', 'Switch', 'Steam Deck', 'Xbox Series'])].map(p => html`<option value="${p}">`)}</datalist></label>`}
            <label class="lab">Tags<input data-save="tags" value="${list(d.tags)}" placeholder="cosy, rewatch, with Sam"></label>
            <div class="two"><label class="lab">Started<input type="date" data-save="started_at" value="${d.started_at || ''}"></label><label class="lab">Finished<input type="date" data-save="finished_at" value="${d.finished_at || ''}"></label></div>
            ${S.lists.length > 0 && html`<fieldset class="onlists"><legend>Lists</legend>${S.lists.map(l => html`<label><input type="checkbox" data-list="${l.id}" ${d.lists.includes(l.id) ? html`checked` : ''}>${l.name}</label>`)}</fieldset>`}
          </section>
          <section><h2>Details</h2><dl class="facts">${facts.map(([k, v]) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>
            <p class="links">${d.imdb && link(`https://www.imdb.com/title/${d.imdb}/`, 'IMDb')}${d.tvmaze && link(`https://www.tvmaze.com/shows/${d.tvmaze}`, 'TVmaze')}${d.steam && link(`https://store.steampowered.com/app/${d.steam}/`, 'Steam')}${d.wikidata && link(`https://www.wikidata.org/wiki/Special:GoToLinkedPage/enwiki/${d.wikidata}`, 'Wikipedia')}</p>
            <p class="acts"><button data-act="refresh">${icon('sync')}Refresh</button><button data-act="edit">${icon('pen')}Edit</button><button data-act="match">Wrong title?</button><button class="danger" data-act="remove">${icon('trash')}Remove</button></p>
            <p class="quiet">${d.refreshed_at ? `Details checked ${ago(d.refreshed_at)}.` : S.settings.online ? 'Fetching details.' : 'Online lookups are off.'}${d.locked.length > 0 && ' Fields you edited are kept as they are.'}</p></section>
        </aside>
      </div></article>`
  },
  episodes(d) {
    if (!d.episodes.length) return html`<section><h2>Episodes</h2><p class="quiet">${d.refreshed_at ? 'No episode list was found for this show.' : 'Fetching the episode list.'}</p></section>`
    const seasons = Map.groupBy(d.episodes, e => e.season)
    const next = d.episodes.find(e => e.id === d.next_ep)
    if (!open.has(id)) open.set(id, new Set([next ? next.season : [...seasons.keys()].at(-1)]))
    const aired = e => !e.airdate || e.airdate <= S.today
    return html`<section class="eps"><h2>Episodes<small>${d.ep_watched} of ${d.ep_aired} watched${d.ep_total > d.ep_aired && `, ${d.ep_total - d.ep_aired} to come`}</small></h2>
      ${[...seasons].map(([s, list]) => { const seen = list.filter(e => e.watched).length, out = list.filter(aired).length; return html`<details data-key="s${s}" data-season="${s}" ${open.get(id).has(s) ? html`open` : ''}>
        <summary><b>${s === 0 ? 'Specials' : `Season ${s}`}</b><span class="track"><i class="t-show" style="width:${out ? (seen / out) * 100 : 0}%"></i></span><small>${seen} of ${list.length}</small></summary>
        <p class="season-acts">${seen < out && html`<button data-act="season" data-s="${s}">${icon('check')}Mark season watched</button>`}${seen > 0 && html`<button class="plain" data-act="unseason" data-s="${s}">Clear season</button>`}</p>
        <ul>${list.map(e => html`<li data-key="e${e.id}" class="${aired(e) ? '' : 'later'}${e.id === d.next_ep ? ' isnext' : ''}"><label><input type="checkbox" data-ep="${e.id}" ${e.watched ? html`checked` : ''}><span class="n">${e.number}</span><span class="t">${e.title || `Episode ${e.number}`}</span></label>
          <small>${e.watched > 1 && `${e.watched} times, `}${e.watched_on ? `seen ${shortDate(e.watched_on)}` : e.airdate ? (aired(e) ? shortDate(e.airdate) : when(e.airdate)) : ''}</small></li>`)}</ul></details>` })}</section>`
  },
  history(d) {
    const logs = d.logs.filter(l => l.kind !== 'episode')
    if (!logs.length) return ''
    const word = { watch: 'Watched', finish: 'Finished', session: 'Played' }
    return html`<section><h2>History</h2><ul class="history">${logs.map(l => html`<li data-key="l${l.id}"><button data-act="edit-log" data-log="${l.id}" data-id="${id}"><b>${l.day ? longDate(l.day) : 'Date unknown'}</b><span>${word[l.kind]}${l.kind === 'session' && ` ${duration(l.minutes)}`}${l.source && html` <small>from ${l.source}</small>`}</span>${l.note && html`<q>${l.note}</q>`}<span class="mark">${score(l.rating)}</span></button></li>`)}</ul></section>`
  },
  mounted(main) {
    main.querySelectorAll('.eps details').forEach(x => x.ontoggle ??= () => open.get(id)[x.open ? 'add' : 'delete'](Number(x.dataset.season)))
  },
  save(key, value) {
    if (key === 'tags') value = value.split(',').map(s => s.trim()).filter(Boolean)
    return patchApi(`/items/${id}`, { [key]: value === '' ? null : value })
  },
  typed: debounce((view, key, value) => attempt(() => view.save(key, value)), 700),
  async change(el) {
    const d = this.d
    if (el.name === 'rating') return patchApi(`/items/${id}`, { rating: Number(el.value) * 10 })
    if (el.dataset.save && el.nodeName !== 'TEXTAREA') return this.save(el.dataset.save, el.value)
    if (el.dataset.list) {
      const l = S.lists.find(x => x.id === Number(el.dataset.list))
      return api('PUT', `/lists/${l.id}/items`, { ids: el.checked ? [...l.items, id] : l.items.filter(x => x !== id) })
    }
    if (el.matches('[data-poster]') && el.files[0]) { await api('PUT', `/items/${id}/poster`, el.files[0]); return toast('Poster changed') }
    if (el.dataset.ep) {
      const eid = Number(el.dataset.ep), e = d.episodes.find(x => x.id === eid)
      const before = d.episodes.filter(x => !x.watched && x.season > 0 && x.season === e.season && x.number < e.number || (!x.watched && x.season > 0 && x.season < e.season))
      await post(`/items/${id}/episodes`, { ids: [eid], watched: el.checked, when: S.today })
      if (el.checked && before.length && e.season > 0) toast(`${ep(e.season, e.number)} watched`, `Mark ${plural(before.length, 'earlier one')} too`, () => post(`/items/${id}/episodes`, { ids: before.map(x => x.id), watched: true, when: null }))
    }
  },
  actions: {
    async set(b) { await setStatus({ id, type: this.d.type, epAired: this.d.ep_aired, epWatched: this.d.ep_watched }, b.dataset.v) },
    async fav() { await patchApi(`/items/${id}`, { favorite: !this.d.favorite }) },
    'log-this'() { logDialog({ id, type: this.d.type, title: this.d.title, rating: this.d.rating }) },
    season(b) {
      const eps = this.d.episodes.filter(e => e.season === Number(b.dataset.s) && !e.watched && (!e.airdate || e.airdate <= S.today))
      dialog(html`<h2>Mark ${plural(eps.length, 'episode')} watched</h2><fieldset class="dates"><legend>When did you watch them?</legend>
        <label><input type="radio" name="how" value="aired" checked>As they aired</label><label><input type="radio" name="how" value="none">Don't know</label><label><input type="radio" name="how" value="day">On one day</label></fieldset>
        <div class="oneday">${datePick(S.today, { unknown: false })}</div><footer><button type="button" data-close>Cancel</button><button type="submit" class="main">Mark watched</button></footer>`,
      f => post(`/items/${id}/episodes`, { ids: eps.map(e => e.id), watched: true, when: f.get('how') === 'aired' ? 'aired' : f.get('how') === 'none' ? null : readDate(f) }))
    },
    async unseason(b) {
      const eps = this.d.episodes.filter(e => e.season === Number(b.dataset.s) && e.watched)
      await post(`/items/${id}/episodes`, { ids: eps.map(e => e.id), watched: false })
      const on = eps.some(e => e.watched_on)
      toast(`${plural(eps.length, 'episode')} cleared`, 'Undo', async () => { for (const [day, g] of Map.groupBy(eps, e => e.watched_on)) await post(`/items/${id}/episodes`, { ids: g.map(e => e.id), watched: true, when: on ? day : null }) })
    },
    async refresh(b) { b.disabled = true; b.classList.add('spin'); try { this.d = await post(`/items/${id}/refresh`); toast('Details are up to date') } finally { b.disabled = false; b.classList.remove('spin') } return true },
    match() { matchDialog(this.d, () => this.load().then(() => this.again())) },
    remove() { removeItem({ id, title: this.d.title }, () => bus.dispatchEvent(new CustomEvent('go', { detail: TYPE[this.d.type].path }))) },
    async restore() { await post(`/items/${id}/restore`); await this.load(); return true },
    edit() {
      const d = this.d
      const f = (name, l, v, type = 'text') => html`<label class="lab">${l}<input type="${type}" name="${name}" value="${v ?? ''}"></label>`
      dialog(html`<h2>Edit details</h2><div class="form">${f('title', 'Title', d.title)}${f('original', 'Original title', d.original)}${f('year', 'Year', d.year, 'number')}${f('release_date', 'Release date', d.release_date, 'date')}${f('runtime', 'Length in minutes', d.runtime, 'number')}${f('studio', d.type === 'game' ? 'Publisher' : 'Studio or network', d.studio)}
        ${f('genres', 'Genres', list(d.genres))}${f('creators', d.type === 'game' ? 'Developers' : 'Directors or creators', list(d.creators))}${d.type === 'game' ? f('platforms', 'Platforms', list(d.platforms)) : f('cast_list', 'Cast', list(d.cast_list))}</div>
        <label class="lab">Overview<textarea name="overview" rows="4">${d.overview || ''}</textarea></label>
        <p class="quiet">Separate several names with commas. What you change here is never overwritten by updates.</p>
        <footer>${d.locked.length > 0 && html`<button type="submit" name="unlock" value="1">Go back to source details</button>`}<button type="button" data-close>Cancel</button><button type="submit" class="main">Save</button></footer>`,
      async fd => {
        if (fd.get('unlock')) { await patchApi(`/items/${id}`, { unlock: true }); await post(`/items/${id}/refresh`); return }
        const out = {}
        for (const [k, v] of fd) {
          const old = Array.isArray(d[k]) ? list(d[k]) : String(d[k] ?? '')
          if (v.trim() === old) continue
          out[k] = Array.isArray(d[k]) ? v.split(',').map(s => s.trim()).filter(Boolean) : v.trim() || null
        }
        if (Object.keys(out).length) await patchApi(`/items/${id}`, out)
      }, { wide: true })
    },
  },
})
