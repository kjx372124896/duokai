import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { readFile, mkdir, writeFile, unlink } from 'node:fs/promises'
import { fail, hash, text, uuid } from './crypto.mjs'
import { transaction } from './database.mjs'
import { guardClient } from './auth.mjs'
import { replaceReport } from './report-repository.mjs'
import { businessReportTables, businessTable } from './business-reports.mjs'
import { publishReportCsv, reportFileName, reportStoreNames } from './files.mjs'

const startUrl = 'https://myseller.taobao.com/'
const taskStates = new Set([
  'pending',
  'creating',
  'created',
  'downloaded',
  'imported',
  'failed',
  'cancelled'
])
const shopStates = new Set(['pending', 'running', 'completed', 'failed', 'cancelled'])
const batchStates = new Set([
  'running',
  'completed',
  'partial',
  'failed',
  'cancelled',
  'interrupted'
])
function shopView(row) {
  return {
    id: row.id,
    storeName: row.store_name,
    platform: 'qianniu',
    shopIdentifier: row.shop_identifier,
    startUrl: row.start_url,
    remark: row.remark,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    platformMemberId: row.member_id || null
  }
}
export async function listShops(pool, ctx) {
  return (
    await pool.query(
      'SELECT s.*,a."平台会员编号" FROM server_app."店铺" s LEFT JOIN server_app."店铺平台账号" a ON a."关联店铺编号"=s."编号" WHERE s."账号编号"=$1 AND NOT s."已归档" ORDER BY s."创建时间" DESC,s."编号"',
      [ctx.accountId]
    )
  ).rows.map(shopView)
}
export async function saveShop(pool, ctx, id, input) {
  uuid(id)
  const name = text(input.storeName, 200)
  const url = text(input.startUrl || startUrl, 2048)
  try {
    if (!['http:', 'https:'].includes(new URL(url).protocol)) fail('INVALID_URL')
  } catch {
    fail('INVALID_URL')
  }
  return transaction(pool, async (db) => {
    await guardClient(db, ctx)
    const existing = (
      await db.query('SELECT "账号编号" FROM server_app."店铺" WHERE "编号"=$1 FOR UPDATE', [id])
    ).rows[0]
    if (existing && existing.account_id !== ctx.accountId) fail('STORE_NOT_FOUND', 404)
    const row = (
      await db.query(
        'INSERT INTO server_app."店铺"("编号","账号编号","店铺名称","平台店铺标识","启动网址","备注") VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT("编号") DO UPDATE SET "店铺名称"=excluded."店铺名称","平台店铺标识"=excluded."平台店铺标识","启动网址"=excluded."启动网址","备注"=excluded."备注","已归档"=false,"更新时间"=now() WHERE server_app."店铺"."账号编号"=excluded."账号编号" RETURNING *',
        [
          id,
          ctx.accountId,
          name,
          text(input.shopIdentifier || '', 200, true) || null,
          url,
          text(input.remark || '', 2000, true)
        ]
      )
    ).rows[0]
    if (!row) fail('STORE_NOT_FOUND', 404)
    return shopView(row)
  })
}
export async function archiveShop(pool, ctx, id) {
  return transaction(pool, async (db) => {
    await guardClient(db, ctx)
    await db.query(
      'UPDATE server_app."店铺" SET "已归档"=true,"更新时间"=now() WHERE "编号"=$1 AND "账号编号"=$2',
      [uuid(id), ctx.accountId]
    )
    return { deleted: true }
  })
}
export async function bindShopIdentity(pool, ctx, id, input) {
  const memberId = text(input.memberId, 30)
  if (!/^[1-9]\d{0,19}$/.test(memberId)) fail('INVALID_MEMBER_ID')
  return transaction(pool, async (db) => {
    await guardClient(db, ctx)
    if (
      !(
        await db.query(
          'SELECT 1 FROM server_app."店铺" WHERE "编号"=$1 AND "账号编号"=$2 AND NOT "已归档" FOR UPDATE',
          [uuid(id), ctx.accountId]
        )
      ).rowCount
    )
      fail('STORE_NOT_FOUND', 404)
    const old = (
      await db.query(
        'SELECT "平台会员编号" FROM server_app."店铺平台账号" WHERE "关联店铺编号"=$1',
        [id]
      )
    ).rows[0]
    if (old && old.member_id !== memberId) fail('SESSION_IDENTITY_MISMATCH', 409)
    await db.query('INSERT INTO server_app."店铺平台账号" VALUES($1,$2) ON CONFLICT DO NOTHING', [
      id,
      memberId
    ])
    return { verified: true }
  })
}
function reportDate(value, historical = true) {
  const date = text(value, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail('INVALID_REPORT_DATE')
  const parsed = new Date(date + 'T00:00:00Z')
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date)
    fail('INVALID_REPORT_DATE')
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date())
  if (date > today || (historical && date === today)) fail('INVALID_REPORT_DATE')
  return date
}
async function expireBatches(db, accountId) {
  await db.query(
    'UPDATE server_app."采集批次" SET "状态"=\'interrupted\',"任务内容"=jsonb_set("任务内容",\'{status}\',\'"interrupted"\'::jsonb) WHERE "账号编号"=$1 AND "状态"=\'running\' AND "租约到期时间"<now()',
    [accountId]
  )
}
export async function listBatches(pool, ctx) {
  await expireBatches(pool, ctx.accountId)
  return (
    await pool.query(
      'SELECT "任务内容" FROM server_app."采集批次" WHERE "账号编号"=$1 ORDER BY "创建时间" DESC LIMIT 100',
      [ctx.accountId]
    )
  ).rows.map((row) => row.payload)
}
export async function createBatch(pool, ctx, input) {
  const date = reportDate(input.startDate ?? input.reportDate)
  const endDate = reportDate(input.endDate ?? input.reportDate)
  if (date > endDate || (input.reportDate !== undefined && input.reportDate !== date))
    fail('INVALID_REPORT_DATE')
  const id = uuid(input.id || randomUUID())
  if (!Array.isArray(input.storeIds) || !input.storeIds.length || input.storeIds.length > 500)
    fail('INVALID_STORES')
  const ids = [...new Set(input.storeIds.map(uuid))]
  return transaction(pool, async (db) => {
    await db.query('SELECT "编号" FROM server_app."账号" WHERE "编号"=$1 FOR UPDATE', [
      ctx.accountId
    ])
    await guardClient(db, ctx)
    const old = (
      await db.query(
        'SELECT "任务内容" FROM server_app."采集批次" WHERE "编号"=$1 AND "账号编号"=$2',
        [id, ctx.accountId]
      )
    ).rows[0]
    if (old) {
      if (
        (old.payload.startDate ?? old.payload.reportDate) !== date ||
        (old.payload.endDate ?? old.payload.reportDate) !== endDate ||
        JSON.stringify(old.payload.shops.map((shop) => shop.storeId)) !== JSON.stringify(ids)
      )
        fail('BATCH_CONFIG_MISMATCH', 409)
      return old.payload
    }
    await expireBatches(db, ctx.accountId)
    if (
      (
        await db.query(
          'SELECT 1 FROM server_app."采集批次" WHERE "账号编号"=$1 AND "状态"=\'running\'',
          [ctx.accountId]
        )
      ).rowCount
    )
      fail('BATCH_ACTIVE', 409)
    const shops = (
      await db.query(
        'SELECT * FROM server_app."店铺" WHERE "账号编号"=$1 AND "编号"=ANY($2::uuid[]) AND NOT "已归档" FOR SHARE',
        [ctx.accountId, ids]
      )
    ).rows
    if (shops.length !== ids.length) fail('STORE_NOT_FOUND', 404)
    const now = new Date().toISOString()
    const batch = {
      id,
      reportDate: date,
      startDate: date,
      endDate,
      createdAt: now,
      updatedAt: now,
      status: 'running',
      stopRequested: false,
      shops: ids.map((storeId) => ({
        storeId,
        storeName: shops.find((shop) => shop.id === storeId).store_name,
        status: 'pending',
        stage: '等待执行',
        tasks: ['product', 'content', 'site_cost_ratio'].map((reportType) => ({
          id: randomUUID(),
          reportType,
          status: 'pending',
          attempt: 1
        }))
      }))
    }
    await db.query(
      "INSERT INTO server_app.\"采集批次\" VALUES($1,$2,$3,'running',$4::jsonb,now()+interval '60 seconds',$5,now())",
      [id, ctx.accountId, ctx.deviceId, JSON.stringify(batch), now]
    )
    return batch
  })
}
async function ownedBatch(db, ctx, id, active = false) {
  const row = (
    await db.query(
      'SELECT * FROM server_app."采集批次" WHERE "编号"=$1 AND "账号编号"=$2 FOR UPDATE',
      [uuid(id), ctx.accountId]
    )
  ).rows[0]
  if (!row) fail('BATCH_NOT_FOUND', 404)
  if (
    active &&
    (row.status !== 'running' ||
      row.device_id !== ctx.deviceId ||
      new Date(row.lease_until).getTime() < Date.now())
  )
    fail('BATCH_LEASE_EXPIRED', 409)
  return row
}
export async function resumeBatch(pool, ctx, id, input) {
  return transaction(pool, async (db) => {
    await db.query('SELECT "编号" FROM server_app."账号" WHERE "编号"=$1 FOR UPDATE', [
      ctx.accountId
    ])
    await guardClient(db, ctx)
    await expireBatches(db, ctx.accountId)
    if (
      (
        await db.query(
          'SELECT 1 FROM server_app."采集批次" WHERE "账号编号"=$1 AND "状态"=\'running\' AND "编号"<>$2',
          [ctx.accountId, uuid(id)]
        )
      ).rowCount
    )
      fail('BATCH_ACTIVE', 409)
    const row = await ownedBatch(db, ctx, id)
    if (row.status === 'completed') fail('BATCH_COMPLETED', 409)
    const batch = row.payload
    batch.status = 'running'
    batch.stopRequested = false
    for (const shop of batch.shops) {
      if (shop.tasks.every((task) => task.status === 'imported')) {
        shop.status = 'completed'
        continue
      }
      shop.status = 'pending'
      shop.stage = '等待恢复'
      delete shop.message
      for (const task of shop.tasks)
        if (
          (task.errorCode === 'REPORT_CREATION_UNCERTAIN' || task.status === 'creating') &&
          !task.platformTaskId
        ) {
          if (input.recreateUncertain === true) {
            task.id = randomUUID()
            task.attempt++
            task.status = 'pending'
            delete task.errorCode
            delete task.message
          } else {
            task.status = 'failed'
            task.errorCode = 'REPORT_CREATION_UNCERTAIN'
            task.message = '平台创建结果需要核对。'
          }
        }
    }
    await db.query(
      'UPDATE server_app."采集批次" SET "设备编号"=$2,"状态"=\'running\',"任务内容"=$3::jsonb,"租约到期时间"=now()+interval \'60 seconds\',"更新时间"=now() WHERE "编号"=$1',
      [id, ctx.deviceId, JSON.stringify(batch)]
    )
    return batch
  })
}
export async function renewBatch(pool, ctx, id) {
  return transaction(pool, async (db) => {
    await guardClient(db, ctx)
    await ownedBatch(db, ctx, id, true)
    await db.query(
      'UPDATE server_app."采集批次" SET "租约到期时间"=now()+interval \'60 seconds\' WHERE "编号"=$1',
      [id]
    )
    return { renewed: true }
  })
}
export async function updateBatch(pool, ctx, id, input) {
  return transaction(pool, async (db) => {
    await guardClient(db, ctx)
    const row = await ownedBatch(db, ctx, id, true)
    const batch = row.payload
    if (
      !Array.isArray(input.shops) ||
      input.shops.length !== batch.shops.length ||
      input.reportDate !== batch.reportDate ||
      (input.startDate ?? input.reportDate) !== (batch.startDate ?? batch.reportDate) ||
      (input.endDate ?? input.reportDate) !== (batch.endDate ?? batch.reportDate) ||
      !batchStates.has(input.status)
    )
      fail('BATCH_CONFIG_MISMATCH', 409)
    const imported = (
      await db.query(
        'SELECT "编号","行数" FROM shop_reports."报表导入" WHERE "批次编号"=$1 AND "账号编号"=$2',
        [id, ctx.accountId]
      )
    ).rows
    for (const shop of batch.shops) {
      const incoming = input.shops.find((value) => value.storeId === shop.storeId)
      if (
        !incoming ||
        !shopStates.has(incoming.status) ||
        !Array.isArray(incoming.tasks) ||
        incoming.tasks.length !== shop.tasks.length
      )
        fail('INVALID_CHECKPOINT')
      shop.status = incoming.status
      shop.stage = text(incoming.stage || '等待执行', 200)
      shop.message = text(incoming.message || '', 500, true) || undefined
      for (const task of shop.tasks) {
        const value = incoming.tasks.find(
          (item) => item.id === task.id && item.reportType === task.reportType
        )
        if (!value || !taskStates.has(value.status)) fail('INVALID_CHECKPOINT')
        if (value.platformTaskId) {
          const platformId = text(value.platformTaskId, 80)
          if (
            !/^[A-Za-z0-9_-]+$/.test(platformId) ||
            (task.platformTaskId && task.platformTaskId !== platformId)
          )
            fail('TASK_ID_CONFLICT', 409)
          task.platformTaskId = platformId
        }
        if (value.taskListDate) task.taskListDate = reportDate(value.taskListDate, false)
        const saved = imported.find((item) => item.id === task.id)
        if (value.status === 'imported' && !saved) fail('REPORT_NOT_IMPORTED', 409)
        task.status = saved ? 'imported' : value.status
        if (saved) task.rowCount = saved.row_count
        task.errorCode =
          typeof value.errorCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(value.errorCode)
            ? value.errorCode
            : undefined
        task.message = text(value.message || '', 500, true) || undefined
      }
      if (shop.status === 'completed' && !shop.tasks.every((task) => task.status === 'imported'))
        fail('REPORT_NOT_IMPORTED', 409)
    }
    batch.status = input.status
    batch.stopRequested = Boolean(input.stopRequested)
    batch.updatedAt = new Date().toISOString()
    if (
      batch.status === 'completed' &&
      !batch.shops.every((shop) => shop.tasks.every((task) => task.status === 'imported'))
    )
      fail('REPORT_NOT_IMPORTED', 409)
    await db.query(
      'UPDATE server_app."采集批次" SET "状态"=$2,"任务内容"=$3::jsonb,"租约到期时间"=CASE WHEN $2=\'running\' THEN now()+interval \'60 seconds\' ELSE NULL END,"更新时间"=now() WHERE "编号"=$1',
      [id, batch.status, JSON.stringify(batch)]
    )
    return batch
  })
}
export async function uploadReport(pool, ctx, batchId, taskId, bytes, storageRoot) {
  const row = (
    await pool.query('SELECT * FROM server_app."采集批次" WHERE "编号"=$1 AND "账号编号"=$2', [
      uuid(batchId),
      ctx.accountId
    ])
  ).rows[0]
  if (!row) fail('BATCH_NOT_FOUND', 404)
  const batch = row.payload
  const shop = batch.shops.find((value) => value.tasks.some((task) => task.id === uuid(taskId)))
  const task = shop?.tasks.find((value) => value.id === taskId)
  if (!task) fail('TASK_NOT_FOUND', 404)
  const names = reportStoreNames(batch.shops)
  const fileName = reportFileName(
    names.get(shop.storeId),
    batch.startDate ?? batch.reportDate,
    task.reportType,
    batch.endDate ?? batch.reportDate
  )
  const directory = path.join(storageRoot, 'reports', ctx.accountId)
  const stage = path.join(storageRoot, 'uploads')
  await mkdir(stage, { recursive: true })
  const staged = path.join(stage, randomUUID() + '.csv')
  await writeFile(staged, bytes, { flag: 'wx' })
  try {
    const files = [
      {
        kind: 'csv',
        path: ctx.accountId + '/' + fileName,
        sha256: hash(bytes),
        bytes: bytes.length
      }
    ]
    const config = {
      reportType: task.reportType,
      startDate: batch.startDate ?? batch.reportDate,
      endDate: batch.endDate ?? batch.reportDate,
      splitType: 'day',
      unifyType: task.reportType === 'site_cost_ratio' ? 'real_whole_site' : 'zhai',
      effectEqual: 15,
      fieldType: 'all',
      queryDomains:
        task.reportType === 'site_cost_ratio'
          ? ['promotion', 'date']
          : ['promotion', 'campaign', 'date']
    }
    const result = await replaceReport(pool, {
      taskId,
      batchId,
      storeId: shop.storeId,
      storeName: shop.storeName,
      reportType: task.reportType,
      reportDate: batch.reportDate,
      requestedAt: batch.createdAt,
      csvBuffer: bytes,
      files,
      config,
      accountId: ctx.accountId,
      onCurrent: () => publishReportCsv(directory, fileName, bytes),
      authorize: async (db) => {
        await guardClient(db, ctx)
        const lease = (
          await db.query(
            'SELECT 1 FROM server_app."采集批次" WHERE "编号"=$1 AND "账号编号"=$2 AND "设备编号"=$3 AND "状态"=\'running\' AND "租约到期时间">now() FOR SHARE',
            [batchId, ctx.accountId, ctx.deviceId]
          )
        ).rowCount
        if (!lease) fail('BATCH_LEASE_EXPIRED', 409)
      }
    })
    return { ...result, fileName }
  } finally {
    await unlink(staged).catch(() => {})
  }
}

