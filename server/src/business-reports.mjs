import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { quoteIdentifier as quote } from './database-names.mjs'
import { buildReportSchemaDefinition, parseReportDate } from './report-core/report-data.mjs'

export const businessReportTables = Object.freeze({
  product: '商品报表',
  content: '内容报表',
  site_cost_ratio: '全站费比报表'
})
const metadata = [
  '账号编号',
  '店铺编号',
  '店铺名称',
  '日期',
  '批次编号',
  '导入编号',
  '行号',
  '采集请求时间',
  '导入时间'
]
const reserved = new Set(metadata)
const generatedPrefix = '报表字段_'

export function businessTable(type) {
  if (!Object.hasOwn(businessReportTables, type)) throw new Error('Unsupported report type')
  return 'shop_reports.' + quote(businessReportTables[type])
}

function shortIdentifier(value) {
  if (Buffer.byteLength(value, 'utf8') <= 63) return value
  const suffix = '_' + createHash('sha256').update(value).digest('hex').slice(0, 10)
  const characters = Array.from(value)
  while (Buffer.byteLength(characters.join('') + suffix, 'utf8') > 63) characters.pop()
  return characters.join('') + suffix
}

function stableIdentifier(header, occurrence) {
  // Reserve the whole generated namespace, including literal headers using this prefix.
  // The identity never depends on other headers or their order in an export.
  const suffix =
    '_' +
    createHash('sha256')
      .update(JSON.stringify([header, occurrence]))
      .digest('hex')
      .slice(0, 20)
  const characters = Array.from(generatedPrefix + (header || '未命名列'))
  while (Buffer.byteLength(characters.join('') + suffix, 'utf8') > 63) characters.pop()
  return characters.join('') + suffix
}

function columnType(header) {
  if (/ID(?:$|[（(])|编号|标识|名称|名字|类型|标题|状态|编码|标签|渠道|网址/i.test(header))
    return 'text'
  return /花费|消耗|金额|成本|费比|产出比|投产比|率|占比|人数|笔数|量|数|^(ROI|CTR|CPC|CPM|CVR|ROAS)$/i.test(
    header
  )
    ? 'numeric'
    : 'text'
}

export function businessSchema(type, headers) {
  businessTable(type)
  const schema = buildReportSchemaDefinition(type, headers)
  if (schema.columns.length > 1000) throw new Error('报表列数超过允许范围。')
  const occurrences = new Map()
  const columns = schema.columns.map((column, index) => {
    if (column.columnKey.includes('\0')) throw new Error('报表字段名包含无效字符。')
    if (index === 0) return { ...column, physicalName: '日期', sqlType: 'date' }
    const header = column.sourceHeader
    const occurrence = (occurrences.get(header) || 0) + 1
    occurrences.set(header, occurrence)
    const needsEncoding =
      !header ||
      occurrence > 1 ||
      reserved.has(header) ||
      header.startsWith(generatedPrefix) ||
      Buffer.byteLength(header, 'utf8') > 63
    const name = needsEncoding ? stableIdentifier(header, header ? occurrence : index + 1) : header
    return { ...column, physicalName: name, sqlType: columnType(column.columnKey) }
  })
  return { ...schema, columns }
}

export function businessValue(column, value, rowNumber) {
  if (column.sqlType === 'date') return parseReportDate(value)
  if (value === null || value === undefined) return null
  if (column.sqlType === 'text')
    return typeof value === 'object' ? JSON.stringify(value) : String(value)
  let text = String(value).trim()
  if (/^(?:|--?|—|N\/?A|NULL)$/i.test(text)) return null
  const percentage = /[%％]$/.test(text)
  if (percentage) text = text.slice(0, -1).trim()
  text = text.replace(/^[￥¥]\s*/, '')
  if (text.includes(',')) {
    if (!/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text)) text = 'invalid'
    else text = text.replaceAll(',', '')
  }
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:[eE]([+-]?\d+))?$/.exec(text)
  if (!match || Math.abs(Number(match[2] || 0)) > 1000) {
    throw Object.assign(
      new Error(`报表第 ${rowNumber} 行的“${column.sourceHeader}”不是有效数值。`),
      { code: 'REPORT_INVALID_CSV', status: 400 }
    )
  }
  const exponent = Number(match[2] || 0) - (percentage ? 2 : 0)
  return match[1] + (exponent ? 'e' + exponent : '')
}

