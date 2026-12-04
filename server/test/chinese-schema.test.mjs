import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Client, Pool } from 'pg'
import { createReportPool, replaceReport } from '../src/report-repository.mjs'
import { migrate } from '../src/database.mjs'
import { databaseTables, databaseColumns } from '../src/database-names.mjs'
import { quoteIdentifier as quote } from '../src/database-names.mjs'
import {
  businessReportTables,
  businessSchema,
  businessTable,
  readBusinessPreview
} from '../src/business-reports.mjs'
import { reportHeaders } from '../src/report-core/report-columns.mjs'
import { createHash } from 'node:crypto'
import { buildReportSchemaDefinition, mapReportRow } from '../src/report-core/report-data.mjs'

const configFile = process.env.SHOP_SERVER_ENV_FILE || new URL('../.env', import.meta.url)
const legacySchema = await readFile(
  new URL('./fixtures/legacy-schema.sql', import.meta.url),
  'utf8'
)
const v034Schema = await readFile(new URL('./fixtures/v0.3.4-schema.sql', import.meta.url), 'utf8')

async function businessOwner(raw) {
  const accountId = randomUUID(),
    storeId = randomUUID()
  await raw.query(
    'INSERT INTO server_app."账号"("编号","用户名","显示名称","密码摘要","角色") VALUES($1,$2,$3,$4,$5)',
    [accountId, 'business-owner', '业务表验证', 'fixture-hash', 'client']
  )
  await raw.query(
    'INSERT INTO server_app."店铺"("编号","账号编号","店铺名称","启动网址") VALUES($1,$2,$3,$4)',
    [storeId, accountId, '业务表店铺', 'https://example.com/']
  )
  return { accountId, storeId }
}

