import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Client, Pool } from 'pg'
import { createReportPool } from '../src/report-repository.mjs'
import { migrate } from '../src/database.mjs'
import { databaseTables, databaseColumns } from '../src/database-names.mjs'
import { buildReportSchemaDefinition, mapReportRow } from '../src/report-core/report-data.mjs'

const configFile = process.env.SHOP_SERVER_ENV_FILE || new URL('../.env', import.meta.url)
const legacySchema = await readFile(
  new URL('./fixtures/legacy-schema.sql', import.meta.url),
  'utf8'
)

async function withDatabase(callback) {
  const name = 'shop_names_verify_' + randomUUID().replaceAll('-', '')
  const admin = createReportPool(configFile)
  let pool, raw
  try {
    await admin.query('CREATE DATABASE ' + name)
    const directory = await mkdtemp(path.join(os.tmpdir(), 'shop-names-verify-'))
    const envFile = path.join(directory, '.env')
    await writeFile(
      envFile,
      (await readFile(configFile, 'utf8')).replace(/^PGDATABASE=.*$/m, 'PGDATABASE=' + name)
    )
    pool = createReportPool(envFile)
    raw = new Pool({ ...pool.options, password: pool.options.password, Client })
    await callback(pool, raw)
  } finally {
    await raw?.end()
    await pool?.end()
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)')
    await admin.end()
  }
}

async function assertChineseSchema(raw) {
  const columns = (
    await raw.query(
      "SELECT table_schema,table_name,column_name FROM information_schema.columns WHERE table_schema IN ('server_app','shop_reports')"
    )
  ).rows
  for (const [schema, tables] of Object.entries(databaseTables)) {
    for (const [oldName, newName] of Object.entries(tables)) {
      assert.ok(
        columns.some((row) => row.table_schema === schema && row.table_name === newName),
        newName
      )
      assert.ok(
        !columns.some((row) => row.table_schema === schema && row.table_name === oldName),
        oldName
      )
    }
  }
  assert.deepEqual(
    columns.filter((row) => !Object.values(databaseColumns).includes(row.column_name)),
    []
  )
}

test('fresh databases have Chinese physical names and retain the existing API result keys', async () => {
  await withDatabase(async (pool, raw) => {
    await migrate(pool)
    await migrate(pool)
    await assertChineseSchema(raw)
    const id = randomUUID()
    await raw.query(
      'INSERT INTO server_app."账号"("编号","用户名","显示名称","密码摘要","角色") VALUES($1,$2,$3,$4,$5)',
      [id, '中文验证', '测试账号', 'unchanged-hash', 'client']
    )
    assert.deepEqual((await raw.query('SELECT "编号","用户名" FROM server_app."账号"')).rows[0], {
      编号: id,
      用户名: '中文验证'
    })
    const query = await pool.query('SELECT "编号","用户名" FROM server_app."账号"')
    assert.deepEqual(query.rows[0], { id, username: '中文验证' })
    assert.deepEqual(
      query.fields.map((field) => field.name),
      ['编号', '用户名']
    )
  })
})

