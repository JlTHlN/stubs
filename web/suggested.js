import { api, html, plural, S, TYPE } from './core.js'
import { empty, offer, offerActions } from './parts.js'

const LEAD = { movie: 'films', show: 'shows', game: 'games' }
export const suggested = {
  title: 'For you', type: 'movie', data: null, at: 0,
  async load() {
    const type = new URLSearchParams(location.search).get('type')
    const next = TYPE[type] ? type : 'movie'
    // Live changes come in often, and the list should not shift under someone reading it.
    if (this.data?.list.length && next === this.type && Date.now() - this.at < 600_000) return
    this.data = await api('GET', `/suggest?type=${next}`)
    this.type = next
    this.at = Date.now()
  },
  enter() { this.at = 0 },
  render() {
    const { list, ready, need } = this.data, t = this.type
    const kind = t === 'game' ? 'Games' : 'Films and shows'
    return html`<header class="head"><div><h1>For you</h1><p class="quiet">Worked out on this server from your own ratings. The more you rate, the better it gets.</p></div>
      <div class="chips">${['movie', 'show', 'game'].map(x => html`<a href="/suggested?type=${x}" ${x === t ? html`aria-current="page"` : ''}>${TYPE[x].many}</a>`)}</div></header>
      ${list.length ? html`<div class="grid offers">${list.map(offer)}</div>`
        : !ready ? empty(S.catalog[t === 'game' ? 'games' : 'titles'] ? 'The catalogue needs an update' : 'This needs the offline catalogue', `Suggestions come from the “${kind}” catalogue, which now also holds ${t === 'game' ? 'studios and series' : 'directors and writers'}.`, html`<a class="btn" href="/settings#catalog">Open the catalogue settings</a>`)
        : need ? empty(`${plural(need, `more ${TYPE[t].one.toLowerCase()}`, `more ${LEAD[t]}`)} to go`, `Record or rate a few ${LEAD[t]} first, so there is something to go on.`, html`<button class="main" data-act="search" data-type="${t}">Add ${LEAD[t]}</button>`)
        : empty('Nothing left to suggest', 'You have been through all of them. New ones come with the next catalogue update.')}`
  },
}
suggested.actions = offerActions(k => suggested.data.list.find(c => c.key === k), k => { suggested.data.list = suggested.data.list.filter(c => c.key !== k) })
