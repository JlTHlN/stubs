import crypto from 'node:crypto'
import { promisify } from 'node:util'
import { now } from './config.js'
import { getSetting, q, setSetting } from './db.js'
import { Bad } from './store.js'

const scrypt = promisify(crypto.scrypt)
const YEAR = 365 * 864e5
const hash = t => crypto.createHash('sha256').update(t).digest('hex')
const cookie = req => /(?:^|;\s*)stubs=([\w-]+)/.exec(req.headers.cookie || '')?.[1]

export const locked = () => !!getSetting('password')
export function signedIn(req) {
  if (!locked()) return true
  const t = cookie(req)
  return !!t && !!q('SELECT 1 FROM sessions WHERE token = ? AND expires > ?').get(hash(t), now())
}

function session(req, res) {
  const token = crypto.randomBytes(32).toString('base64url')
  q('INSERT INTO sessions(token, expires, agent) VALUES (?, ?, ?)').run(hash(token), now() + YEAR, String(req.headers['user-agent'] || '').slice(0, 200))
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
  res.setHeader('Set-Cookie', `stubs=${token}; Path=/; Max-Age=${YEAR / 1000}; HttpOnly; SameSite=Lax${secure}`)
}

async function check(password) {
  const p = getSetting('password')
  const got = await scrypt(String(password || ''), Buffer.from(p.salt, 'hex'), 32)
  return crypto.timingSafeEqual(got, Buffer.from(p.hash, 'hex'))
}

// Slow down guessing: after 5 misses, each further try waits a minute.
let misses = 0, until = 0
async function prove(password, wrong) {
  if (now() < until) throw new Bad('Too many attempts. Wait a minute and try again.', 429)
  if (!(await check(password))) {
    if (++misses >= 5) until = now() + 60_000
    throw wrong
  }
  misses = 0
}
export async function login(req, res, password) {
  if (!locked()) return
  await prove(password, new Bad('That password is not right', 401))
  session(req, res)
}
export function logout(req, res) {
  const t = cookie(req)
  if (t) q('DELETE FROM sessions WHERE token = ?').run(hash(t))
  res.setHeader('Set-Cookie', 'stubs=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax')
}

export async function setPassword(req, res, { current, next }) {
  if (next && String(next).length < 8) throw new Bad('Use at least 8 characters')
  if (locked()) await prove(current, new Bad('The current password is not right', 403))
  const salt = crypto.randomBytes(16)
  const saved = next ? { salt: salt.toString('hex'), hash: (await scrypt(String(next), salt, 32)).toString('hex') } : null
  q('DELETE FROM sessions').run()
  setSetting('password', saved)
  if (saved) session(req, res)
}

/** Secret addresses for things that cannot sign in: 'hookToken' (media servers) and 'feedToken' (calendars). */
export function secret(key, renew) {
  let t = getSetting(key)
  if (!t || renew) setSetting(key, (t = crypto.randomBytes(18).toString('base64url')))
  return t
}
export function secretOk(key, token) {
  const t = getSetting(key)
  return !!t && crypto.timingSafeEqual(Buffer.from(hash(t)), Buffer.from(hash(token)))
}
