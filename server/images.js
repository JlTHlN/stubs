import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { POSTERS } from './config.js'
import { get } from './net.js'
import { q } from './db.js'

const MAX = 12 * 1024 * 1024
export function sniff(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (b.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n') return 'png'
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  if (b.toString('latin1', 4, 12) === 'ftypavif') return 'avif'
  if (b.toString('latin1', 0, 4) === 'GIF8') return 'gif'
  return null
}

/** Save image bytes under a name derived from their content, so browsers can cache them forever. */
export async function saveImage(buf, kind) {
  const ext = buf.length > 100 && buf.length <= MAX && sniff(buf)
  if (!ext) return null
  const name = `${kind}-${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20)}.${ext}`
  const file = path.join(POSTERS, name)
  try { await fs.access(file) } catch {
    await fs.writeFile(file + '.tmp', buf)
    await fs.rename(file + '.tmp', file)
  }
  return name
}

export async function fetchImage(urls, kind) {
  for (const url of urls || []) {
    try {
      const res = await get(url, { raw: true, tries: 2, timeout: 20_000 })
      if (!res) continue
      const name = await saveImage(Buffer.from(await res.arrayBuffer()), kind)
      if (name) return name
    } catch {}
  }
  return null
}

const TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif', gif: 'image/gif' }
const lru = new Map()
let held = 0
/** Read an image, keeping the most recently used 64 MB in memory. */
export async function readImage(name) {
  if (!/^[pb]-[0-9a-f]{20}\.(jpg|png|webp|avif|gif)$/.test(name)) return null
  let buf = lru.get(name)
  if (buf) lru.delete(name)
  else {
    try { buf = await fs.readFile(path.join(POSTERS, name)) } catch { return null }
    held += buf.length
  }
  lru.set(name, buf)
  while (held > 64 * 1024 * 1024) {
    const [k, b] = lru.entries().next().value
    lru.delete(k)
    held -= b.length
  }
  return { buf, type: TYPES[name.split('.').pop()] }
}

/** Delete image files that no title uses any more. */
export async function sweepImages() {
  const used = new Set(q('SELECT poster AS f FROM items UNION SELECT backdrop FROM items').all().map(r => r.f))
  let n = 0
  for (const f of await fs.readdir(POSTERS)) {
    if (used.has(f)) continue
    const file = path.join(POSTERS, f)
    if (Date.now() - (await fs.stat(file)).mtimeMs < 864e5) continue
    await fs.rm(file, { force: true })
    n++
  }
  return n
}
