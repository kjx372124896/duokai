import Database from 'better-sqlite3'
import { app } from 'electron'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { LaunchHistoryEntry } from '../../shared/types'
import { DEFAULT_START_URL, STORE_PLATFORM } from '../../shared/constants'
import { currentAccountId } from '../services/auth/context'

let database: Database.Database | null = null

export function initDatabase(): Database.Database {
  if (database) return database
  const dataDirectory = app.getPath('userData')
  mkdirSync(dataDirectory, { recursive: true })
  database = new Database(join(dataDirectory, 'shop-multi-open.sqlite'))
  database.pragma('journal_mode = WAL')
  database.pragma('foreign_keys = ON')
  database.exec(
    'CREATE TABLE IF NOT EXISTS stores (' +
      'id TEXT PRIMARY KEY, store_name TEXT NOT NULL, platform TEXT NOT NULL, ' +
      'shop_identifier TEXT, profile_path TEXT NOT NULL UNIQUE, profile_path_mode TEXT NOT NULL, ' +
      "start_url TEXT NOT NULL, remark TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL" +
      ');' +
      'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS launch_history (' +
      'id INTEGER PRIMARY KEY AUTOINCREMENT, store_id TEXT NOT NULL, action TEXT NOT NULL, ' +
      "status TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL" +
      ');'
  )
  const db = database
  for (const table of ['stores', 'launch_history']) {
    const columns = db.prepare('PRAGMA table_info(' + table + ')').all() as { name: string }[]
    if (!columns.some((column) => column.name === 'owner_id'))
      db.exec('ALTER TABLE ' + table + ' ADD COLUMN owner_id TEXT')
  }
  const storeColumns = db.prepare('PRAGMA table_info(stores)').all() as { name: string }[]
  if (!storeColumns.some((column) => column.name === 'archived'))
    db.exec('ALTER TABLE stores ADD COLUMN archived INTEGER NOT NULL DEFAULT 0')
  db.exec(
    'CREATE TABLE IF NOT EXISTS store_outbox (owner_id TEXT NOT NULL,store_id TEXT NOT NULL,operation TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(owner_id,store_id))'
  )
  db.transaction(() => {
    db.prepare('UPDATE stores SET platform = ? WHERE platform != ?').run(
      STORE_PLATFORM,
      STORE_PLATFORM
    )
    db.prepare(
      "UPDATE stores SET start_url = ? WHERE TRIM(start_url) IN ('', 'https://www.taobao.com/', 'https://www.taobao.com')"
    ).run(DEFAULT_START_URL)
    db.prepare(
      "UPDATE settings SET value = ? WHERE key = 'default_start_url' AND TRIM(value) IN ('', 'https://www.taobao.com/', 'https://www.taobao.com')"
    ).run(DEFAULT_START_URL)
  })()
  return database
}

export function getDatabase(): Database.Database {
  return database || initDatabase()
}

export function getSetting(key: string): string | null {
  const row = getDatabase().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    { value: string } | undefined
  return row?.value ?? null
}

export function setSetting(key: string, value: string): void {
  getDatabase()
    .prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    )
    .run(key, value)
}

export function writeLaunchHistory(storeId: string, action: string, status: string): void {
  getDatabase()
    .prepare(
      'INSERT INTO launch_history (store_id, action, status, created_at, owner_id) VALUES (?, ?, ?, ?, ?)'
    )
    .run(storeId, action, status, new Date().toISOString(), currentAccountId())
}

export function listLaunchHistory(): LaunchHistoryEntry[] {
  return getDatabase()
    .prepare(
      `
      SELECT history.id, history.store_id AS storeId, stores.store_name AS storeName,
             history.action, history.status, history.created_at AS createdAt
      FROM launch_history AS history
      LEFT JOIN stores ON stores.id = history.store_id
      WHERE history.owner_id = ?
      ORDER BY history.id DESC
      LIMIT 100
    `
    )
    .all(currentAccountId()) as LaunchHistoryEntry[]
}
