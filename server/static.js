import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { DEV } from './config.js'

/**
 * The interface is loaded into memory and compressed once at start. Assets live under a path
 * containing a hash of the whole build, so browsers keep them forever and an update is picked up at once.
 */
const WEB = fileURLToPath(new URL('../web/', import.meta.url))
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', webmanifest: 'application/manifest+json', json: 'application/json' }
let files, build

function load() {
  files = new Map()
  const names = fs.readdirSync(WEB, { recursive: true }).map(String).filter(f => fs.statSync(path.join(WEB, f)).isFile())
  const hash = crypto.createHash('sha1')
  for (const f of names.sort()) hash.update(f).update(fs.readFileSync(path.join(WEB, f)))
  build = hash.digest('hex').slice(0, 10)
  for (const f of names) {
    const ext = f.split('.').pop()
    let raw = fs.readFileSync(path.join(WEB, f))
    if (/^(index\.html|sw\.js|manifest\.webmanifest)$/.test(f)) raw = Buffer.from(raw.toString().replaceAll('__BUILD__', build))
    const text = ext !== 'png'
    files.set(f.replaceAll('\\', '/'), {
      raw, type: TYPES[ext] || 'application/octet-stream',
      br: text ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: DEV ? 4 : 11 } }) : null, gz: text ? zlib.gzipSync(raw) : null,
    })
  }
}
load()
export const buildId = () => build

export function serve(req, res, pathname) {
  if (DEV) load()
  const m = /^\/a\/[^/]+\/(.+)$/.exec(pathname)
  const root = !m && /^\/(sw\.js|manifest\.webmanifest|icon[\w-]*\.(?:svg|png))$/.exec(pathname)
  const f = files.get(m ? m[1] : root ? root[1] : 'index.html')
  if (!f || (!m && !root && /\.\w{2,5}$/.test(pathname))) { res.writeHead(404); return res.end('Not found') }
  const enc = String(req.headers['accept-encoding'] || '')
  const [body, coding] = f.br && /\bbr\b/.test(enc) ? [f.br, 'br'] : f.gz && /\bgzip\b/.test(enc) ? [f.gz, 'gzip'] : [f.raw, null]
  const headers = { 'Content-Type': f.type, 'Content-Length': body.length, Vary: 'Accept-Encoding', 'Cache-Control': m && !DEV ? 'public, max-age=31536000, immutable' : 'no-cache' }
  if (coding) headers['Content-Encoding'] = coding
  if (!m) {
    const tag = `"${build}"`
    headers.ETag = tag
    if (req.headers['if-none-match'] === tag) { res.writeHead(304, headers); return res.end() }
  }
  res.writeHead(200, headers)
  res.end(req.method === 'HEAD' ? undefined : body)
}
