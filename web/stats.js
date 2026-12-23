import { addDays, api, duration, patchApi, html, longDate, monthShort, nf, plural, S, score, TYPE } from './core.js'
import { card, dialog, empty } from './parts.js'
import { goalBars } from './views.js'

const TYPES = ['movie', 'show', 'game']
const hours = m => (m >= 600 ? `${nf.format(Math.round(m / 60))}h` : duration(m))
const legend = types => html`<p class="legend">${types.map(t => html`<span><i class="sw t-${t}"></i>${TYPE[t].many}</span>`)}</p>`

/** Clean axis top: 1, 2 or 5 times a power of ten. */
function ceiling(max) {
  const p = 10 ** Math.floor(Math.log10(max || 1))
  return [1, 2, 5, 10].map(m => m * p).find(v => v >= max)
}

export const stats = {
  title: 'Stats', data: null,
  actions: {
    goals() {
      const g = S.settings.goals || {}
      dialog(html`<h2>Goals for ${S.today.slice(0, 4)}</h2><p class="quiet">How many would you like to finish in a year? Leave a field empty for no goal.</p><div class="time">${TYPES.map(t => html`<label>${TYPE[t].many}<input type="number" name="${t}" min="0" max="9999" inputmode="numeric" value="${g[t] || ''}"></label>`)}</div><footer><button type="button" data-close>Cancel</button><button type="submit" class="main">Save</button></footer>`,
        async f => { S.settings = await patchApi('/settings', { goals: Object.fromEntries(TYPES.map(t => [t, Number(f.get(t)) || 0])) }); stats.again() })
    },
  },
  async load() { this.data = await api('GET', `/stats?year=${new URLSearchParams(location.search).get('year') || ''}`) },
  render() {
    const d = this.data
    const years = [...new Set([...d.years, Number(S.today.slice(0, 4))])].sort((a, b) => b - a)
    const thisYear = Number(S.today.slice(0, 4))
    const by = Object.fromEntries(d.totals.map(t => [t.type, t]))
    const n = (t, k) => by[t]?.[k] || 0
    const minutes = TYPES.reduce((s, t) => s + n(t, 'minutes'), 0)
    const head = html`<header class="head"><h1>Stats</h1><div class="chips"><a href="/stats" ${!d.year ? html`aria-current="page"` : ''}>All time</a>${years.map(y => html`<a href="/stats?year=${y}" ${y === d.year ? html`aria-current="page"` : ''}>${y}</a>`)}</div>${d.year === thisYear && html`<button data-act="goals">${Object.values(S.settings.goals || {}).some(Boolean) ? 'Change goals' : 'Set goals'}</button>`}</header>
      ${d.year === thisYear && goalBars({ movie: n('movie', 'finished'), show: n('show', 'finished'), game: n('game', 'finished') })}`
    if (!d.totals.length) return html`${head}${empty(d.year ? `Nothing recorded in ${d.year}` : 'Nothing to count yet', 'Record a film, an episode or a play session and the numbers fill in.')}`
    const rated = d.ratings.reduce((s, r) => s + r.n, 0)
    return html`${head}
      <div class="figures">
        <div class="hero"><b>${hours(minutes)}</b><span>${d.year ? `spent in ${d.year}` : 'spent in total'}</span></div>
        <dl>${[['Films watched', n('movie', 'watches')], ['Episodes watched', n('show', 'episodes')], ['Shows finished', n('show', 'finished')], ['Games finished', n('game', 'finished')], ['Active days', d.days.length], ['Longest streak', plural(d.streak, 'day')]]
          .map(([l, v]) => html`<div><dt>${l}</dt><dd>${typeof v === 'number' ? nf.format(v) : v}</dd></div>`)}</dl>
      </div>
      ${d.year && heat(d)}
      <div class="charts">
        ${time(d)}${rated > 0 && ratings(d, rated)}
        ${bars('Genres', d.genres)}${bars('Made by', d.creators)}${d.decades.length > 1 && bars('Released in', d.decades.map(x => ({ name: `${x.decade}s`, n: x.n })))}
      </div>
      ${d.best.length > 0 && html`<section><h2>Highest rated</h2><div class="grid row">${d.best.map(id => S.items.get(id)).filter(Boolean).map(i => card(i, { mixed: true }))}</div></section>`}`
  },
}

