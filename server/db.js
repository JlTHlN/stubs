import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BACKUPS, DATA } from './config.js'

export const DB_FILE = path.join(DATA, 'library.db')
export const db = new DatabaseSync(DB_FILE)

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA cache_size = -32000;
  PRAGMA mmap_size = 268435456;
  PRAGMA temp_store = MEMORY;
`)

const MIGRATIONS = [
  `
  CREATE TABLE items (
    id            INTEGER PRIMARY KEY,
    type          TEXT NOT NULL CHECK (type IN ('movie','show','game')),
    title         TEXT NOT NULL,
    sort_title    TEXT NOT NULL,
    original      TEXT,
    year          INTEGER,
    release_date  TEXT,
    end_date      TEXT,
    runtime       INTEGER,
    overview      TEXT,
    genres        TEXT NOT NULL DEFAULT '[]',
    creators      TEXT NOT NULL DEFAULT '[]',
    cast_list     TEXT NOT NULL DEFAULT '[]',
    platforms     TEXT NOT NULL DEFAULT '[]',
    studio        TEXT,
    state         TEXT,
    ext_rating    INTEGER,
    poster        TEXT,
    backdrop      TEXT,
    status        TEXT NOT NULL DEFAULT 'planned'
                  CHECK (status IN ('planned','active','done','paused','dropped')),
    rating        INTEGER CHECK (rating BETWEEN 5 AND 100),
    favorite      INTEGER NOT NULL DEFAULT 0,
    review        TEXT,
    platform      TEXT,
    owned_path    TEXT,
    started_at    TEXT,
    finished_at   TEXT,
    ep_total      INTEGER NOT NULL DEFAULT 0,
    ep_aired      INTEGER NOT NULL DEFAULT 0,
    ep_watched    INTEGER NOT NULL DEFAULT 0,
    next_ep       INTEGER,
    imdb          TEXT,
    tvmaze        INTEGER,
    tvdb          INTEGER,
    tmdb          INTEGER,
    steam         INTEGER,
    wikidata      TEXT,
    locked        TEXT NOT NULL DEFAULT '[]',
    added_at      INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    refreshed_at  INTEGER,
    refresh_fails INTEGER NOT NULL DEFAULT 0,
    deleted_at    INTEGER
  ) STRICT;
  CREATE INDEX items_imdb     ON items(imdb)     WHERE imdb IS NOT NULL;
  CREATE INDEX items_tvmaze   ON items(tvmaze)   WHERE tvmaze IS NOT NULL;
  CREATE INDEX items_steam    ON items(steam)    WHERE steam IS NOT NULL;
  CREATE INDEX items_wikidata ON items(wikidata) WHERE wikidata IS NOT NULL;
  CREATE INDEX items_title    ON items(type, sort_title COLLATE NOCASE);
  CREATE INDEX items_refresh  ON items(refreshed_at);

  CREATE TABLE episodes (
    id         INTEGER PRIMARY KEY,
    item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    season     INTEGER NOT NULL,
    number     INTEGER NOT NULL,
    title      TEXT,
    airdate    TEXT,
    runtime    INTEGER,
    overview   TEXT,
    watched    INTEGER NOT NULL DEFAULT 0,
    watched_on TEXT,
    rating     INTEGER,
    UNIQUE (item_id, season, number)
  ) STRICT;
  CREATE INDEX episodes_air ON episodes(airdate);

  CREATE TABLE logs (
    id         INTEGER PRIMARY KEY,
    item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    episode_id INTEGER REFERENCES episodes(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('watch','episode','session','finish')),
    day        TEXT,
    minutes    INTEGER,
    rating     INTEGER,
    note       TEXT,
    source     TEXT,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX logs_day     ON logs(day DESC, id DESC);
  CREATE INDEX logs_item    ON logs(item_id, day DESC);
  CREATE INDEX logs_episode ON logs(episode_id) WHERE episode_id IS NOT NULL;

  CREATE TABLE item_tags (
    item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    tag     TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (item_id, tag)
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE lists (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE list_items (
    list_id  INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    item_id  INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (list_id, item_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX list_items_item ON list_items(item_id);

  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
  CREATE TABLE sessions (token TEXT PRIMARY KEY, expires INTEGER NOT NULL, agent TEXT) STRICT, WITHOUT ROWID;
  `,
  `
  CREATE INDEX items_owned ON items(owned_path) WHERE owned_path IS NOT NULL;
  CREATE TABLE dismissed (key TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT, WITHOUT ROWID;
  `,
]

const version = db.prepare('PRAGMA user_version').get().user_version
// An update that changes the database first keeps a copy of it as it was.
if (version > 0 && version < MIGRATIONS.length) {
  const copy = path.join(BACKUPS, `before-update-${version}.db`)
  fs.rmSync(copy, { force: true })
  db.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`)
}
for (let v = version; v < MIGRATIONS.length; v++) {
  db.exec('BEGIN')
  try {
    db.exec(MIGRATIONS[v])
    db.exec(`PRAGMA user_version = ${v + 1}`)
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

const cache = new Map()
/** Prepared statement, compiled once per distinct SQL string. */
export function q(sql) {
  let s = cache.get(sql)
  if (!s) cache.set(sql, (s = db.prepare(sql)))
  return s
}

let depth = 0
/** Run fn in a transaction. Nested calls become savepoints. */
export function tx(fn) {
  const name = `sp${depth}`
  db.exec(depth ? `SAVEPOINT ${name}` : 'BEGIN IMMEDIATE')
  depth++
  try {
    const out = fn()
    depth--
    db.exec(depth ? `RELEASE ${name}` : 'COMMIT')
    return out
  } catch (e) {
    depth--
    db.exec(depth ? `ROLLBACK TO ${name}; RELEASE ${name}` : 'ROLLBACK')
    throw e
  }
}

export const DEFAULTS = {
  online: true,
  sources: { tvmaze: true, cinemeta: true, wikipedia: true, steam: true },
  autoCatalog: false,
  episodeVotes: 500,
  mediaFolders: [],
  scanDaily: true,
  backupsKept: 14,
  theme: 'auto',
  contact: null,
  password: null,
  hookToken: null,
  hookUser: null,
  feedToken: null,
  notify: { kind: 'ntfy', url: null, hour: 9 },
  goals: {},
  views: [],
}

export function getSetting(key) {
  const row = q('SELECT value FROM settings WHERE key = ?').get(key)
  return row ? JSON.parse(row.value) : DEFAULTS[key]
}
export function setSetting(key, value) {
  q('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value))
}

export function closeDb() {
  try {
    db.exec('PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE)')
    db.close()
  } catch {}
}
