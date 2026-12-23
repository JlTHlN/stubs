import path from 'node:path'
import fs from 'node:fs'

const env = process.env
export const VERSION = '1.1.0'
export const PORT = Number(env.PORT || 8420)
export const HOST = env.HOST || '0.0.0.0'
export const DATA = path.resolve(env.DATA_DIR || './data')
export const MEDIA = path.resolve(env.MEDIA_DIR || '/media')
export const DEV = env.DEV === '1'
export const POSTERS = path.join(DATA, 'posters')
export const BACKUPS = path.join(DATA, 'backups')

try {
  for (const dir of [DATA, POSTERS, BACKUPS]) fs.mkdirSync(dir, { recursive: true })
  fs.accessSync(DATA, fs.constants.W_OK)
} catch (e) {
  const who = process.getuid ? `user ${process.getuid()}` : 'this user'
  console.error(`Stubs cannot write to its data folder, ${DATA} (${e.code}). Give ${who} permission to modify that folder, then start the app again.`)
  process.exit(1)
}

/** Local calendar date (honours the TZ environment variable) as YYYY-MM-DD. */
export function day(d = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
export const now = () => Date.now()
export const log = (...a) => console.log(new Date().toISOString(), ...a)
