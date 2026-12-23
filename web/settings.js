import { ago, api, attempt, html, nf, patchApi, plural, post, S, size, toast, TYPE } from './core.js'
import { confirmBox, dialog } from './parts.js'

const SOURCES = { tvmaze: ['TVmaze', 'Shows, episodes and air dates'], cinemeta: ['Cinemeta', 'Films, posters and backdrops'], steam: ['Steam store', 'PC games and cover art'], wikipedia: ['Wikipedia', 'Console games and anything the others miss'] }
const NOTIFY = {
  ntfy: ['ntfy', ['https://ntfy.sh/a-name-only-you-know', 'A free app for iPhone and Android, no account needed. Pick a topic name nobody would guess, subscribe to it in the app and enter it here. Your own ntfy server works too.']],
  discord: ['Discord', ['https://discord.com/api/webhooks/…', 'In Discord: channel settings, Integrations, Webhooks, New webhook, Copy webhook URL.']],
  gotify: ['Gotify', ['https://gotify.example/message?token=…', 'The message address of your Gotify server with an application token at the end.']],
  other: ['Another service', ['https://…', 'Receives a POST with title, message, text and items as JSON. Fits Slack, Home Assistant and most automation tools.']],
}
const toggle = (key, on, title, text) => html`<label class="toggle"><span><b>${title}</b><small>${text}</small></span><input type="checkbox" role="switch" data-set="${key}" ${on ? html`checked` : ''}></label>`

