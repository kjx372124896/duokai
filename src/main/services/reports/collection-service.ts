import { app, shell, utilityProcess, type UtilityProcess } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type {
  CollectionBatch,
  CollectionState,
  ReportDatabaseStatus,
  WorkerInput,
  WorkerMessage
} from '../../../shared/reports'
import { getDatabase, getSetting } from '../../database/database'
import { flushStoreChanges, listStores } from '../stores/store-service'
import { currentAccountId } from '../auth/context'
import { requireOnline, serverRequest } from '../auth/auth-service'
import {
  closeBackgroundStore,
  prepareBackgroundStore,
  releaseCollectionStores,
  reserveCollectionStores
} from '../chrome/chrome-service'
import { readReportCsv } from './report-files.mjs'
import { reportStoreNames } from './report-files.mjs'

let active: Promise<void> | null = null
let starting = false
let current: CollectionBatch | null = null
let worker: UtilityProcess | null = null
let initialized = false

function reportDirectory(): string {
  if (getSetting('legacy_reports_owner') === currentAccountId())
    return path.join(app.getPath('userData'), 'reports')
  return path.join(app.getPath('userData'), 'accounts', currentAccountId(), 'reports')
}

export function initializeCollections(): void {
  if (initialized) return
  const db = getDatabase()
  db.exec(`CREATE TABLE IF NOT EXISTS collection_batches (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL
  ); CREATE TABLE IF NOT EXISTS collection_accounts (store_id TEXT PRIMARY KEY, member_id TEXT NOT NULL);`)
  const columns = db.prepare('PRAGMA table_info(collection_batches)').all() as { name: string }[]
  if (!columns.some((column) => column.name === 'owner_id'))
    db.exec('ALTER TABLE collection_batches ADD COLUMN owner_id TEXT')
  const unfinished = db
    .prepare("SELECT payload FROM collection_batches WHERE status='running'")
    .all() as { payload: string }[]
  for (const row of unfinished) {
    const batch = JSON.parse(row.payload) as CollectionBatch
    batch.status = 'interrupted'
    for (const shop of batch.shops) {
      if (shop.status !== 'running') continue
      shop.status = 'failed'
      shop.stage = '上次运行中断，可继续任务'
      for (const task of shop.tasks) {
        if (task.status === 'creating' && !task.platformTaskId) {
          task.errorCode = 'REPORT_CREATION_UNCERTAIN'
          task.status = 'failed'
        }
      }
    }
    db.prepare('UPDATE collection_batches SET status=?,payload=? WHERE id=?').run(
      batch.status,
      JSON.stringify(batch),
      batch.id
    )
  }
  initialized = true
}

function save(batch: CollectionBatch): void {
  batch.updatedAt = new Date().toISOString()
  getDatabase()
    .prepare(
      `INSERT INTO collection_batches(id,created_at,status,payload,owner_id) VALUES(?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET status=excluded.status,payload=excluded.payload`
    )
    .run(batch.id, batch.createdAt, batch.status, JSON.stringify(batch), currentAccountId())
}

export function getCollectionState(): CollectionState {
  initializeCollections()
  const rows = getDatabase()
    .prepare(
      'SELECT payload FROM collection_batches WHERE owner_id=? ORDER BY created_at DESC LIMIT 30'
    )
    .all(currentAccountId()) as { payload: string }[]
  return {
    active: Boolean(active || starting),
    batches: rows.map(({ payload }) => JSON.parse(payload) as CollectionBatch)
  }
}

function safeCode(error: unknown): string {
  const code = (error as { code?: string })?.code
  return code && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'COLLECTION_FAILED'
}

function errorText(code: string): string {
  if (code.startsWith('SESSION_') || code === 'AUTH_REDIRECT' || code === 'NO_LOGIN')
    return '请手动打开该店铺，检查万相台登录及账号后重试。'
  if (code === 'REPORT_CREATION_UNCERTAIN')
    return '平台任务创建结果不明，请核对下载列表后决定是否重建。'
  if (code === 'ARTIFACT_HASH_MISMATCH') return '本地文件校验失败，请检查报表原件。'
  if (code === 'NEWER_REPORT_EXISTS') return '已有更新批次的数据，请重新采集。'
  if (code === 'COLLECTION_CANCELLED') return '任务已停止，可继续未完成部分。'
  return '处理失败，可从已保存的任务或文件检查点重试。'
}