test('published English schema upgrades in place, preserving authorizations, foreign keys and every report value', async () => {
  await withDatabase(async (pool, raw) => {
    await raw.query(legacySchema)
    const ids = Object.fromEntries(
      ['device', 'account', 'session', 'challenge', 'change', 'shop', 'batch', 'import'].map(
        (key) => [key, randomUUID()]
      )
    )
    const headers = ['日期', '花费', '花费', '', '花费（2）']
    const schema = buildReportSchemaDefinition('product', headers)
    const values = ['2026-01-02', '12.30', '0', '保留空表头值', '保留重名值']
    const oldData = {
      ...Object.fromEntries(
        values.map((value, index) => ['c' + String(index + 1).padStart(4, '0'), value])
      ),
      附加字段: '留存'
    }
    await raw.query(
      'INSERT INTO server_app.devices(id,public_key,label,platform,fingerprint) VALUES($1,$2,$3,$4,$5)',
      [ids.device, 'saved-public-key', '测试电脑', 'win32', 'fingerprint']
    )
    await raw.query(
      'INSERT INTO server_app.accounts(id,username,display_name,password_hash,role,bound_device_id,revision) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [ids.account, 'migration-owner', '原账号', 'saved-password-hash', 'client', ids.device, 7]
    )
    await raw.query(
      "INSERT INTO server_app.sessions(id,token_hash,account_id,device_id,channel,revision,expires_at) VALUES($1,$2,$3,$4,'client',7,now()+interval '1 day')",
      [ids.session, 'saved-token-hash', ids.account, ids.device]
    )
    await raw.query(
      "INSERT INTO server_app.login_challenges(id,nonce,account_id,device_id,public_key,label,platform,fingerprint,revision,expires_at) VALUES($1,'nonce',$2,$3,'public','电脑','win32','fingerprint',7,now()+interval '1 minute')",
      [ids.challenge, ids.account, ids.device]
    )
    await raw.query(
      "INSERT INTO server_app.device_changes(id,account_id,previous_device_id,device_id,public_key,label,platform,fingerprint,expected_revision,poll_token_hash,reason) VALUES($1,$2,$3,$3,'public','电脑','win32','fingerprint',7,'poll-hash','迁移验证')",
      [ids.change, ids.account, ids.device]
    )
    await raw.query(
      "INSERT INTO server_app.request_nonces VALUES($1,'saved-nonce',now()+interval '1 minute')",
      [ids.session]
    )
    await raw.query(
      'INSERT INTO server_app.shops(id,account_id,store_name,start_url) VALUES($1,$2,$3,$4)',
      [ids.shop, ids.account, '原店铺', 'https://example.com']
    )
    await raw.query("INSERT INTO server_app.shop_accounts VALUES($1,'123456')", [ids.shop])
    await raw.query(
      "INSERT INTO server_app.batches(id,account_id,device_id,status,payload,created_at) VALUES($1,$2,$3,'completed',$4::jsonb,now())",
      [
        ids.batch,
        ids.account,
        ids.device,
        JSON.stringify({ id: ids.batch, reportDate: '2026-01-02', shops: [] })
      ]
    )
    await raw.query(
      "INSERT INTO server_app.audit_events(actor_id,action,detail) VALUES($1,'migration.test','{}')",
      [ids.account]
    )
    await raw.query(
      "INSERT INTO shop_reports.imports(id,batch_id,store_id,store_name,report_type,report_date,requested_at,schema_hash,headers,row_count,encoding,files,config,account_id) VALUES($1,$2,$3,'原店铺','product','2026-01-02',now(),$4,$5::jsonb,1,'UTF-8','[]','{}',$6)",
      [ids.import, ids.batch, ids.shop, schema.schemaHash, JSON.stringify(headers), ids.account]
    )
    await raw.query(
      "INSERT INTO shop_reports.report_partitions VALUES($1,'product','2026-01-02',$2)",
      [ids.shop, ids.import]
    )
    await raw.query(
      "INSERT INTO shop_reports.data_rows VALUES($1,'product','2026-01-02',1,$2,$3::jsonb)",
      [ids.shop, ids.import, JSON.stringify(oldData)]
    )
    await migrate(pool)
    await assertChineseSchema(raw)
    const account = (await raw.query('SELECT * FROM server_app."账号"')).rows[0]
    assert.equal(account['编号'], ids.account)
    assert.equal(account['密码摘要'], 'saved-password-hash')
    assert.equal(account['绑定设备编号'], ids.device)
    assert.equal(account['授权版本'], 7)
    assert.equal(
      (await raw.query('SELECT "令牌摘要" FROM server_app."登录会话"')).rows[0]['令牌摘要'],
      'saved-token-hash'
    )
    assert.equal(
      (await raw.query('SELECT "平台会员编号" FROM server_app."店铺平台账号"')).rows[0][
        '平台会员编号'
      ],
      '123456'
    )
    const expected = { ...mapReportRow(schema, values), 附加字段: '留存' }
    assert.deepEqual(
      (await raw.query('SELECT "指标数据" FROM shop_reports."报表明细"')).rows[0]['指标数据'],
      expected
    )
    assert.deepEqual(
      (await raw.query('SELECT "指标数据" FROM shop_reports."报表数据"')).rows[0]['指标数据'],
      expected
    )
    for (const table of Object.values(databaseTables.server_app))
      assert.equal((await raw.query(`SELECT 1 FROM server_app."${table}"`)).rowCount, 1, table)
    await assert.rejects(
      raw.query('INSERT INTO server_app."店铺平台账号" VALUES($1,$2)', [
        randomUUID(),
        'invalid-owner'
      ]),
      (error) => error.code === '23503'
    )
    await migrate(pool)
    assert.deepEqual(
      (await raw.query('SELECT "指标数据" FROM shop_reports."报表明细"')).rows[0]['指标数据'],
      expected
    )
    assert.deepEqual(
      (await raw.query('SELECT "版本" FROM shop_reports."结构迁移" ORDER BY "版本"')).rows.map(
        (row) => row['版本']
      ),
      [1, 2, 3]
    )
  })
})

test('a conflicting column rolls back all earlier table and column renames', async () => {
  await withDatabase(async (pool, raw) => {
    await raw.query(legacySchema)
    await raw.query('ALTER TABLE server_app.sessions ADD COLUMN "账号编号" uuid')
    await assert.rejects(migrate(pool), /数据库字段重名/)
    assert.equal(
      (
        await raw.query(
          "SELECT to_regclass('server_app.devices') AS previous,to_regclass('server_app.\"设备\"') AS current"
        )
      ).rows[0].current,
      null
    )
    assert.ok(
      (await raw.query("SELECT to_regclass('server_app.accounts') AS previous")).rows[0].previous
    )
    assert.equal(
      (await raw.query('SELECT version FROM shop_reports.schema_migrations')).rows[0].version,
      1
    )
  })
})
