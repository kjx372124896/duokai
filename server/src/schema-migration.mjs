import { readFile } from 'node:fs/promises'
import { databaseTables, databaseColumns, quoteIdentifier as quote } from './database-names.mjs'
import { buildReportSchemaDefinition } from './report-core/report-data.mjs'
import { migrateBusinessReports } from './business-reports.mjs'

async function renameLegacyObjects(db) {
  for (const [schema, tables] of Object.entries(databaseTables)) {
    const legacyTables =
      schema === 'shop_reports'
        ? { ...tables, data_rows: '报表明细', report_data: '报表数据' }
        : tables
    for (const [previous, current] of Object.entries(legacyTables)) {
      const relations = (
        await db.query(
          'SELECT c.relname,c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=ANY($2::text[])',
          [schema, [previous, current]]
        )
      ).rows
      if (relations.length === 2)
        throw new Error(
          `数据库对象重名：${schema}.${previous} 与 ${current} 同时存在，迁移未修改数据。`
        )
      if (!relations.length) continue
      const relation = relations[0]
      const kind = relation.relkind === 'v' ? 'VIEW' : 'TABLE'
      if (relation.relname === previous)
        await db.query(
          `ALTER ${kind} ${quote(schema)}.${quote(previous)} RENAME TO ${quote(current)}`
        )
      const columns = new Set(
        (
          await db.query(
            'SELECT a.attname FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2 AND a.attnum>0 AND NOT a.attisdropped',
            [schema, current]
          )
        ).rows.map((row) => row.attname)
      )
      for (const [oldName, newName] of Object.entries(databaseColumns)) {
        if (!columns.has(oldName)) continue
        if (columns.has(newName))
          throw new Error(`数据库字段重名：${current}.${oldName} 与 ${newName} 同时存在。`)
        await db.query(
          `ALTER ${kind} ${quote(schema)}.${quote(current)} RENAME COLUMN ${quote(oldName)} TO ${quote(newName)}`
        )
      }
    }
  }
}

async function migrateReportKeys(db) {
  if ((await db.query('SELECT 1 FROM shop_reports."结构迁移" WHERE "版本"=3')).rowCount) return
  const imports = (
    await db.query('SELECT "编号","报表类型","原始表头" FROM shop_reports."报表导入"')
  ).rows
  for (const record of imports) {
    const schema = buildReportSchemaDefinition(record.report_type, record.headers)
    const keys = Object.fromEntries(
      schema.columns.map((column, index) => [
        'c' + String(index + 1).padStart(4, '0'),
        column.columnKey
      ])
    )
    await db.query(
      `UPDATE shop_reports."报表明细" r SET "指标数据"=
      (r."指标数据" - $3::text[]) || COALESCE((
        SELECT jsonb_object_agg(m.value,r."指标数据"->m.key)
        FROM jsonb_each_text($2::jsonb) m WHERE r."指标数据" ? m.key
      ),'{}'::jsonb)
      WHERE r."导入编号"=$1 AND r."指标数据" ?| $3::text[]`,
      [record.id, JSON.stringify(keys), Object.keys(keys)]
    )
  }
  await db.query('INSERT INTO shop_reports."结构迁移"("版本") VALUES(3)')
}

export async function migrateDatabase(pool) {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    await db.query("SET LOCAL lock_timeout='10s'")
    await db.query("SELECT pg_advisory_xact_lock(hashtext('shop_reports.migrations'))")
    await db.query("SELECT pg_advisory_xact_lock(hashtext('server_app.migration'))")
    await renameLegacyObjects(db)
    await db.query(await readFile(new URL('./report-schema.sql', import.meta.url), 'utf8'))
    await db.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    await migrateReportKeys(db)
    await migrateBusinessReports(db)
    await db.query('COMMIT')
  } catch (error) {
    await db.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    db.release()
  }
}