export async function checkReportDatabase(): Promise<ReportDatabaseStatus> {
  try {
    await requireOnline()
    return { connected: true, message: '服务器已连接 · PostgreSQL 由服务端管理' }
  } catch {
    return { connected: false, message: '无法连接服务器，采集已暂停。' }
  }
}

function mergeArtifacts(remote: CollectionBatch, local?: CollectionBatch): CollectionBatch {
  for (const shop of remote.shops)
    for (const task of shop.tasks) {
      const saved = local?.shops
        .flatMap((value) => value.tasks)
        .find((value) => value.id === task.id)
      if (saved?.artifact) task.artifact = saved.artifact
      if (saved?.platformTaskId && !task.platformTaskId) {
        task.platformTaskId = saved.platformTaskId
        task.taskListDate = saved.taskListDate
        task.status = saved.artifact ? 'downloaded' : 'created'
        delete task.errorCode
      }
    }
  return remote
}
export async function synchronizeCollections(): Promise<void> {
  if (active || starting) return
  const owner = currentAccountId(),
    db = getDatabase()
  const batches = await serverRequest<CollectionBatch[]>('GET', '/api/client/batches')
  for (const batch of batches) {
    const row = db
      .prepare('SELECT payload,owner_id FROM collection_batches WHERE id=?')
      .get(batch.id) as { payload: string; owner_id: string | null } | undefined
    if (row?.owner_id && row.owner_id !== owner) throw new Error('采集记录归属冲突。')
    if (row && !row.owner_id)
      db.prepare('UPDATE collection_batches SET owner_id=? WHERE id=?').run(owner, batch.id)
    save(mergeArtifacts(batch, row ? JSON.parse(row.payload) : undefined))
  }
}
async function checkpointServer(batch: CollectionBatch): Promise<void> {
  const input = structuredClone(batch)
  for (const shop of input.shops) for (const task of shop.tasks) delete task.artifact
  await serverRequest('POST', '/api/client/batches/' + batch.id + '/checkpoint', input)
}

function validateDate(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    throw new Error('请选择有效的报表日期。')
  const date = new Date(value + 'T00:00:00Z')
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value)
    throw new Error('报表日期无效。')
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date())
  if (value >= today) throw new Error('请选择昨日或更早的完整日期。')
}

export async function startCollection(range: unknown): Promise<CollectionBatch> {
  const startDate =
    typeof range === 'string' ? range : (range as { startDate?: unknown } | null)?.startDate
  const endDate =
    typeof range === 'string' ? range : (range as { endDate?: unknown } | null)?.endDate
  validateDate(startDate)
  validateDate(endDate)
  if (startDate > endDate) throw new Error('开始日期不能晚于结束日期。')
  initializeCollections()
  const stores = listStores()
  if (!stores.length) throw new Error('请先新增店铺并登录千牛。')
  if (active || starting) throw new Error('已有采集任务正在执行。')
  starting = true
  let batch: CollectionBatch
  try {
    await requireOnline()
    await flushStoreChanges()
    batch = await serverRequest<CollectionBatch>('POST', '/api/client/batches', {
      id: randomUUID(),
      reportDate: startDate,
      startDate,
      endDate,
      storeIds: stores.map((store) => store.id)
    })
    if (
      (batch.startDate ?? batch.reportDate) !== startDate ||
      (batch.endDate ?? batch.reportDate) !== endDate
    ) {
      batch.status = 'cancelled'
      batch.stopRequested = true
      await checkpointServer(batch).catch(() => undefined)
      throw new Error('服务端尚未支持所选日期范围，请更新服务端后重试。')
    }
  } finally {
    starting = false
  }
  await begin(batch)
  return structuredClone(batch)
}

