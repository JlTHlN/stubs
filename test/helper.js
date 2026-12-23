import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/** Point the app at a throwaway data folder before any of its modules load. */
export function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stubs-test-'))
  process.env.DATA_DIR = path.join(dir, 'data')
  process.env.MEDIA_DIR = path.join(dir, 'media')
  return dir
}
/** Start the real server on a free port with online lookups switched off. */
export async function server() {
  const dir = sandbox()
  const port = 20000 + Math.floor(Math.random() * 20000)
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server/index.js', import.meta.url))], { env: { ...process.env, PORT: port, HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', d => { out += d })
  const base = `http://127.0.0.1:${port}`
  for (let n = 0; ; n++) {
    try { await fetch(base + '/api/health'); break } catch { if (n > 100) throw new Error('server did not start: ' + out); await new Promise(r => setTimeout(r, 50)) }
  }
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(method === 'GET' ? {} : { 'X-Stubs': '1' }), ...headers }, body: body === undefined ? undefined : body instanceof Uint8Array || typeof body === 'string' ? body : JSON.stringify(body) })
    const text = await res.text()
    let data
    try { data = JSON.parse(text) } catch { data = text }
    return { status: res.status, data, headers: res.headers }
  }
  await call('PATCH', '/api/settings', { online: false })
  return { base, call, dir, log: () => out, stop: () => new Promise(r => { child.on('exit', r); child.kill() }) }
}
