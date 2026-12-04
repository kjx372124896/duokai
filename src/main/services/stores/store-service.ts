import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs'
import path from 'node:path'
import type { StoreInput, StoreRecord, StoreUpdateInput } from '../../../shared/types'
import { STORE_PLATFORM } from '../../../shared/constants'
import { profileFolderName } from '../../../shared/profile-folder'
import { getDatabase, getSetting, setSetting } from '../../database/database'
import {
  assertDirectoryEmptyOrMissing,
  assertProfilePathAvailable,
  findProfilePathConflict
} from '../profiles/path-validation'
import { getDefaultProfileRoot, getSettings } from '../settings/settings-service'
import { currentAccountId } from '../auth/context'
import { serverRequest } from '../auth/auth-service'

type StoreRow = {
  id: string
  store_name: string
  platform: string
  shop_identifier: string | null
  profile_path: string
  profile_path_mode: 'default' | 'custom'
  start_url: string
  remark: string
  created_at: string
  updated_at: string
}

function toStore(row: StoreRow): StoreRecord {
  return {
    id: row.id,
    storeName: row.store_name,
    platform: row.platform,
    shopIdentifier: row.shop_identifier,
    profilePath: row.profile_path,
    profilePathMode: row.profile_path_mode,
    startUrl: row.start_url,
    remark: row.remark,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function defaultProfilePath(storeName: string, id: string): string {
  const folder = profileFolderName(storeName)
  const preferred = path.join(getDefaultProfileRoot(), folder)
  const candidate =
    existsSync(preferred) || findProfilePathConflict(preferred) !== undefined
      ? path.join(getDefaultProfileRoot(), folder + '_' + id.slice(0, 8))
      : preferred
  assertProfilePathAvailable(candidate)
  assertDirectoryEmptyOrMissing(candidate)
  return candidate
}

export function listStores(): StoreRecord[] {
  const rows = getDatabase()
    .prepare('SELECT * FROM stores WHERE owner_id=? AND archived=0 ORDER BY created_at DESC')
    .all(currentAccountId()) as StoreRow[]
  return rows.map(toStore)
}

export function getStore(id: string): StoreRecord {
  const row = getDatabase()
    .prepare('SELECT * FROM stores WHERE id = ? AND owner_id=? AND archived=0')
    .get(id, currentAccountId()) as StoreRow | undefined
  if (!row) throw new Error('店铺不存在或已被删除。')
  return toStore(row)
}

export function createStore(input: StoreInput): StoreRecord {
  const storeName = input.storeName.trim()
  if (!storeName) throw new Error('请填写店铺名称。')
  const id = randomUUID()
  const profilePathMode = input.profilePathMode
  let profilePath: string
  let createdDirectory = false

  if (profilePathMode === 'custom') {
    if (!input.customProfilePath?.trim()) throw new Error('请选择自定义 Profile 目录。')
    profilePath = path.resolve(input.customProfilePath.trim())
    if (!path.isAbsolute(profilePath)) throw new Error('自定义 Profile 目录必须是绝对路径。')
    if (path.resolve(getDefaultProfileRoot()).toLowerCase() === profilePath.toLowerCase()) {
      throw new Error('不能将全局默认根目录本身作为单个店铺的 Profile 目录。')
    }
  } else {
    profilePath = defaultProfilePath(storeName, id)
    mkdirSync(getDefaultProfileRoot(), { recursive: true })
  }

  assertProfilePathAvailable(profilePath)
  const existedEmpty = assertDirectoryEmptyOrMissing(profilePath)
  if (!existedEmpty) {
    mkdirSync(profilePath, { recursive: true })
    createdDirectory = true
  }

  const now = new Date().toISOString()
  try {
    getDatabase().transaction(() => {
      getDatabase()
        .prepare(
          'INSERT INTO stores (id, store_name, platform, shop_identifier, profile_path, profile_path_mode, start_url, remark, created_at, updated_at,owner_id) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          id,
          storeName,
          STORE_PLATFORM,
          input.shopIdentifier?.trim() || null,
          profilePath,
          profilePathMode,
          input.startUrl?.trim() || getSettings().defaultStartUrl,
          input.remark?.trim() || '',
          now,
          now,
          currentAccountId()
        )
      enqueueStore(id)
    })()
  } catch (error) {
    if (createdDirectory && existsSync(profilePath) && readdirSync(profilePath).length === 0)
      rmdirSync(profilePath)
    throw error
  }
  return getStore(id)
}

export function updateStore(id: string, input: StoreUpdateInput): StoreRecord {
  getStore(id)
  if (!input.storeName.trim()) throw new Error('店铺名称不能为空。')
  const result = getDatabase().transaction(() => {
    const result = getDatabase()
      .prepare(
        'UPDATE stores SET store_name = ?, platform = ?, shop_identifier = ?, start_url = ?, remark = ?, updated_at = ? WHERE id = ?'
      )
      .run(
        input.storeName.trim(),
        STORE_PLATFORM,
        input.shopIdentifier?.trim() || null,
        input.startUrl.trim() || getSettings().defaultStartUrl,
        input.remark.trim(),
        new Date().toISOString(),
        id
      )
    if (result.changes === 0) throw new Error('店铺不存在或已被删除。')
    enqueueStore(id)
    return result
  })()
  if (!result.changes) throw new Error('店铺保存失败。')
  return getStore(id)
}

export function deleteStoreRecord(id: string): { deleted: boolean; profileRetained: boolean } {
  getStore(id)
  const result = getDatabase().transaction(() => {
    getDatabase()
      .prepare(
        "INSERT INTO store_outbox VALUES(?,?,'delete','{}') ON CONFLICT(owner_id,store_id) DO UPDATE SET operation='delete',payload='{}'"
      )
      .run(currentAccountId(), id)
    return getDatabase()
      .prepare('UPDATE stores SET archived=1 WHERE id=? AND owner_id=?')
      .run(id, currentAccountId())
  })()
  if (result.changes === 0) throw new Error('店铺不存在或已被删除。')
  return { deleted: true, profileRetained: true }
}

function publicStore(store: StoreRecord): Record<string, unknown> {
  return {
    storeName: store.storeName,
    shopIdentifier: store.shopIdentifier,
    startUrl: store.startUrl,
    remark: store.remark
  }
}
function enqueueStore(id: string): void {
  getDatabase()
    .prepare(
      "INSERT INTO store_outbox VALUES(?,?,'upsert',?) ON CONFLICT(owner_id,store_id) DO UPDATE SET operation='upsert',payload=excluded.payload"
    )
    .run(currentAccountId(), id, JSON.stringify(publicStore(getStore(id))))
}
export async function flushStoreChanges(): Promise<void> {
  const owner = currentAccountId()
  const pending = getDatabase()
    .prepare('SELECT * FROM store_outbox WHERE owner_id=?')
    .all(owner) as { store_id: string; operation: string; payload: string }[]
  for (const row of pending) {
    await serverRequest(
      row.operation === 'delete' ? 'DELETE' : 'PUT',
      '/api/client/shops/' + row.store_id,
      row.operation === 'delete' ? undefined : JSON.parse(row.payload)
    )
    getDatabase()
      .prepare(
        'DELETE FROM store_outbox WHERE owner_id=? AND store_id=? AND operation=? AND payload=?'
      )
      .run(owner, row.store_id, row.operation, row.payload)
  }
}
export async function synchronizeStores(): Promise<void> {
  const owner = currentAccountId(),
    db = getDatabase()
  await flushStoreChanges()
  const remote = await serverRequest<
    (Omit<StoreRecord, 'profilePath' | 'profilePathMode'> & { platformMemberId?: string })[]
  >('GET', '/api/client/shops')
  for (const shop of remote) {
    const local = db.prepare('SELECT * FROM stores WHERE id=?').get(shop.id) as
      (StoreRow & { owner_id: string | null }) | undefined
    if (local?.owner_id && local.owner_id !== owner)
      throw new Error('本地店铺归属冲突，请检查数据迁移。')
    if (local && !local.owner_id) {
      if (!getSetting('legacy_reports_owner')) setSetting('legacy_reports_owner', owner)
      db.prepare('UPDATE stores SET owner_id=?,archived=0 WHERE id=?').run(owner, shop.id)
      enqueueStore(shop.id)
    } else {
      const profile = local?.profile_path || defaultProfilePath(shop.storeName, shop.id)
      db.prepare(
        'INSERT INTO stores(id,store_name,platform,shop_identifier,profile_path,profile_path_mode,start_url,remark,created_at,updated_at,owner_id,archived) VALUES(?,?,?,?,?,?,?,?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET store_name=excluded.store_name,shop_identifier=excluded.shop_identifier,start_url=excluded.start_url,remark=excluded.remark,updated_at=excluded.updated_at,archived=0'
      ).run(
        shop.id,
        shop.storeName,
        STORE_PLATFORM,
        shop.shopIdentifier,
        profile,
        local?.profile_path_mode || 'default',
        shop.startUrl,
        shop.remark,
        shop.createdAt,
        shop.updatedAt,
        owner
      )
    }
    if (shop.platformMemberId)
      db.prepare(
        'INSERT INTO collection_accounts VALUES(?,?) ON CONFLICT(store_id) DO UPDATE SET member_id=excluded.member_id'
      ).run(shop.id, shop.platformMemberId)
    else {
      const known = db
        .prepare('SELECT member_id FROM collection_accounts WHERE store_id=?')
        .get(shop.id) as { member_id: string } | undefined
      if (known)
        await serverRequest('POST', '/api/client/shops/' + shop.id + '/identity', {
          memberId: known.member_id
        })
    }
    db.prepare('UPDATE launch_history SET owner_id=? WHERE store_id=? AND owner_id IS NULL').run(
      owner,
      shop.id
    )
  }
  const owned = db.prepare('SELECT id FROM stores WHERE owner_id=? AND archived=0').all(owner) as {
    id: string
  }[]
  for (const local of owned)
    if (!remote.some((shop) => shop.id === local.id))
      db.prepare('UPDATE stores SET archived=1 WHERE id=? AND owner_id=?').run(local.id, owner)
  await flushStoreChanges()
}