export async function retryCollection(
  id: unknown,
  recreateUncertain: unknown = false
): Promise<CollectionBatch> {
  initializeCollections()
  if (typeof id !== 'string' || typeof recreateUncertain !== 'boolean')
    throw new Error('重试参数无效。')
  if (active || starting) throw new Error('已有采集任务正在执行。')
  const row = getDatabase()
    .prepare('SELECT payload FROM collection_batches WHERE id=? AND owner_id=?')
    .get(id, currentAccountId()) as { payload: string } | undefined
  if (!row) throw new Error('采集批次不存在。')
  starting = true
  let batch: CollectionBatch
  try {
    await requireOnline()
    await flushStoreChanges()
    batch = mergeArtifacts(
      await serverRequest<CollectionBatch>('POST', '/api/client/batches/' + id + '/resume', {
        recreateUncertain
      }),
      JSON.parse(row.payload)
    )
  } finally {
    starting = false
  }
  await begin(batch)
  return structuredClone(batch)
}

async function begin(batch: CollectionBatch): Promise<void> {
  if (active || starting) throw new Error('已有采集任务正在执行。')
  starting = true
  let reserved = false
  try {
    reserveCollectionStores(
      batch.shops.filter((shop) => shop.status !== 'completed').map(({ storeId }) => storeId)
    )
    reserved = true
    mkdirSync(reportDirectory(), { recursive: true })
    save(batch)
    current = batch
    await checkpointServer(batch)
    const renewal = setInterval(() => {
      void serverRequest('POST', '/api/client/batches/' + batch.id + '/lease', {}).catch(() =>
        stopCollection()
      )
    }, 15_000)
    active = executeBatch(batch).finally(() => {
      clearInterval(renewal)
      releaseCollectionStores()
      current = null
      active = null
    })
    void active.catch(() => undefined)
  } catch (error) {
    current = null
    if (reserved) releaseCollectionStores()
    batch.status = 'interrupted'
    save(batch)
    await checkpointServer(batch).catch(() => undefined)
    throw error
  } finally {
    starting = false
  }
}

async function executeBatch(batch: CollectionBatch): Promise<void> {
  try {
    const fileNames = reportStoreNames(batch.shops)
    for (const shop of batch.shops) {
      if (batch.stopRequested) break
      if (shop.tasks.every((task) => task.status === 'imported')) {
        shop.status = 'completed'
        continue
      }
      await requireOnline()
      shop.status = 'running'
      shop.stage = '准备后台采集环境'
      save(batch)
      let opened = false
      try {
        const needsBrowser = shop.tasks.some((task) => task.status !== 'imported' && !task.artifact)
        let port: number | undefined
        if (needsBrowser) {
          opened = true
          const state = await prepareBackgroundStore(shop.storeId)
          port = state.port
        }
        if (batch.stopRequested) {
          shop.status = 'cancelled'
          shop.stage = '已停止，等待恢复'
          break
        }
        const account = getDatabase()
          .prepare('SELECT member_id FROM collection_accounts WHERE store_id=?')
          .get(shop.storeId) as { member_id: string } | undefined
        await runWorker(batch, shop.storeId, {
          batchId: batch.id,
          requestedAt: batch.createdAt,
          reportDate: batch.reportDate,
          startDate: batch.startDate ?? batch.reportDate,
          endDate: batch.endDate ?? batch.reportDate,
          shop,
          port,
          expectedMemberId: account?.member_id,
          outputDirectory: reportDirectory(),
          fileStoreName: fileNames.get(shop.storeId)
        })
        shop.status = shop.tasks.every((task) => task.status === 'imported')
          ? 'completed'
          : batch.stopRequested
            ? 'cancelled'
            : 'failed'
        shop.stage =
          shop.status === 'completed'
            ? '全部报表采集完成'
            : batch.stopRequested
              ? '已停止，等待恢复'
              : '本店采集未完成'
      } catch (error) {
        shop.status = 'failed'
        shop.stage = '本店采集失败'
        shop.message = errorText(safeCode(error)) + ' (' + safeCode(error) + ')'
      } finally {
        if (opened) {
          try {
            await closeBackgroundStore(shop.storeId)
          } catch {
            shop.status = 'failed'
            shop.message = '后台 Chrome 未能正常退出，队列已停止。'
            batch.stopRequested = true
          }
        }
        save(batch)
      }
    }
    for (const shop of batch.shops) {
      if (shop.status === 'pending') {
        shop.status = 'cancelled'
        shop.stage = '已停止，等待恢复'
      }
    }
    const completed = batch.shops.filter((shop) => shop.status === 'completed').length
    batch.status = batch.stopRequested
      ? 'cancelled'
      : completed === batch.shops.length
        ? 'completed'
        : completed
          ? 'partial'
          : 'failed'
  } catch {
    batch.status = 'interrupted'
  } finally {
    save(batch)
    await checkpointServer(batch).catch(() => undefined)
  }
}