function time(d) {
  const periods = d.year ? Array.from({ length: 12 }, (_, m) => `${d.year}-${String(m + 1).padStart(2, '0')}`)
    : (() => { const ys = d.months.map(m => Number(m.period)); const a = Math.min(...ys), b = Math.max(...ys); return Array.from({ length: Math.min(b - a + 1, 40) }, (_, n) => String(b - Math.min(b - a, 39) + n)) })()
  const get = (p, t) => (d.months.find(m => m.period === p && m.type === t)?.minutes || 0) / 60
  const rows = periods.map(p => ({ p, name: d.year ? monthShort(p) : p, v: TYPES.map(t => get(p, t)) }))
  const top = ceiling(Math.max(...rows.map(r => r.v[0] + r.v[1] + r.v[2]), 1))
  const used = TYPES.filter((t, n) => rows.some(r => r.v[n]))
  const f = v => hours(v * 60)
  return html`<figure class="chart wide"><figcaption>Hours by ${d.year ? 'month' : 'year'}</figcaption>${used.length > 1 && legend(used)}
    <div class="plot"><div class="axis">${[top, top / 2, 0].map(v => html`<span>${nf.format(v)}</span>`)}</div>
      <div class="columns">${rows.map(r => html`<div class="col" tabindex="0" data-tip="${r.name}: ${TYPES.map((t, n) => r.v[n] ? `${TYPE[t].many} ${f(r.v[n])}` : '').filter(Boolean).join(', ') || 'nothing recorded'}"><div>${TYPES.map((t, n) => r.v[n] > 0 && html`<i class="t-${t}" style="height:${(r.v[n] / top) * 100}%"></i>`)}</div><span>${r.name}</span></div>`)}</div></div>
    <details><summary>Show as a table</summary><table><thead><tr><th>${d.year ? 'Month' : 'Year'}</th>${TYPES.map(t => html`<th class="num">${TYPE[t].many}</th>`)}</tr></thead><tbody>${rows.map(r => html`<tr><td>${r.name}</td>${r.v.map(v => html`<td class="num">${v ? f(v) : ''}</td>`)}</tr>`)}</tbody></table></details></figure>`
}

function ratings(d, rated) {
  const rows = Array.from({ length: 10 }, (_, n) => ({ s: n + 1, v: TYPES.map(t => d.ratings.find(r => r.score === n + 1 && r.type === t)?.n || 0) }))
  const max = Math.max(...rows.map(r => r.v[0] + r.v[1] + r.v[2]))
  const mean = rows.reduce((s, r) => s + r.s * (r.v[0] + r.v[1] + r.v[2]), 0) / rated
  const used = TYPES.filter((t, n) => rows.some(r => r.v[n]))
  return html`<figure class="chart"><figcaption>Your ratings<small>${plural(rated, 'title')}, ${mean.toFixed(1)} on average</small></figcaption>${used.length > 1 && legend(used)}
    <div class="plot"><div class="columns">${rows.map(r => { const sum = r.v[0] + r.v[1] + r.v[2]; return html`<div class="col" tabindex="0" data-tip="Rated ${r.s}: ${TYPES.map((t, n) => r.v[n] ? plural(r.v[n], TYPE[t].one.toLowerCase()) : '').filter(Boolean).join(', ') || 'none'}"><div>${sum === max && html`<em>${sum}</em>`}${TYPES.map((t, n) => r.v[n] > 0 && html`<i class="t-${t}" style="height:${(r.v[n] / max) * 88}%"></i>`)}</div><span>${r.s}</span></div>` })}</div></div>
    <details><summary>Show as a table</summary><table><thead><tr><th>Rating</th>${TYPES.map(t => html`<th class="num">${TYPE[t].many}</th>`)}</tr></thead><tbody>${rows.map(r => html`<tr><td>${r.s}</td>${r.v.map(v => html`<td class="num">${v || ''}</td>`)}</tr>`)}</tbody></table></details></figure>`
}

function bars(title, list) {
  if (!list.length) return ''
  const max = Math.max(...list.map(x => x.n))
  return html`<figure class="chart"><figcaption>${title}</figcaption><ul class="hbars">${list.slice(0, 10).map(x => html`<li tabindex="0" data-tip="${x.name}: ${plural(x.n, 'title')}${x.rating ? `, average rating ${score(Math.round(x.rating / 5) * 5)}` : ''}"><span>${x.name}</span><i style="width:${(x.n / max) * 100}%"></i><b>${nf.format(x.n)}</b></li>`)}</ul></figure>`
}

function heat(d) {
  const map = new Map(d.days.map(x => [x.day, x]))
  const start = `${d.year}-01-01`
  const lead = (new Date(start + 'T12:00').getDay() + 6) % 7
  const total = (Date.parse(`${d.year + 1}-01-01`) - Date.parse(start)) / 864e5
  const cells = []
  for (let n = 0; n < total; n++) {
    const day = addDays(start, n), x = map.get(day)
    const m = x ? Math.max(x.minutes, 1) : 0
    cells.push(html`<i style="grid-column:${Math.floor((n + lead) / 7) + 1};grid-row:${(n + lead) % 7 + 1}" class="h${m === 0 ? 0 : m < 60 ? 1 : m < 150 ? 2 : m < 300 ? 3 : 4}" ${x ? html`data-tip="${longDate(day)}: ${plural(x.n, 'entry', 'entries')}${x.minutes ? `, ${duration(x.minutes)}` : ''}"` : ''}></i>`)
  }
  const names = Array.from({ length: 12 }, (_, m) => { const s = `${d.year}-${String(m + 1).padStart(2, '0')}-01`; return html`<span style="grid-column:${Math.floor(((Date.parse(s) - Date.parse(start)) / 864e5 + lead) / 7) + 1}">${monthShort(s)}</span>` })
  return html`<figure class="chart heat"><figcaption>Every day of ${d.year}<small>${plural(d.days.length, 'active day')}</small></figcaption><div class="scroll"><div class="names">${names}</div><div class="cells" role="img" aria-label="${plural(d.days.length, 'active day')} in ${d.year}">${cells}</div></div>
    <p class="legend"><span>Less</span>${[0, 1, 2, 3, 4].map(n => html`<i class="h${n}"></i>`)}<span>5 hours or more</span></p></figure>`
}