export async function createBusinessTables(db) {
  await db.query(await readFile(new URL('./business-report-schema.sql', import.meta.url), 'utf8'))
}

export async function ensureBusinessColumns(db, type, schema) {
  const readColumns = async () =>
    new Map(
      (
        await db.query(
          'SELECT a.attname,format_type(a.atttypid,a.atttypmod) AS sql_type FROM pg_attribute a WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped',
          [businessTable(type)]
        )
      ).rows.map((row) => [row.attname, row.sql_type])
    )
  let existing = await readColumns()
  if (schema.columns.some((column) => !existing.has(column.physicalName))) {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      'business-report-columns:' + type
    ])
    existing = await readColumns()
    const missing = schema.columns.filter((column) => !existing.has(column.physicalName))
    if (missing.length)
      await db.query(
        `ALTER TABLE ${businessTable(type)} ${missing.map((column) => 'ADD COLUMN ' + quote(column.physicalName) + ' ' + column.sqlType).join(',')}`
      )
    existing = await readColumns()
  }
  for (const column of schema.columns) {
    if (existing.get(column.physicalName) !== column.sqlType)
      throw new Error(`业务表字段类型冲突：${businessReportTables[type]}.${column.physicalName}`)
  }
}

export async function insertBusinessRows(db, type, schema, rows, record) {
  const columns = [...metadata, ...schema.columns.slice(1).map((column) => column.physicalName)]
  const chunkSize = Math.min(250, Math.floor(60000 / columns.length))
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const parameters = []
    const tuples = rows.slice(offset, offset + chunkSize).map((row) => {
      const values = schema.columns.map((column, index) =>
        businessValue(column, row.values[index], row.number)
      )
      const fields = [
        record.account_id,
        record.store_id,
        record.store_name,
        values[0],
        record.batch_id,
        record.id,
        row.number,
        record.requested_at,
        record.imported_at ?? null,
        ...values.slice(1)
      ]
      const base = parameters.length
      parameters.push(...fields)
      return (
        '(' +
        fields
          .map((_field, index) =>
            index === 8
              ? `COALESCE($${base + index + 1}::timestamptz,now())`
              : '$' + (base + index + 1)
          )
          .join(',') +
        ')'
      )
    })
    await db.query(
      `INSERT INTO ${businessTable(type)} (${columns.map(quote).join(',')}) VALUES ${tuples.join(',')}`,
      parameters
    )
  }
}

export async function readBusinessPreview(db, type, headers, importId, page) {
  const schema = businessSchema(type, headers)
  const result = await db.query({
    text: `SELECT ${schema.columns.map((column) => quote(column.physicalName)).join(',')} FROM ${businessTable(type)} WHERE "导入编号"=$1 ORDER BY "行号" LIMIT 50 OFFSET $2`,
    values: [importId, page * 50],
    rowMode: 'array'
  })
  return {
    headers,
    columnKeys: schema.columns.map((column) => column.columnKey),
    rows: result.rows.map((row) =>
      Object.fromEntries(schema.columns.map((column, index) => [column.columnKey, row[index]]))
    )
  }
}