function runWorker(batch: CollectionBatch, storeId: string, input: WorkerInput): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(path.join(__dirname, 'report-worker.js'), [], {
      stdio: 'pipe',
      serviceName: '店铺报表采集'
    })
    worker = child
    child.stdout?.resume()
    child.stderr?.resume()
    const timer = setTimeout(() => finish(new Error('采集进程超时。')), 75 * 60 * 1000)
    let finished = false
    function finish(error?: Error): void {
      if (finished) return
      finished = true
      clearTimeout(timer)
      child.kill()
      if (worker === child) worker = null
      if (error) reject(error)
      else resolve()
    }
    child.once('spawn', () => {
      child.postMessage({ type: 'run', input })
      if (batch.stopRequested) child.postMessage({ type: 'cancel' })
    })
    let messages = Promise.resolve()
    child.on('message', (message: WorkerMessage) => {
      messages = messages
        .then(async () => {
          if (finished) return
          if (message.type === 'checkpoint') {
            const shop = batch.shops.find((row) => row.storeId === storeId)!
            if (message.task) {
              const index = shop.tasks.findIndex((task) => task.id === message.task!.id)
              if (index < 0) throw new Error('采集检查点无效。')
              shop.tasks[index] = message.task
              if (message.task.errorCode)
                shop.tasks[index].message = errorText(message.task.errorCode)
            }
            if (message.stage) shop.stage = message.stage
            save(batch)
            if (message.memberId) {
              await serverRequest('POST', '/api/client/shops/' + storeId + '/identity', {
                memberId: message.memberId
              })
              getDatabase()
                .prepare(
                  'INSERT INTO collection_accounts VALUES(?,?) ON CONFLICT(store_id) DO NOTHING'
                )
                .run(storeId, message.memberId)
            }
            await checkpointServer(batch)
            child.postMessage({ type: 'ack', sequence: message.sequence })
          }
          if (message.type === 'upload') {
            const task = batch.shops
              .find((shop) => shop.storeId === storeId)
              ?.tasks.find((task) => task.id === message.task?.id)
            if (!task || !message.task?.artifact) throw new Error('上传报表检查点无效。')
            const bytes = await readReportCsv(message.task.artifact, reportDirectory())
            const result = await serverRequest(
              'POST',
              '/api/client/batches/' + batch.id + '/tasks/' + task.id + '/csv',
              bytes
            )
            child.postMessage({ type: 'ack', sequence: message.sequence, result })
          }
          if (message.type === 'done') finish()
          if (message.type === 'failure')
            finish(Object.assign(new Error('采集进程失败。'), { code: message.errorCode }))
        })
        .catch((error) => {
          batch.stopRequested = true
          save(batch)
          child.postMessage({ type: 'ack', sequence: message.sequence, errorCode: safeCode(error) })
          child.postMessage({ type: 'cancel' })
          // Give the worker time to persist its local failure checkpoint before ending it.
          setTimeout(
            () => finish(error instanceof Error ? error : new Error('检查点保存失败。')),
            1500
          ).unref()
        })
    })
    child.once('exit', () => finish(new Error('采集进程意外退出。')))
  })
}

export async function stopCollection(): Promise<void> {
  if (!current) return
  current.stopRequested = true
  save(current)
  worker?.postMessage({ type: 'cancel' })
}

export async function shutdownCollection(): Promise<void> {
  await stopCollection()
  await active
}

export function collectionActive(): boolean {
  return Boolean(active || starting)
}

export async function openReportDirectory(): Promise<void> {
  mkdirSync(reportDirectory(), { recursive: true })
  const error = await shell.openPath(reportDirectory())
  if (error) throw new Error('无法打开报表目录。')
}
