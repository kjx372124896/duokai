import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parse } from 'dotenv'
import { Pool, types } from 'pg'
import { ChineseDatabaseClient } from './database-names.mjs'
import { migrateDatabase } from './schema-migration.mjs'
import { parseCsvBuffer } from './report-core/csv-parser.mjs'
import {
  buildReportSchemaDefinition,
  mapReportRow,
  parseReportDate
} from './report-core/report-data.mjs'

// A SQL date has no timezone. Keep it as YYYY-MM-DD in API responses and migrations.
types.setTypeParser(1082, (value) => value)

export function createReportPool(envFile) {
  let file = {}
  try {
    file = parse(readFileSync(envFile))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const config = { ...file, ...process.env }
  const sslMode = config.PGSSLMODE || 'disable'
  if (!['disable', 'require', 'verify-full'].includes(sslMode))
    throw new Error('PGSSLMODE must be disable, require or verify-full.')
  if (!config.PGUSER || !config.PGPASSWORD || !config.PGDATABASE)
    throw new Error('请在 .env 中配置 PGDATABASE、PGUSER 和 PGPASSWORD。')
  const port = Number(config.PGPORT || 5432)
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('.env 中的 PGPORT 无效。')
  return new Pool({
    Client: ChineseDatabaseClient,
    host: config.PGHOST || '127.0.0.1',
    port,
    database: config.PGDATABASE,
    user: config.PGUSER,
    password: config.PGPASSWORD,
    ssl:
      sslMode === 'disable'
        ? false
        : {
            rejectUnauthorized: sslMode === 'verify-full',
            ...(config.PGSSLROOTCERT
              ? {
                  ca: readFileSync(
                    path.resolve(path.dirname(envFile), config.PGSSLROOTCERT),
                    'utf8'
                  )
                }
              : {})
          },
    max: 3,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 60000,
    application_name: 'shop-multi-open-reports'
  })
}

export async function migrateReports(pool) {
  await migrateDatabase(pool)
}

export async function replaceReport(pool, input) {
  const {
    taskId,
    batchId,
    storeId,
    storeName,
    reportType,
    reportDate,
    requestedAt,
    csvBuffer,
    files,
    config,
    accountId,
    authorize,
    onCurrent
  } = input
  if (!['product', 'content', 'site_cost_ratio'].includes(reportType))
    throw new Error('Invalid report type.')
  parseReportDate(reportDate)
  const startDate = config?.startDate ?? reportDate
  const endDate = config?.endDate ?? reportDate
  if (
    parseReportDate(startDate) !== startDate ||
    parseReportDate(endDate) !== endDate ||
    startDate > endDate ||
    reportDate !== startDate
  )
    throw Object.assign(new Error('Invalid report date range'), {
      code: 'INVALID_REPORT_DATE',
      status: 400
    })
  const dates = []
  for (
    const date = new Date(startDate + 'T00:00:00Z');
    date.toISOString().slice(0, 10) <= endDate;
    date.setUTCDate(date.getUTCDate() + 1)
  )
    dates.push(date.toISOString().slice(0, 10))
  let parsed
  try {
    parsed = parseCsvBuffer(csvBuffer)
    buildReportSchemaDefinition(reportType, parsed.headers)
    if (
      parsed.rows.some((row) => {
        const date = parseReportDate(row[0])
        return date < startDate || date > endDate
      })
    )
      throw new Error('date mismatch')
  } catch {
    throw Object.assign(new Error('Invalid CSV data'), { code: 'REPORT_INVALID_CSV', status: 400 })
  }
  const schema = buildReportSchemaDefinition(reportType, parsed.headers)
  const client = await pool.connect()
  const locked = []
  try {
    // Lock dates in ascending order so overlapping ranges publish atomically without deadlocks.
    for (const date of dates) {
      const key = [storeId, reportType, date].join(':')
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [key])
      locked.push(key)
    }
    await client.query('BEGIN')
    if (authorize) await authorize(client)
    if (
      !accountId ||
      !(
        await client.query(
          'SELECT 1 FROM server_app."店铺" WHERE "编号"=$1 AND "账号编号"=$2 FOR SHARE',
          [storeId, accountId]
        )
      ).rowCount
    )
      throw Object.assign(new Error('Store unavailable'), { code: 'STORE_NOT_FOUND', status: 404 })
    const existing = await client.query(
      'SELECT "编号","行数","文件清单" FROM shop_reports."报表导入" WHERE "编号"=$1 AND "账号编号"=$2 AND "店铺编号"=$3',
      [taskId, accountId, storeId]
    )
    if (existing.rowCount) {
      if (
        existing.rows[0].files.find((file) => file.kind === 'csv')?.sha256 !==
        files.find((file) => file.kind === 'csv')?.sha256
      )
        throw Object.assign(new Error('CSV checksum changed'), {
          code: 'ARTIFACT_HASH_MISMATCH',
          status: 409
        })
      const current = await client.query(
        'SELECT 1 FROM shop_reports."报表日期索引" WHERE "导入编号"=$1',
        [taskId]
      )
      await client.query('COMMIT')
      const allCurrent = current.rowCount === dates.length
      if (allCurrent && onCurrent) await onCurrent()
      return { rowCount: existing.rows[0].row_count, skipped: true, current: allCurrent }
    }
    const latest = await client.query(
      `SELECT i."采集请求时间" FROM shop_reports."报表日期索引" p
      JOIN shop_reports."报表导入" i ON i."编号"=p."导入编号" WHERE p."店铺编号"=$1 AND p."报表类型"=$2 AND p."报表日期" BETWEEN $3 AND $4`,
      [storeId, reportType, startDate, endDate]
    )
    if (latest.rows.some((row) => new Date(row.requested_at) > new Date(requestedAt))) {
      throw Object.assign(new Error('已有更新批次的数据，请重新采集。'), {
        code: 'NEWER_REPORT_EXISTS',
        status: 409
      })
    }
    await client.query(
      `INSERT INTO shop_reports."报表导入"
      ("编号","批次编号","店铺编号","店铺名称","报表类型","报表日期","采集请求时间","表头摘要","原始表头","行数","文件编码","文件清单","采集配置","账号编号")
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12::jsonb,$13::jsonb,$14)`,
      [
        taskId,
        batchId,
        storeId,
        storeName,
        reportType,
        reportDate,
        requestedAt,
        schema.schemaHash,
        JSON.stringify(parsed.headers),
        parsed.rows.length,
        parsed.encoding,
        JSON.stringify(files),
        JSON.stringify(config),
        accountId
      ]
    )
    await client.query(
      'DELETE FROM shop_reports."报表明细" WHERE "店铺编号"=$1 AND "报表类型"=$2 AND "报表日期" BETWEEN $3 AND $4',
      [storeId, reportType, startDate, endDate]
    )
    for (let offset = 0; offset < parsed.rows.length; offset += 250) {
      const values = []
      const placeholders = parsed.rows.slice(offset, offset + 250).map((row, index) => {
        const base = values.length
        values.push(
          storeId,
          reportType,
          parseReportDate(row[0]),
          offset + index + 1,
          taskId,
          JSON.stringify(mapReportRow(schema, row))
        )
        return (
          '(' + Array.from({ length: 6 }, (_, column) => '$' + (base + column + 1)).join(',') + ')'
        )
      })
      await client.query(
        'INSERT INTO shop_reports."报表明细"("店铺编号","报表类型","报表日期","行号","导入编号","指标数据") VALUES ' +
          placeholders.join(','),
        values
      )
    }
    await client.query(
      `INSERT INTO shop_reports."报表日期索引"("店铺编号","报表类型","报表日期","导入编号")
      SELECT $1,$2,date,$4 FROM unnest($3::date[]) AS date
      ON CONFLICT("店铺编号","报表类型","报表日期") DO UPDATE SET "导入编号"=EXCLUDED."导入编号"`,
      [storeId, reportType, dates, taskId]
    )
    await client.query('COMMIT')
    if (onCurrent) await onCurrent()
    return { rowCount: parsed.rows.length, skipped: false, current: true }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    for (const key of locked.reverse())
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => {})
    client.release()
  }
}