export const settings = {
  title: 'Settings', media: null, hook: null, feed: null, tidy: null, found: null, file: null, draft: null,
  async load() { [this.media, this.tidy] = await Promise.all([api('GET', '/media').catch(() => null), api('GET', '/tidy').catch(() => null)]) },
  enter() { this.draft = null },
  render() {
    const s = S.settings, c = S.catalog
    const cat = (kind, name, what) => { const x = c[kind]; const job = x?.job; return html`<div class="line"><span><b>${name}</b><small>${job ? `${job.stage}, ${job.pct}%` : x?.count ? `${nf.format(x.count)} titles, ${size(x.size)}, updated ${ago(x.built)}` : what}</small>${job && html`<progress max="100" value="${job.pct}"></progress>`}</span>
      ${!job && html`<span><button data-act="catalog" data-kind="${kind}">${x?.count ? 'Update' : 'Download'}</button>${x?.count && html`<button class="danger" data-act="uncatalog" data-kind="${kind}">Delete</button>`}</span>`}</div>` }
    const n = this.draft || s.notify
    const [NAME, HINT] = NOTIFY[n.kind]
    const twins = (this.tidy?.duplicates || []).map(p => p.map(x => S.items.get(x))).filter(p => p[0] && p[1])
    return html`<header class="head"><h1>Settings</h1><p class="quiet">Stubs ${S.version}</p></header><div class="panes"><nav class="jump" aria-label="Settings">${[['look', 'Appearance'], ['catalog', 'Offline catalogue'], ['online', 'Online details'], ['notify', 'Notifications'], ['calendar', 'Calendar'], ['folders', 'Folders'], ['import', 'Import'], ['backups', 'Export and backups'], ['record', 'Automatic recording'], twins.length > 0 && ['twins', 'Possible duplicates'], this.tidy?.trash.length > 0 && ['trash', 'Recently removed'], ['password', 'Password']].filter(Boolean).map(([k, l]) => html`<a href="/settings#${k}">${l}</a>`)}</nav><div class="settings">
      <section id="look"><h2>Appearance</h2><fieldset class="seg"><legend class="sr">Theme</legend>${[['auto', 'Match device'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => html`<label><input type="radio" name="theme" value="${v}" data-set="theme" ${s.theme === v ? html`checked` : ''}>${l}</label>`)}</fieldset></section>

      <section id="catalog"><h2>Offline catalogue</h2><p>A searchable copy of film, show and game titles kept on this server. Built from IMDb's official data files (for personal, non-commercial use) and Wikidata. No account or key needed.</p>
        ${cat('titles', 'Films and shows', 'Not downloaded. About 390 MB to fetch, 140 MB on disk.')}${cat('games', 'Games', 'Not downloaded. About 45 MB to fetch, 25 MB on disk.')}
        ${toggle('autoCatalog', s.autoCatalog, 'Keep it current', 'Films and shows every week, games every month')}</section>

      <section id="online"><h2>Online details</h2><p>These fill in posters, summaries, episode lists and air dates. None needs an account or a key.</p>
        ${toggle('online', s.online, 'Look things up online', S.pending ? `${plural(S.pending, 'title')} waiting to be checked` : 'Turn off to keep Stubs fully offline')}
        ${s.online && Object.entries(SOURCES).map(([k, [n, t]]) => toggle(`sources.${k}`, s.sources[k] !== false, n, t))}
        ${s.online && html`<label class="lab">Contact for Wikipedia, optional<input data-set="contact" value="${s.contact || ''}" placeholder="A web address or email" maxlength="200"><small>Wikipedia allows 10 requests a minute from anonymous tools and 200 from tools that say who runs them. Whatever you enter is sent to Wikipedia and Wikidata only.</small></label>`}</section>

      <section id="notify"><h2>Notifications</h2><p>One message on days when something you follow comes out: new episodes, and films and games on your lists.</p>
        <div class="two"><label class="lab">Send with<select data-notify="kind">${Object.entries(NOTIFY).map(([k, [l]]) => html`<option value="${k}" ${k === n.kind ? html`selected` : ''}>${l}</option>`)}</select></label>
          <label class="lab">Not before<select data-notify="hour">${Array.from({ length: 24 }, (_, h) => html`<option value="${h}" ${h === n.hour ? html`selected` : ''}>${String(h).padStart(2, '0')}:00</option>`)}</select></label></div>
        <label class="lab">${NAME} address<input data-notify="url" value="${n.url || ''}" placeholder="${HINT[0]}" maxlength="500" inputmode="url" autocapitalize="off" spellcheck="false"><small>${HINT[1]}</small></label>
        <div class="acts"><button data-act="ping" ${n.url ? '' : 'disabled'}>Send a test</button>${s.notify.url && html`<button data-act="unnotify">Turn off</button>`}</div>
        ${s.notifyError && s.notify.url && html`<p class="err">The last message did not arrive ${ago(s.notifyError.at)}: ${s.notifyError.text}. It is tried again every hour.</p>`}</section>

      <section id="calendar"><h2>Calendar</h2><p>See new episodes and releases in the calendar on your phone or computer. It subscribes to an address on this server and updates by itself.</p>
        ${this.feed ? html`<label class="lab">Calendar address<input readonly value="${location.origin}/api/calendar/${this.feed}.ics" data-copy></label><p class="quiet">iPhone: Settings, Apps, Calendar, Calendar Accounts, Add Account, Other, Add Subscribed Calendar. Thunderbird and Outlook: add a calendar from the internet. Google Calendar can only read addresses that are reachable from the internet. Anyone with this address can see what is coming out for you, but nothing else.</p><button data-act="newfeed">Replace the address</button>` : html`<button data-act="feed">Show the calendar address</button>`}</section>

      <section id="folders"><h2>Folders on this server</h2><p>Stubs can read your media folders and add what it finds, including watched marks and ratings from Kodi, Jellyfin and Emby .nfo files. It never changes your files.</p>
        ${this.media?.folders.length || s.mediaFolders.length ? html`${s.mediaFolders.map((f, n) => html`<div class="line" data-key="f${n}"><span><b>${f.path || 'Everything'}</b><small>${{ auto: 'Films and shows', movie: 'Films', show: 'Shows', game: 'Games' }[f.type]}</small></span><button data-act="unfolder" data-n="${n}">Remove</button></div>`)}
          <div class="acts"><button data-act="folder">Add a folder</button>${s.mediaFolders.length > 0 && html`<button class="main" data-act="scan" ${S.scan?.running ? html`disabled` : ''}>${S.scan?.running ? `Reading, ${S.scan.seen} found` : 'Read folders now'}</button>`}</div>
          ${s.lastScan && !S.scan?.running && html`<p class="quiet">Last read ${ago(s.lastScan.at)}: ${plural(s.lastScan.seen, 'title')} found, ${s.lastScan.added} new.${s.lastScan.unreadable && ' At least one folder could not be opened.'}</p>`}
          ${toggle('scanDaily', s.scanDaily, 'Read them every night', 'New files appear by themselves')}`
          : html`<p class="quiet">No media folders are connected. Mount them at <code>${this.media?.root || '/media'}</code> in the app's configuration; the README shows the line to add.</p>`}</section>

      <section id="import"><h2>Import</h2><p>Letterboxd (zip or CSV), IMDb ratings or watchlist, Trakt JSON, a Stubs backup, or any CSV with a title column. You see what will happen before anything is added, and your own ratings and notes are never replaced.</p>
        <label class="btn">Choose a file<input type="file" accept=".csv,.json,.zip,.tsv,.txt" data-import class="sr"></label>
        ${this.found && html`<div class="found"><p><b>${this.found.source}</b>: ${plural(this.found.titles, 'title')}, ${this.found.fresh} new${this.found.episodes > 0 && `, ${plural(this.found.episodes, 'episode')}`}${this.found.ratings > 0 && `, ${plural(this.found.ratings, 'rating')}`}.</p>
          <ul>${this.found.sample.map(x => html`<li><i class="dot t-${x.type}"></i>${x.title} <small>${x.year}</small></li>`)}</ul><div class="acts"><button class="main" data-act="import">Import ${plural(this.found.titles, 'title')}</button><button data-act="unimport">Cancel</button></div></div>`}</section>

      <section id="backups"><h2>Export and backups</h2><p>A copy of the database is saved every night, and the last ${s.backupsKept} are kept in the <code>backups</code> folder of the app's data.${s.lastBackup && ` Last one ${ago(s.lastBackup)}.`}</p>
        <div class="acts"><a class="btn" href="/api/export.json" download>Export everything (JSON)</a><a class="btn" href="/api/export.csv" download>Export a spreadsheet (CSV)</a><button data-act="backup">Back up now</button></div></section>

      <section id="record"><h2>Automatic recording</h2><p>Plex, Jellyfin and Emby can tell Stubs when you finish something, so it is recorded without you doing anything.</p>
        ${this.hook ? html`<label class="lab">Webhook address<input readonly value="${location.origin}/api/hook/${this.hook}" data-copy></label><p class="quiet">Plex: Settings, Webhooks (needs Plex Pass). Jellyfin: Webhook plugin, Generic destination, event "Playback Stop", with "Send all properties" on. Emby: Settings, Webhooks. Anyone with this address can add entries, so treat it like a password.</p><label class="lab">Only record for this person, optional<input data-set="hookUser" value="${s.hookUser || ''}" maxlength="100" placeholder="User name on the media server"><small>When several people share the server, leave out what the others watch.</small></label><div class="acts"><button data-act="newhook">Replace the address</button></div>` : html`<button data-act="hook">Show the webhook address</button>`}</section>

      ${twins.length > 0 && html`<section id="twins"><h2>Possible duplicates</h2><p>These look like the same title twice. Merging keeps the history, notes and tags of both.</p>${twins.slice(0, 20).map(([a, b]) => html`<div class="line" data-key="t${a.id}-${b.id}"><span><b>${b.title}</b><small><a href="/item/${a.id}">${a.title}, ${a.year || 'no year'}</a> and <a href="/item/${b.id}">${b.title}, ${b.year || 'no year'}</a></small></span><button data-act="merge" data-a="${a.id}" data-b="${b.id}">Merge</button></div>`)}</section>`}

      ${this.tidy?.trash.length > 0 && html`<section id="trash"><h2>Recently removed</h2><p>Removed titles are kept for 30 days with everything you recorded. Titles whose files are still on this server stay here longer, so that reading the folders does not add them again.</p>
        <div class="tall">${this.tidy.trash.map(x => html`<div class="line" data-key="r${x.id}"><span><b>${x.title}</b><small>${[TYPE[x.type].one, x.year, `removed ${ago(x.at)}`].filter(Boolean).join(', ')}</small></span><button data-act="untrash" data-id="${x.id}">Bring back</button></div>`)}</div></section>`}

      <section id="password"><h2>Password</h2><p>${s.hasPassword ? 'Stubs asks for a password.' : 'Anyone on your network can open Stubs. Set a password if others share it, and always before making it reachable from the internet.'}</p>
        <div class="acts"><button data-act="password">${s.hasPassword ? 'Change password' : 'Set a password'}</button>${s.hasPassword && html`<button data-act="unpassword">Remove password</button><button data-act="signout">Sign out</button>`}</div></section></div></div>`
  },
  async change(el) {
    if (el.matches('[data-import]')) {
      const f = el.files[0]
      if (!f) return
      el.value = ''
      this.found = await api('POST', `/import?name=${encodeURIComponent(f.name)}`, f)
      this.file = f
      return true
    }
    if (el.dataset.notify) {
      const k = el.dataset.notify, v = el.value.trim()
      const next = { ...(this.draft || S.settings.notify), [k]: k === 'hour' ? Number(v) : v || null }
      // Paste a Discord address and the right service is picked for you.
      if (k === 'url' && /discord(app)?\.com\/api\/webhooks/.test(v)) next.kind = 'discord'
      this.draft = next
      if (next.url) S.settings = await patchApi('/settings', { notify: next })
      return true
    }
    const key = el.dataset.set
    if (!key) return
    const v = el.type === 'checkbox' ? el.checked : el.value.trim() || null
    const [a, b] = key.split('.')
    S.settings = await patchApi('/settings', { [a]: b ? { ...S.settings[a], [b]: v } : v })
    return true
  },
  actions: {
    async catalog(b) { S.catalog = await post(`/catalog/${b.dataset.kind}`); return true },
    uncatalog(b) { confirmBox('Delete this offline catalogue?', 'Your library is not affected. You can download it again at any time.', 'Delete', () => api('DELETE', `/catalog/${b.dataset.kind}`)) },
    folder() {
      dialog(html`<h2>Add a folder</h2><label class="lab">Folder<select name="path">${this.media.folders.map(f => html`<option>${f}</option>`)}</select></label><label class="lab">What is in it<select name="type">${[['auto', 'Films and shows'], ['movie', 'Only films'], ['show', 'Only shows'], ['game', 'Games, one per folder or file']].map(([v, l]) => html`<option value="${v}">${l}</option>`)}</select></label><footer><button type="button" data-close>Cancel</button><button type="submit" class="main">Add folder</button></footer>`,
        async f => { S.settings = await patchApi('/settings', { mediaFolders: [...S.settings.mediaFolders, { path: f.get('path'), type: f.get('type') }] }) })
      const [path, type] = document.querySelectorAll('dialog select')
      const guess = () => { type.value = /game|\brom/i.test(path.value) ? 'game' : /movie|film/i.test(path.value) ? 'movie' : /\btv\b|show|series/i.test(path.value) ? 'show' : 'auto' }
      path.addEventListener('change', guess)
      guess()
    },
    async unfolder(b) { S.settings = await patchApi('/settings', { mediaFolders: S.settings.mediaFolders.filter((_, n) => n !== Number(b.dataset.n)) }); return true },
    async scan() { await post('/media/scan'); S.scan = { running: true, seen: 0 }; return true },
    async import(b) { b.disabled = true; try { const r = await api('POST', `/import?commit=1&name=${encodeURIComponent(this.file.name)}`, this.file); this.found = this.file = null; toast(`${plural(r.added, 'title')} added, ${plural(r.logs, 'entry', 'entries')} recorded`) } finally { b.disabled = false } return true },
    unimport() { this.found = this.file = null; return true },
    async backup() { const r = await post('/backup'); toast(`Saved ${r.file}`) },
    async ping(b) { b.disabled = true; try { await post('/notify/test', this.draft || S.settings.notify); toast('Sent. It should be there in a moment.') } finally { b.disabled = false } },
    async unnotify() { this.draft = null; S.settings = await patchApi('/settings', { notify: { ...S.settings.notify, url: null } }); return true },
    async feed() { this.feed = (await post('/feed-token')).token; return true },
    newfeed() { confirmBox('Replace the calendar address?', 'Calendars that use the old address stop updating.', 'Replace', async () => { this.feed = (await post('/feed-token', { renew: true })).token; this.again?.() }) },
    merge(b) { const a = S.items.get(Number(b.dataset.a)), c = S.items.get(Number(b.dataset.b)); confirmBox('Merge these two titles?', `${a.title} (${a.year || 'no year'}) goes into ${c.title} (${c.year || 'no year'}). This cannot be undone.`, 'Merge', async () => { await post(`/items/${a.id}/merge`, { into: c.id }); toast('Merged') }) },
    async untrash(b) { await post(`/items/${b.dataset.id}/restore`); await this.load(); return true },
    async hook() { this.hook = (await post('/hook-token')).token; return true },
    newhook() { confirmBox('Replace the webhook address?', 'The old address stops working at once, so update it in your media server.', 'Replace', async () => { this.hook = (await post('/hook-token', { renew: true })).token; this.again?.() }) },
    password() {
      dialog(html`<h2>${S.settings.hasPassword ? 'Change password' : 'Set a password'}</h2>${S.settings.hasPassword && html`<label class="lab">Current password<input type="password" name="current" autocomplete="current-password" required></label>`}<label class="lab">New password<input type="password" name="next" minlength="8" autocomplete="new-password" required></label><p class="quiet">At least 8 characters. Other devices will be signed out.</p><footer><button type="button" data-close>Cancel</button><button type="submit" class="main">Save password</button></footer>`,
        async f => { await post('/password', Object.fromEntries(f)); toast('Password saved') })
    },
    unpassword() { dialog(html`<h2>Remove the password?</h2><p>Anyone who can reach this address will be able to see and change your library.</p><label class="lab">Current password<input type="password" name="current" autocomplete="current-password" required></label><footer><button type="button" data-close>Cancel</button><button type="submit" class="main danger">Remove password</button></footer>`, async f => { await post('/password', { current: f.get('current'), next: null }) }) },
    async signout() { await post('/logout'); location.href = '/' },
  },
}
document.addEventListener('focusin', e => { if (e.target.matches('[data-copy]')) { e.target.select(); navigator.clipboard?.writeText(e.target.value).then(() => toast('Address copied'), () => {}) } })
export { attempt, TYPE }