export async function legacySummary(pool) {
  return (
    await pool.query(
      'SELECT count(*)::int AS reports,count(DISTINCT "店铺编号")::int AS stores,COALESCE(sum("行数"),0)::int AS rows FROM shop_reports."报表导入" WHERE "账号编号" IS NULL'
    )
  ).rows[0]
}
export async function assignLegacy(pool, actor, accountId, storageRoot, legacyRoot) {
  return transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('server_app.legacy'))")
    const account = (
      await db.query(
        'SELECT "编号" FROM server_app."账号" WHERE "编号"=$1 AND "角色"=\'client\' AND "启用" FOR UPDATE',
        [uuid(accountId)]
      )
    ).rows[0]
    if (!account) fail('ACCOUNT_NOT_FOUND', 404)
    const imports = (
      await db.query(
        'SELECT * FROM shop_reports."报表导入" WHERE "账号编号" IS NULL ORDER BY "导入时间"'
      )
    ).rows
    const current = (
      await db.query(
        'SELECT i.* FROM shop_reports."报表导入" i JOIN shop_reports."报表日期索引" p ON p."导入编号"=i."编号" WHERE i."账号编号" IS NULL'
      )
    ).rows
    for (const record of current) {
      const file = record.files.find((value) => value.kind === 'csv')
      if (!legacyRoot || !file || path.basename(file.path) !== file.path)
        fail('LEGACY_FILES_UNAVAILABLE', 409)
      const bytes = await readFile(path.join(legacyRoot, file.path))
      if (hash(bytes) !== file.sha256) fail('ARTIFACT_HASH_MISMATCH', 409)
      await publishReportCsv(path.join(storageRoot, 'reports', accountId), file.path, bytes)
      file.path = accountId + '/' + file.path
      await db.query('UPDATE shop_reports."报表导入" SET "文件清单"=$2::jsonb WHERE "编号"=$1', [
        record.id,
        JSON.stringify([file])
      ])
    }
    for (const record of imports)
      await db.query(
        'INSERT INTO server_app."店铺"("编号","账号编号","店铺名称","启动网址") VALUES($1,$2,$3,$4) ON CONFLICT("编号") DO NOTHING',
        [record.store_id, accountId, record.store_name, startUrl]
      )
    await db.query('UPDATE shop_reports."报表导入" SET "账号编号"=$1 WHERE "账号编号" IS NULL', [
      accountId
    ])
    for (const type of Object.keys(businessReportTables))
      await db.query(
        `UPDATE ${businessTable(type)} r SET "账号编号"=$1 FROM shop_reports."报表导入" i WHERE r."导入编号"=i."编号" AND i."账号编号"=$1 AND r."账号编号" IS NULL`,
        [accountId]
      )
    const groups = Map.groupBy(imports, (record) => record.batch_id)
    for (const [id, records] of groups) {
      const shops = [...Map.groupBy(records, (record) => record.store_id)].map(
        ([storeId, items]) => ({
          storeId,
          storeName: items[0].store_name,
          status: 'completed',
          stage: '历史报表已迁入',
          tasks: items.map((item) => ({
            id: item.id,
            reportType: item.report_type,
            status: 'imported',
            attempt: 1,
            rowCount: item.row_count
          }))
        })
      )
      const first = records[0]
      const batch = {
        id,
        reportDate: new Date(first.report_date).toISOString().slice(0, 10),
        createdAt: new Date(first.requested_at).toISOString(),
        updatedAt: new Date(records.at(-1).imported_at).toISOString(),
        status: 'completed',
        stopRequested: false,
        shops
      }
      await db.query(
        'INSERT INTO server_app."采集批次"("编号","账号编号","状态","任务内容","创建时间") VALUES($1,$2,\'completed\',$3::jsonb,$4) ON CONFLICT("编号") DO NOTHING',
        [id, accountId, JSON.stringify(batch), batch.createdAt]
      )
    }
    await db.query(
      'INSERT INTO server_app."操作审计"("操作人编号","操作","对象编号","详情") VALUES($1,$2,$3,$4::jsonb)',
      [actor.id, 'legacy.assigned', accountId, JSON.stringify({ reports: imports.length })]
    )
    return { reports: imports.length }
  })
}
