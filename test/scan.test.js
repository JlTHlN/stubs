import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { server } from './helper.js'

const s = await server()
after(() => s.stop())
const { call } = s
const media = path.join(s.dir, 'media', 'Films')
const film = name => { fs.mkdirSync(path.join(media, name), { recursive: true }); fs.writeFileSync(path.join(media, name, `${name}.mkv`), '') }
const library = async () => (await call('GET', '/api/boot')).data.items.map(i => i.title).sort()
async function scan() {
  const before = (await call('GET', '/api/settings')).data.lastScan?.at || 0
  await call('POST', '/api/media/scan')
  for (let n = 0; n < 200; n++) {
    if (((await call('GET', '/api/settings')).data.lastScan?.at || 0) > before) return
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error('the scan did not finish')
}

film('Heat (1995)')
film('Sen to Chihiro no Kamikakushi (2001)')
await call('PATCH', '/api/settings', { mediaFolders: [{ path: 'Films', type: 'movie' }] })
await scan()

test('a title removed from the library stays removed while its files are still there', async () => {
  const id = (await call('GET', '/api/boot')).data.items.find(i => i.title === 'Heat').id
  await call('DELETE', `/api/items/${id}`)
  await scan()
  assert.deepEqual(await library(), ['Sen to Chihiro no Kamikakushi'])
  await call('POST', `/api/items/${id}/restore`)
  assert.equal((await library()).length, 2, 'it can still be brought back by hand')
})

test('a title renamed after it was found is recognised by its folder, not added again', async () => {
  const id = (await call('GET', '/api/boot')).data.items.find(i => i.title.startsWith('Sen')).id
  await call('PATCH', `/api/items/${id}`, { title: 'Spirited Away' })
  await scan()
  assert.deepEqual(await library(), ['Heat', 'Spirited Away'])
})

test('reading unchanged folders again tells open screens nothing', async () => {
  await scan()
  await new Promise(r => setTimeout(r, 80))
  const items = JSON.stringify((await call('GET', '/api/boot')).data.items)
  const { rev } = (await call('GET', '/api/rev')).data
  await scan()
  assert.equal(JSON.stringify((await call('GET', '/api/boot')).data.items), items)
  assert.equal((await call('GET', '/api/rev')).data.rev, rev)
})

test('a new password that is too short changes nothing', async () => {
  assert.equal((await call('POST', '/api/password', { next: 'long enough' })).status, 200)
  const cookie = (await call('POST', '/api/login', { password: 'long enough' })).headers.get('set-cookie').split(';')[0]
  assert.equal((await call('POST', '/api/password', { current: 'long enough', next: 'short' }, { cookie })).status, 400)
  assert.equal((await call('GET', '/api/boot', undefined, { cookie })).status, 200, 'still signed in')
  for (let n = 0; n < 5; n++) await call('POST', '/api/password', { current: 'a guess', next: 'taken over' }, { cookie })
  assert.equal((await call('POST', '/api/password', { current: 'a guess', next: 'taken over' }, { cookie })).status, 429, 'guessing here is limited too')
})