function reportInput(owner, type, csv, extra = {}) {
  const bytes = Buffer.from(csv)
  return {
    taskId: randomUUID(),
    batchId: randomUUID(),
    ...owner,
    storeName: '业务表店铺',
    reportType: type,
    reportDate: '2026-01-02',
    requestedAt: new Date().toISOString(),
    csvBuffer: bytes,
    files: [{ kind: 'csv', sha256: createHash('sha256').update(bytes).digest('hex') }],
    config: { startDate: '2026-01-02', endDate: '2026-01-02' },
    ...extra
  }
}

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
    columns.filter(
      (row) =>
        !Object.values(businessReportTables).includes(row.table_name) &&
        !Object.values(databaseColumns).includes(row.column_name)
    ),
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
    const values = ['2026-01-02', '12.30', '0', '保留空表头值', '7.25']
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
    const migratedColumns = businessSchema('product', [...headers, '附加字段']).columns
    const migratedSelect = migratedColumns
      .map((column) => quote(column.physicalName) + ' AS ' + quote(column.columnKey))
      .join(',')
    assert.deepEqual(
      (await raw.query(`SELECT ${migratedSelect} FROM shop_reports."商品报表"`)).rows[0],
      expected
    )
    assert.deepEqual(
      (
        await raw.query(
          `SELECT to_regclass('shop_reports."报表明细"') AS old_table,to_regclass('shop_reports."报表数据"') AS old_view`
        )
      ).rows[0],
      { old_table: null, old_view: null }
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
      (await raw.query(`SELECT ${migratedSelect} FROM shop_reports."商品报表"`)).rows[0],
      expected
    )
    assert.deepEqual(
      (await raw.query('SELECT "版本" FROM shop_reports."结构迁移" ORDER BY "版本"')).rows.map(
        (row) => row['版本']
      ),
      [1, 2, 3, 4, 5]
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

test('three physical business tables expose typed metrics, exact IDs and direct SQL aggregates', async () => {
  await withDatabase(async (pool, raw) => {
    await migrate(pool)
    const owner = await businessOwner(raw)
    for (const type of Object.keys(businessReportTables)) {
      const name = businessReportTables[type]
      assert.equal(
        (
          await raw.query('SELECT relkind FROM pg_class WHERE oid=$1::regclass', [
            businessTable(type)
          ])
        ).rows[0].relkind,
        'r'
      )
      const columns = (
        await raw.query(
          "SELECT column_name,data_type FROM information_schema.columns WHERE table_schema='shop_reports' AND table_name=$1",
          [name]
        )
      ).rows
      assert.ok(columns.every((column) => !['json', 'jsonb'].includes(column.data_type)))
      for (const column of businessSchema(type, reportHeaders[type]).columns)
        assert.equal(
          columns.find((value) => value.column_name === column.physicalName)?.data_type,
          column.sqlType
        )
      const input = reportInput(
        owner,
        type,
        '日期,主体ID,主体名称,花费,点击率,展现量\r\n2026-01-02,000900719925474099312345,测试商品,"1,234.50",12.50%,0\r\n2026-01-02,00002,第二项,0.00,--,2\r\n'
      )
      assert.equal((await replaceReport(pool, input)).rowCount, 2)
      const rows = (
        await raw.query(
          `SELECT "主体ID","花费","点击率","展现量","日期" FROM ${businessTable(type)} ORDER BY "行号"`
        )
      ).rows
      assert.equal(rows[0]['主体ID'], '000900719925474099312345')
      assert.equal(rows[0]['点击率'], '0.1250')
      assert.equal(rows[0]['展现量'], '0')
      assert.equal(rows[1]['点击率'], null)
      assert.equal(rows[0]['日期'], '2026-01-02')
      assert.equal(
        (await raw.query(`SELECT sum("花费") AS total FROM ${businessTable(type)}`)).rows[0].total,
        '1234.50'
      )
      const preview = await readBusinessPreview(
        pool,
        type,
        ['日期', '主体ID', '主体名称', '花费', '点击率', '展现量'],
        input.taskId,
        0
      )
      assert.equal(preview.rows[0]['主体ID'], '000900719925474099312345')
      assert.equal(preview.rows[0]['花费'], '1234.50')
    }
  })
})

test('new source columns become physical columns, with safe names and no stale values after overwrite', async () => {
  await withDatabase(async (pool, raw) => {
    await migrate(pool)
    const owner = await businessOwner(raw)
    const longA = '超长业务字段'.repeat(8) + '甲',
      longB = '超长业务字段'.repeat(8) + '乙'
    const quoted = '字段"; DROP TABLE server_app."账号"; --'
    const headers = ['日期', '店铺名称', '新增投产比', longA, longB, quoted, '重复', '重复']
    const values = [
      '2026-01-02',
      '导出中的店名',
      '3.25',
      '长字段甲',
      '长字段乙',
      '安全文本',
      '第一项',
      '第二项'
    ]
    const csv =
      headers.map((value) => '"' + value.replaceAll('"', '""') + '"').join(',') +
      '\r\n' +
      values.join(',') +
      '\r\n'
    const input = reportInput(owner, 'product', csv)
    await replaceReport(pool, input)
    const definition = businessSchema('product', headers)
    assert.ok(
      definition.columns.every((column) => Buffer.byteLength(column.physicalName, 'utf8') <= 63)
    )
    assert.equal(
      new Set(definition.columns.map((column) => column.physicalName)).size,
      headers.length
    )
    const preview = await readBusinessPreview(pool, 'product', headers, input.taskId, 0)
    assert.equal(preview.rows[0]['店铺名称'], '导出中的店名')
    assert.equal(preview.rows[0]['重复（2）'], '第二项')
    assert.equal(preview.rows[0][quoted], '安全文本')
    assert.equal(
      (await raw.query('SELECT "店铺名称","新增投产比" FROM shop_reports."商品报表"')).rows[0][
        '店铺名称'
      ],
      '业务表店铺'
    )
    await replaceReport(pool, reportInput(owner, 'product', '日期,花费\r\n2026-01-02,8.00\r\n'))
    assert.deepEqual(
      (await raw.query('SELECT "新增投产比","花费" FROM shop_reports."商品报表"')).rows,
      [{ 新增投产比: null, 花费: '8.00' }]
    )
    assert.equal((await raw.query('SELECT 1 FROM server_app."账号"')).rowCount, 1)
  })
})

test('physical field identities survive reserved names, reordered headers and literal generated names', () => {
  const long = '超长业务字段'.repeat(8)
  const headers = ['日期', '店铺名称', '店铺名称（报表列）', '花费', '花费', '花费（2）', '', long]
  const schema = businessSchema('product', headers)
  const literalGenerated = schema.columns[1].physicalName
  const changed = businessSchema('product', [
    '日期',
    literalGenerated,
    long,
    '花费（2）',
    '花费',
    '花费',
    '店铺名称（报表列）',
    '店铺名称'
  ])
  for (const sourceHeader of ['店铺名称', '店铺名称（报表列）', '花费', '花费（2）', long]) {
    assert.deepEqual(
      changed.columns
        .filter((column) => column.sourceHeader === sourceHeader)
        .map((column) => column.physicalName),
      schema.columns
        .filter((column) => column.sourceHeader === sourceHeader)
        .map((column) => column.physicalName)
    )
  }
  assert.notEqual(changed.columns[1].physicalName, literalGenerated)
  assert.equal(
    new Set(changed.columns.map((column) => column.physicalName)).size,
    changed.columns.length
  )
  assert.ok(changed.columns.every((column) => Buffer.byteLength(column.physicalName, 'utf8') <= 63))
  assert.equal(
    businessSchema('product', ['日期', '店铺名称（报表列）']).columns[1].physicalName,
    schema.columns[2].physicalName
  )
})

test('imports with different header subsets keep separate physical values and correct previews', async () => {
  await withDatabase(async (pool, raw) => {
    await migrate(pool)
    const owner = await businessOwner(raw)
    const headersA = ['日期', '店铺名称', '店铺名称（报表列）', '花费', '花费', '花费（2）']
    const first = reportInput(
      owner,
      'product',
      headersA.join(',') + '\n2026-01-02,甲店,原始A,1,2,3\n'
    )
    await replaceReport(pool, first)
    const headersB = ['日期', '花费（2）', '店铺名称（报表列）', '店铺名称', '花费', '花费']
    const second = reportInput(
      owner,
      'product',
      headersB.join(',') + '\n2026-01-03,30,原始B,乙店,10,20\n',
      {
        reportDate: '2026-01-03',
        config: { startDate: '2026-01-03', endDate: '2026-01-03' }
      }
    )
    await replaceReport(pool, second)
    const third = reportInput(
      owner,
      'product',
      '日期,店铺名称（报表列）,花费（2）\n2026-01-04,原始C,300\n',
      {
        reportDate: '2026-01-04',
        config: { startDate: '2026-01-04', endDate: '2026-01-04' }
      }
    )
    await replaceReport(pool, third)
    const definition = businessSchema('product', headersA)
    const select = definition.columns.map((column) => quote(column.physicalName)).join(',')
    assert.deepEqual(
      (
        await raw.query({
          text: `SELECT ${select} FROM shop_reports."商品报表" ORDER BY "日期"`,
          rowMode: 'array'
        })
      ).rows,
      [
        ['2026-01-02', '甲店', '原始A', '1', '2', '3'],
        ['2026-01-03', '乙店', '原始B', '10', '20', '30'],
        ['2026-01-04', null, '原始C', null, null, '300']
      ]
    )
    for (const [input, headers, expected] of [
      [first, headersA, ['甲店', '原始A', '1', '2', '3']],
      [second, headersB, ['30', '原始B', '乙店', '10', '20']],
      [third, ['日期', '店铺名称（报表列）', '花费（2）'], ['原始C', '300']]
    ]) {
      const preview = await readBusinessPreview(pool, 'product', headers, input.taskId, 0)
      assert.deepEqual(
        preview.columnKeys.slice(1).map((key) => preview.rows[0][key]),
        expected
      )
    }
  })
})

test('version 4 physical tables migrate conflicting field names without changing existing data or provenance', async () => {
  await withDatabase(async (pool, raw) => {
    await migrate(pool)
    const owner = await businessOwner(raw)
    const headers = ['日期', '店铺名称', '店铺名称（报表列）']
    const first = reportInput(owner, 'product', headers.join(',') + '\n2026-01-02,甲店,原始A\n')
    const second = reportInput(owner, 'product', '日期,店铺名称（报表列）\n2026-01-03,原始B\n', {
      reportDate: '2026-01-03',
      config: { startDate: '2026-01-03', endDate: '2026-01-03' }
    })
    await replaceReport(pool, first)
    await replaceReport(pool, second)
    const encoded = businessSchema('product', headers).columns[1].physicalName
    await raw.query('ALTER TABLE shop_reports."商品报表" ADD COLUMN "店铺名称（报表列）（2）" text')
    await raw.query(
      `UPDATE shop_reports."商品报表" SET ${quote(encoded)}=NULL,"店铺名称（报表列）"=$2,"店铺名称（报表列）（2）"=$3 WHERE "导入编号"=$1`,
      [first.taskId, '甲店', '原始A']
    )
    await raw.query('DELETE FROM shop_reports."结构迁移" WHERE "版本"=5')
    const provenance = () =>
      raw.query(
        'SELECT "账号编号","店铺编号","店铺名称","日期","批次编号","导入编号","行号","采集请求时间"::text,"导入时间"::text FROM shop_reports."商品报表" ORDER BY "日期"'
      )
    const before = (await provenance()).rows
    for (let attempt = 0; attempt < 2; attempt++) {
      await migrate(pool)
      assert.deepEqual((await provenance()).rows, before)
      const preview = await readBusinessPreview(pool, 'product', headers, first.taskId, 0)
      assert.equal(preview.rows[0]['店铺名称'], '甲店')
      assert.equal(preview.rows[0]['店铺名称（报表列）'], '原始A')
      assert.deepEqual(
        (
          await raw.query(
            'SELECT "店铺名称（报表列）","店铺名称（报表列）（2）" FROM shop_reports."商品报表" ORDER BY "日期"'
          )
        ).rows,
        [
          { '店铺名称（报表列）': '原始A', '店铺名称（报表列）（2）': null },
          { '店铺名称（报表列）': '原始B', '店铺名称（报表列）（2）': null }
        ]
      )
    }
  })
})

test('invalid numeric metrics roll back deletions, new columns and import metadata', async () => {
  await withDatabase(async (pool, raw) => {
    await migrate(pool)
    const owner = await businessOwner(raw)
    await replaceReport(pool, reportInput(owner, 'product', '日期,花费\r\n2026-01-02,5.10\r\n'))
    const invalid = reportInput(
      owner,
      'product',
      '日期,花费,故障追加列\r\n2026-01-02,"1,2",新字段值\r\n'
    )
    await assert.rejects(
      replaceReport(pool, invalid),
      (error) => error.code === 'REPORT_INVALID_CSV'
    )
    assert.equal(
      (await raw.query('SELECT "花费" FROM shop_reports."商品报表"')).rows[0]['花费'],
      '5.10'
    )
    assert.equal(
      (await raw.query('SELECT 1 FROM shop_reports."报表导入" WHERE "编号"=$1', [invalid.taskId]))
        .rowCount,
      0
    )
    assert.equal(
      (
        await raw.query(
          "SELECT 1 FROM information_schema.columns WHERE table_schema='shop_reports' AND table_name='商品报表' AND column_name='故障追加列'"
        )
      ).rowCount,
      0
    )
  })
})

test('v0.3.4 JSON rows migrate to three real tables, preserving every row and extra column', async () => {
  await withDatabase(async (pool, raw) => {
    await raw.query(v034Schema)
    const owner = await businessOwner(raw)
    const headers = ['日期', '主体ID', '花费', '点击率']
    const imports = []
    for (const type of Object.keys(businessReportTables)) {
      const id = randomUUID()
      imports.push(id)
      await raw.query(
        'INSERT INTO shop_reports."报表导入"("编号","批次编号","店铺编号","店铺名称","报表类型","报表日期","采集请求时间","表头摘要","原始表头","行数","文件编码","文件清单","采集配置","账号编号") VALUES($1,$2,$3,$4,$5,$6,now(),$7,$8::jsonb,1,$9,$10::jsonb,$11::jsonb,$12)',
        [
          id,
          randomUUID(),
          owner.storeId,
          '业务表店铺',
          type,
          '2026-01-02',
          'fixture',
          JSON.stringify(headers),
          'UTF-8',
          '[]',
          '{}',
          owner.accountId
        ]
      )
      await raw.query('INSERT INTO shop_reports."报表日期索引" VALUES($1,$2,$3,$4)', [
        owner.storeId,
        type,
        '2026-01-02',
        id
      ])
      await raw.query('INSERT INTO shop_reports."报表明细" VALUES($1,$2,$3,1,$4,$5::jsonb)', [
        owner.storeId,
        type,
        '2026-01-02',
        id,
        JSON.stringify({
          日期: '2026-01-02',
          主体ID: '000900719925474099312345',
          花费: type === 'content' ? '' : '12.30',
          点击率: '0.125',
          未声明的额外列: '完整保留'
        })
      ])
    }
    await migrate(pool)
    for (const type of Object.keys(businessReportTables)) {
      const rows = (
        await raw.query(
          `SELECT "账号编号","主体ID","花费","未声明的额外列" FROM ${businessTable(type)}`
        )
      ).rows
      assert.equal(rows.length, 1)
      assert.equal(rows[0]['账号编号'], owner.accountId)
      assert.equal(rows[0]['主体ID'], '000900719925474099312345')
      assert.equal(rows[0]['花费'], type === 'content' ? null : '12.30')
      assert.equal(rows[0]['未声明的额外列'], '完整保留')
    }
    assert.equal(
      (await raw.query(`SELECT to_regclass('shop_reports."报表明细"') AS old`)).rows[0].old,
      null
    )
    await migrate(pool)
    assert.equal(
      (
        await raw.query(
          'SELECT 1 FROM shop_reports."报表日期索引" WHERE "导入编号"=ANY($1::uuid[])',
          [imports]
        )
      ).rowCount,
      3
    )
  })
})

test('failed JSON conversion keeps the original table and data until the source value is corrected', async () => {
  await withDatabase(async (pool, raw) => {
    await raw.query(v034Schema)
    const owner = await businessOwner(raw),
      id = randomUUID()
    await raw.query(
      'INSERT INTO shop_reports."报表导入"("编号","批次编号","店铺编号","店铺名称","报表类型","报表日期","采集请求时间","表头摘要","原始表头","行数","文件编码","文件清单","采集配置","账号编号") VALUES($1,$2,$3,$4,$5,$6,now(),$7,$8::jsonb,1,$9,$10::jsonb,$11::jsonb,$12)',
      [
        id,
        randomUUID(),
        owner.storeId,
        '业务表店铺',
        'product',
        '2026-01-02',
        'fixture',
        '["日期","花费"]',
        'UTF-8',
        '[]',
        '{}',
        owner.accountId
      ]
    )
    await raw.query('INSERT INTO shop_reports."报表明细" VALUES($1,$2,$3,1,$4,$5::jsonb)', [
      owner.storeId,
      'product',
      '2026-01-02',
      id,
      '{"日期":"2026-01-02","花费":"坏数值"}'
    ])
    await assert.rejects(migrate(pool), (error) => error.code === 'REPORT_INVALID_CSV')
    assert.equal(
      (await raw.query('SELECT "指标数据" FROM shop_reports."报表明细"')).rows[0]['指标数据'][
        '花费'
      ],
      '坏数值'
    )
    assert.equal(
      (await raw.query(`SELECT to_regclass('shop_reports."商品报表"') AS business`)).rows[0]
        .business,
      null
    )
    assert.equal(
      (await raw.query('SELECT 1 FROM shop_reports."结构迁移" WHERE "版本"=4')).rowCount,
      0
    )
    await raw.query('UPDATE shop_reports."报表明细" SET "指标数据"=$1::jsonb', [
      '{"日期":"2026-01-02","花费":"3.20"}'
    ])
    await migrate(pool)
    assert.equal(
      (await raw.query('SELECT "花费" FROM shop_reports."商品报表"')).rows[0]['花费'],
      '3.20'
    )
  })
})