export async function migrateBusinessReports(db) {
  await createBusinessTables(db)
  if ((await db.query('SELECT 1 FROM shop_reports."结构迁移" WHERE "版本"=4')).rowCount) {
    await migrateStableBusinessColumns(db)
    return
  }
  const hasSource = (await db.query(`SELECT to_regclass('shop_reports."报表明细"') AS source`))
    .rows[0].source
  if (hasSource) {
    const records = (
      await db.query(
        'SELECT *,"导入时间"::text AS migration_imported_at,"采集请求时间"::text AS migration_requested_at FROM shop_reports."报表导入" ORDER BY "编号"'
      )
    ).rows
    for (const record of records) {
      const original = buildReportSchemaDefinition(record.report_type, record.headers)
      const keys = original.columns.map((column) => column.columnKey)
      const extra = (
        await db.query(
          'SELECT DISTINCT k.source_key FROM shop_reports."报表明细" r CROSS JOIN LATERAL jsonb_object_keys(r."指标数据") AS k(source_key) WHERE r."导入编号"=$1 ORDER BY k.source_key',
          [record.id]
        )
      ).rows
        .map((row) => row.source_key)
        .filter((key) => !keys.includes(key))
      const schema = businessSchema(record.report_type, [...record.headers, ...extra])
      await ensureBusinessColumns(db, record.report_type, schema)
      const sourceKeys = [...keys, ...extra]
      for (let offset = 0; ; offset += 500) {
        const rows = (
          await db.query(
            'SELECT "行号","报表日期","指标数据" FROM shop_reports."报表明细" WHERE "导入编号"=$1 ORDER BY "行号" LIMIT 500 OFFSET $2',
            [record.id, offset]
          )
        ).rows
        if (!rows.length) break
        await insertBusinessRows(
          db,
          record.report_type,
          schema,
          rows.map((row) => ({
            number: row.row_number,
            values: sourceKeys.map((key, index) =>
              index === 0 ? (row.row_data[key] ?? row.report_date) : row.row_data[key]
            )
          })),
          {
            ...record,
            imported_at: record.migration_imported_at,
            requested_at: record.migration_requested_at
          }
        )
      }
      const oldCount = (
        await db.query(
          'SELECT count(*)::int AS count FROM shop_reports."报表明细" WHERE "导入编号"=$1',
          [record.id]
        )
      ).rows[0].count
      const newCount = (
        await db.query(
          `SELECT count(*)::int AS count FROM ${businessTable(record.report_type)} WHERE "导入编号"=$1`,
          [record.id]
        )
      ).rows[0].count
      if (newCount !== oldCount) throw new Error('业务表迁移行数校验失败，已回滚。')
    }
    await db.query('DROP VIEW IF EXISTS shop_reports."报表数据"')
    await db.query('DROP TABLE shop_reports."报表明细"')
  }
  await db.query('INSERT INTO shop_reports."结构迁移"("版本") VALUES(4)')
  // New JSON conversions already use the stable mapping.
  await db.query('INSERT INTO shop_reports."结构迁移"("版本") VALUES(5)')
}

async function migrateStableBusinessColumns(db) {
  if ((await db.query('SELECT 1 FROM shop_reports."结构迁移" WHERE "版本"=5')).rowCount) return
  const records = (
    await db.query('SELECT "编号","报表类型","原始表头" FROM shop_reports."报表导入"')
  ).rows
  for (const record of records) {
    const schema = businessSchema(record.report_type, record.headers)
    // Reconstruct the previous per-import mapping to move existing values correctly.
    const used = new Set(metadata)
    const previous = schema.columns.map((column, index) => {
      if (index === 0) return '日期'
      const base = reserved.has(column.columnKey)
        ? column.columnKey + '（报表列）'
        : column.columnKey
      let name = shortIdentifier(base)
      let suffix = 1
      while (used.has(name)) name = shortIdentifier(base + '（' + ++suffix + '）')
      used.add(name)
      return name
    })
    if (schema.columns.every((column, index) => column.physicalName === previous[index])) continue
    await ensureBusinessColumns(db, record.report_type, schema)
    const targets = new Set(schema.columns.map((column) => column.physicalName))
    const assignments = schema.columns
      .slice(1)
      .map((column, index) => quote(column.physicalName) + '=' + quote(previous[index + 1]))
    for (const name of previous.slice(1))
      if (!targets.has(name)) assignments.push(quote(name) + '=NULL')
    // PostgreSQL evaluates all right-hand sides from the original row, so swaps are safe.
    await db.query(
      `UPDATE ${businessTable(record.report_type)} SET ${assignments.join(',')} WHERE "导入编号"=$1`,
      [record.id]
    )
  }
  await db.query('INSERT INTO shop_reports."结构迁移"("版本") VALUES(5)')
}
