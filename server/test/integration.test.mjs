import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createReportPool } from '../src/report-repository.mjs'
import { bootstrap, migrate } from '../src/database.mjs'
import { createApp } from '../src/app.mjs'
import { requestProof } from '../src/crypto.mjs'

const databaseName = 'shop_auth_verify_' + randomUUID().replaceAll('-', '')
const temp = await mkdtemp(path.join(os.tmpdir(), 'shop-server-verify-'))
const configFile = process.env.SHOP_SERVER_ENV_FILE || new URL('../.env', import.meta.url)
const adminPool = createReportPool(configFile)
const password = randomBytes(24).toString('hex')
let pool, server, base, cookie, csrf, owner, other, batch
function device(label) {
  const keys = generateKeyPairSync('ed25519')
  return {
    id: randomUUID(),
    publicKey: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    privateKey: keys.privateKey,
    label,
    platform: 'test',
    fingerprint: ''
  }
}
const first = device('first'),
  second = device('second'),
  third = device('third')
async function send(route, input, options = {}) {
  const method = options.method || (input === undefined ? 'GET' : 'POST'),
    raw = Buffer.isBuffer(input)
      ? input
      : input === undefined
        ? Buffer.alloc(0)
        : Buffer.from(JSON.stringify(input))
  const headers = {
    'content-type': Buffer.isBuffer(input) ? 'text/csv' : 'application/json',
    ...options.headers
  }
  if (options.client) {
    const client = options.client,
      stamp = String(Date.now()),
      nonce = options.nonce || randomBytes(20).toString('hex')
    Object.assign(headers, {
      authorization: 'Bearer ' + client.token,
      'x-device-time': stamp,
      'x-device-nonce': nonce,
      'x-device-signature': sign(
        null,
        Buffer.from(requestProof(method, route, stamp, nonce, raw)),
        (options.key || client.device).privateKey
      ).toString('base64')
    })
  }
  if (options.admin) Object.assign(headers, { cookie, 'x-csrf-token': csrf })
  const response = await fetch(base + route, {
    method,
    headers,
    body: raw.length ? raw : undefined
  })
  const value = response.headers.get('content-type')?.includes('json')
    ? await response.json()
    : await response.text()
  return { status: response.status, value, headers: response.headers }
}
async function success(route, input, options = {}) {
  const r = await send(route, input, options)
  assert.equal(r.status, 200, JSON.stringify(r.value))
  return r.value.result
}
async function challenge(username, dev) {
  const { privateKey, ...publicDevice } = dev
  const c = await success('/api/client/challenge', { username, password, device: publicDevice })
  return {
    challengeId: c.challengeId,
    signature: sign(
      null,
      Buffer.from(['login', c.challengeId, c.nonce].join('\n')),
      privateKey
    ).toString('base64')
  }
}
async function login(username, dev) {
  const proof = await challenge(username, dev)
  return { ...(await success('/api/client/login', proof)), device: dev }
}
async function newBatch(client, shopId) {
  return success(
    '/api/client/batches',
    { id: randomUUID(), reportDate: '2026-01-02', storeIds: [shopId] },
    { client }
  )
}
const storeId = randomUUID(),
  otherStore = randomUUID()
const csv = Buffer.from('日期,推广ID,计划ID,消耗\r\n2026-01-02,100,200,12.30\r\n')
const csvEmpty = Buffer.from('日期,推广ID,计划ID,消耗\r\n')
async function finishBatch(client, b) {
  b.status = 'cancelled'
  return success('/api/client/batches/' + b.id + '/checkpoint', b, { client })
}
before(async () => {
  assert.match(databaseName, /^shop_auth_verify_[a-f0-9]{32}$/)
  await adminPool.query('CREATE DATABASE ' + databaseName)
  const envFile = path.join(temp, '.env')
  await writeFile(
    envFile,
    (await readFile(configFile, 'utf8')).replace(/^PGDATABASE=.*$/m, 'PGDATABASE=' + databaseName)
  )
  pool = createReportPool(envFile)
  await migrate(pool)
  // Simulate an existing installation with the original two-type constraint.
  await pool.query(`ALTER TABLE shop_reports."报表导入" DROP CONSTRAINT "报表类型有效";
    ALTER TABLE shop_reports."报表导入" ADD CONSTRAINT imports_report_type_check CHECK("报表类型" IN ('product','content'));
    DELETE FROM shop_reports."结构迁移" WHERE "版本"=2;`)
  await migrate(pool)
  await migrate(pool)
  await bootstrap(pool, {
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: password,
    INITIAL_CLIENT_USERNAME: 'owner',
    INITIAL_CLIENT_PASSWORD: password
  })
  server = createApp({ pool, storageRoot: temp, publicOrigin: 'http://127.0.0.1:8788' })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = 'http://127.0.0.1:' + server.address().port
  const response = await send(
    '/api/admin/login',
    { username: 'admin', password },
    { headers: { origin: 'http://127.0.0.1:8788' } }
  )
  assert.equal(response.status, 200)
  cookie = response.headers.get('set-cookie').split(';')[0]
  csrf = response.value.result.csrfToken
})
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve))
  await pool?.end()
  await adminPool.query('DROP DATABASE ' + databaseName + ' WITH (FORCE)')
  await adminPool.end()
})

test('Web admin login, CSRF protection and client account creation', async () => {
  assert.equal(
    (
      await send(
        '/api/admin/login',
        { username: 'admin', password },
        { headers: { origin: 'https://foreign.invalid' } }
      )
    ).status,
    403
  )
  assert.equal(
    (await send('/api/admin/accounts', { username: 'bad', password }, { headers: { cookie } }))
      .status,
    403
  )
  await success(
    '/api/admin/accounts',
    { username: 'other', displayName: 'Other', password },
    { admin: true }
  )
  assert.equal((await send('/api/client/session')).status, 401)
})
test('first login binds one device and denies a second computer', async () => {
  owner = await login('owner', first)
  const mismatch = await challenge('owner', second)
  const denied = await send('/api/client/login', mismatch)
  assert.equal(denied.status, 403)
  assert.equal(denied.value.error.code, 'DEVICE_BOUND')
  other = await login('other', third)
  assert.equal(
    (await success('/api/client/session', undefined, { client: owner })).user.username,
    'owner'
  )
})
test('signed sessions survive server restart; copied token and replay fail', async () => {
  await new Promise((resolve) => server.close(resolve))
  server = createApp({ pool, storageRoot: temp })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = 'http://127.0.0.1:' + server.address().port
  assert.equal(
    (await success('/api/client/session', undefined, { client: owner })).user.username,
    'owner'
  )
  assert.equal(
    (await send('/api/client/session', undefined, { client: owner, key: second })).status,
    401
  )
  const nonce = randomBytes(20).toString('hex')
  await success('/api/client/session', undefined, { client: owner, nonce })
  assert.equal((await send('/api/client/session', undefined, { client: owner, nonce })).status, 401)
})
test('shop metadata and batch access are isolated by account', async () => {
  const shop = { storeName: '测试店铺', startUrl: 'https://myseller.taobao.com/', remark: '' }
  await success('/api/client/shops/' + storeId, shop, { client: owner, method: 'PUT' })
  await success(
    '/api/client/shops/' + otherStore,
    { ...shop, storeName: '另一店铺' },
    { client: other, method: 'PUT' }
  )
  assert.equal((await success('/api/client/shops', undefined, { client: owner })).length, 1)
  assert.equal(
    (await send('/api/client/shops/' + storeId, shop, { client: other, method: 'PUT' })).status,
    404
  )
  assert.equal(
    (
      await send(
        '/api/client/batches',
        { storeIds: [storeId], reportDate: '2026-01-02' },
        { client: other }
      )
    ).status,
    404
  )
  batch = await newBatch(owner, storeId)
  assert.deepEqual(
    batch.shops[0].tasks.map((task) => task.reportType),
    ['product', 'content', 'site_cost_ratio']
  )
  assert.equal(
    (await send('/api/client/batches/' + batch.id + '/lease', {}, { client: other })).status,
    404
  )
  assert.equal(
    (
      await send(
        '/api/client/batches/' + batch.id + '/tasks/' + batch.shops[0].tasks[0].id + '/csv',
        csv,
        { client: other }
      )
    ).status,
    404
  )
})
test('server parses CSV, preserves all fields, imports idempotently and checks byte identity', async () => {
  const task = batch.shops[0].tasks[0],
    route = '/api/client/batches/' + batch.id + '/tasks/' + task.id + '/csv'
  assert.equal((await success(route, csv, { client: owner })).rowCount, 1)
  assert.equal((await success(route, csv, { client: owner })).skipped, true)
  assert.equal(
    (await send(route, Buffer.from(csv.toString().replace('12.30', '99.00')), { client: owner }))
      .value.error.code,
    'ARTIFACT_HASH_MISMATCH'
  )
  const rows = (
    await pool.query('SELECT "消耗" FROM shop_reports."商品报表" WHERE "导入编号"=$1', [task.id])
  ).rows
  assert.equal(rows[0]['消耗'], '12.30')
  const preview = await success('/api/admin/reports/' + task.id + '/data', undefined, {
    admin: true
  })
  assert.deepEqual(preview.columnKeys, ['日期', '推广ID', '计划ID', '消耗'])
  assert.deepEqual(preview.rows[0], {
    日期: '2026-01-02',
    推广ID: '100',
    计划ID: '200',
    消耗: '12.30'
  })
  assert.equal(
    (await send('/api/client/reports/' + task.id + '/csv', undefined, { client: other })).status,
    404
  )
  assert.equal(
    (await send('/api/client/reports/' + task.id + '/csv', undefined, { client: owner })).value,
    csv.toString()
  )
  const files = await readdir(path.join(temp, 'reports', owner.user.id))
  assert.deepEqual(files, ['测试店铺_2026-01-02_商品报表.csv'])
  task.status = 'imported'
  await finishBatch(owner, batch)
})
test('invalid CSV rolls back; zero-row reports overwrite previous data', async () => {
  const b = await newBatch(owner, storeId),
    task = b.shops[0].tasks[0],
    route = '/api/client/batches/' + b.id + '/tasks/' + task.id + '/csv'
  assert.equal(
    (
      await send(route, Buffer.from(csv.toString().replace('2026-01-02', '2026-01-03')), {
        client: owner
      })
    ).status,
    400
  )
  assert.equal(
    Number(
      (
        await pool.query('SELECT count(*) FROM shop_reports."商品报表" WHERE "店铺编号"=$1', [
          storeId
        ])
      ).rows[0].count
    ),
    1
  )
  await pool.query(
    `CREATE FUNCTION shop_reports.reject_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."推广ID"='reject' THEN RAISE EXCEPTION 'fixture rejection'; END IF; RETURN NEW; END $$;CREATE TRIGGER fixture_reject BEFORE INSERT ON shop_reports."商品报表" FOR EACH ROW EXECUTE FUNCTION shop_reports.reject_fixture();`
  )
  assert.equal(
    (await send(route, Buffer.from(csv.toString().replace(',100,', ',reject,')), { client: owner }))
      .status,
    500
  )
  assert.equal(
    (
      await pool.query(
        'SELECT count(*)::int AS count FROM shop_reports."商品报表" WHERE "店铺编号"=$1',
        [storeId]
      )
    ).rows[0].count,
    1
  )
  assert.equal(
    (await pool.query('SELECT 1 FROM shop_reports."报表导入" WHERE "编号"=$1', [task.id])).rowCount,
    0
  )
  await pool.query(
    'DROP TRIGGER fixture_reject ON shop_reports."商品报表";DROP FUNCTION shop_reports.reject_fixture()'
  )
  assert.equal((await success(route, csvEmpty, { client: owner })).rowCount, 0)
  assert.equal(
    Number(
      (
        await pool.query('SELECT count(*) FROM shop_reports."商品报表" WHERE "店铺编号"=$1', [
          storeId
        ])
      ).rows[0].count
    ),
    0
  )
  await finishBatch(owner, b)
})
test('replaying an old import cannot republish a superseded CSV', async () => {
  const restored = await success(
    '/api/client/batches/' + batch.id + '/resume',
    {},
    { client: owner }
  )
  const old = await success(
    '/api/client/batches/' + batch.id + '/tasks/' + batch.shops[0].tasks[0].id + '/csv',
    csv,
    { client: owner }
  )
  assert.equal(old.skipped, true)
  assert.equal(old.current, false)
  assert.equal(
    await readFile(
      path.join(temp, 'reports', owner.user.id, '测试店铺_2026-01-02_商品报表.csv'),
      'utf8'
    ),
    csvEmpty.toString()
  )
  await finishBatch(owner, restored)
})
test('site cost ratio imports independently, resumes, and supports zero-row overwrite', async () => {
  const b = await newBatch(owner, storeId)
  const task = b.shops[0].tasks.find((value) => value.reportType === 'site_cost_ratio')
  const route = '/api/client/batches/' + b.id + '/tasks/' + task.id + '/csv'
  const bytes = Buffer.from(
    '日期,主体ID,主体类型,主体名称,花费,全站净费比（含预售）,全站净成交金额（含预售）\r\n2026-01-02,100,商品,测试商品,56.39,0.20905,269.75\r\n'
  )
  assert.equal((await success(route, bytes, { client: owner })).rowCount, 1)
  assert.equal((await success(route, bytes, { client: owner })).skipped, true)
  const row = (await pool.query('SELECT * FROM shop_reports."报表导入" WHERE "编号"=$1', [task.id]))
    .rows[0]
  assert.equal(row.report_type, 'site_cost_ratio')
  assert.equal(row.config.unifyType, 'real_whole_site')
  assert.deepEqual(row.config.queryDomains, ['promotion', 'date'])
  assert.equal(
    await readFile(
      path.join(temp, 'reports', owner.user.id, '测试店铺_2026-01-02_全站费比模式报表.csv'),
      'utf8'
    ),
    bytes.toString()
  )
  assert.equal(
    (await send('/api/client/reports/' + task.id + '/csv', undefined, { client: other })).status,
    404
  )
  await finishBatch(owner, b)
  const resumed = await success('/api/client/batches/' + b.id + '/resume', {}, { client: owner })
  assert.equal(
    resumed.shops[0].tasks.find((value) => value.reportType === 'site_cost_ratio').id,
    task.id
  )
  await finishBatch(owner, resumed)
  const next = await newBatch(owner, storeId)
  const nextTask = next.shops[0].tasks.find((value) => value.reportType === 'site_cost_ratio')
  const empty = Buffer.from(bytes.toString().split('\r\n')[0] + '\r\n')
  assert.equal(
    (
      await success('/api/client/batches/' + next.id + '/tasks/' + nextTask.id + '/csv', empty, {
        client: owner
      })
    ).rowCount,
    0
  )
  assert.equal(
    (await pool.query('SELECT 1 FROM shop_reports."全站费比报表" WHERE "店铺编号"=$1', [storeId]))
      .rowCount,
    0
  )
  assert.equal(
    (
      await pool.query(
        'SELECT 1 FROM shop_reports."报表日期索引" WHERE "店铺编号"=$1 AND "报表类型"=\'product\'',
        [storeId]
      )
    ).rowCount,
    1
  )
  await finishBatch(owner, next)
})
test('date ranges validate, persist, import by day and overwrite overlapping partitions atomically', async () => {
  for (const range of [
    { startDate: '2026-01-04', endDate: '2026-01-02' },
    { startDate: '2026-02-30', endDate: '2026-03-01' },
    { startDate: '2026-01-02' },
    { startDate: '2026-01-02', endDate: '9999-01-01' }
  ]) {
    assert.equal(
      (await send('/api/client/batches', { ...range, storeIds: [storeId] }, { client: owner }))
        .status,
      400
    )
  }
  const input = {
    id: randomUUID(),
    startDate: '2026-01-02',
    endDate: '2026-01-04',
    storeIds: [storeId]
  }
  const a = await success('/api/client/batches', input, { client: owner })
  assert.equal(a.startDate, input.startDate)
  assert.equal(a.endDate, input.endDate)
  assert.equal((await success('/api/client/batches', input, { client: owner })).id, a.id)
  assert.equal(
    (await send('/api/client/batches', { ...input, endDate: '2026-01-03' }, { client: owner }))
      .status,
    409
  )
  assert.equal(
    (
      await send(
        '/api/client/batches/' + a.id + '/checkpoint',
        { ...a, endDate: '2026-01-03' },
        { client: owner }
      )
    ).status,
    409
  )
  const route = (b, type = 'product') =>
    '/api/client/batches/' +
    b.id +
    '/tasks/' +
    b.shops[0].tasks.find((t) => t.reportType === type).id +
    '/csv'
  const header = '日期,推广ID,计划ID,消耗\r\n'
  const bytes = Buffer.from(
    header + '2026-01-02,100,200,1\r\n2026-01-03,100,200,2\r\n2026-01-04,100,200,3\r\n'
  )
  assert.equal(
    (await send(route(a), Buffer.from(header + '2026-01-05,100,200,9\r\n'), { client: owner }))
      .status,
    400
  )
  assert.equal((await success(route(a), bytes, { client: owner })).rowCount, 3)
  assert.equal((await success(route(a), bytes, { client: owner })).skipped, true)
  const reportId = a.shops[0].tasks.find((task) => task.reportType === 'product').id
  const currentReports = () => success('/api/admin/reports', undefined, { admin: true })
  assert.equal((await currentReports()).filter((row) => row.id === reportId).length, 1)
  const ownerReports = await success('/api/admin/reports?accountId=' + owner.user.id, undefined, {
    admin: true
  })
  assert.equal(ownerReports.filter((row) => row.id === reportId).length, 1)
  assert.ok(ownerReports.every((row) => row.account_id === owner.user.id))
  const file = path.join(
    temp,
    'reports',
    owner.user.id,
    '测试店铺_2026-01-02_至_2026-01-04_商品报表.csv'
  )
  assert.equal(await readFile(file, 'utf8'), bytes.toString())
  await finishBatch(owner, a)

  const b = await success(
    '/api/client/batches',
    { ...input, id: randomUUID(), endDate: '2026-01-03' },
    { client: owner }
  )
  const replacement = Buffer.from(header + '2026-01-02,100,200,8\r\n')
  await success(route(b), replacement, { client: owner })
  await success(route(b, 'content'), replacement, { client: owner })
  const rows = (
    await pool.query(
      'SELECT "日期" AS "报表日期","消耗" FROM shop_reports."商品报表" WHERE "店铺编号"=$1 ORDER BY "日期"',
      [storeId]
    )
  ).rows
  assert.deepEqual(
    rows.map((r) => r.report_date),
    ['2026-01-02', '2026-01-04']
  )
  assert.equal(rows[0]['消耗'], '8')
  // The original range still owns January 4, so it remains visible exactly once.
  assert.equal((await currentReports()).filter((row) => row.id === reportId).length, 1)
  await finishBatch(owner, b)

  const resumed = await success('/api/client/batches/' + a.id + '/resume', {}, { client: owner })
  assert.equal(resumed.endDate, '2026-01-04')
  assert.equal((await success(route(a), bytes, { client: owner })).current, false)
  assert.equal(
    (await send(route(a, 'content'), bytes, { client: owner })).value.error.code,
    'NEWER_REPORT_EXISTS'
  )
  await finishBatch(owner, resumed)

  const c = await success('/api/client/batches', { ...input, id: randomUUID() }, { client: owner })
  assert.equal((await success(route(c), Buffer.from(header), { client: owner })).rowCount, 0)
  assert.equal(
    (await pool.query('SELECT 1 FROM shop_reports."商品报表" WHERE "店铺编号"=$1', [storeId]))
      .rowCount,
    0
  )
  assert.equal(
    (
      await pool.query('SELECT 1 FROM shop_reports."报表日期索引" WHERE "导入编号"=$1', [
        c.shops[0].tasks[0].id
      ])
    ).rowCount,
    3
  )
  const listed = await currentReports()
  assert.equal(listed.filter((row) => row.id === reportId).length, 0)
  const emptyReportId = c.shops[0].tasks.find((task) => task.reportType === 'product').id
  assert.equal(listed.filter((row) => row.id === emptyReportId).length, 1)
  assert.equal(new Set(listed.map((row) => row.id)).size, listed.length)
  await finishBatch(owner, c)
})

test('historical two-report checkpoints remain valid and cannot gain unrequested tasks', async () => {
  const b = await newBatch(owner, storeId)
  delete b.startDate
  delete b.endDate
  b.shops[0].tasks = b.shops[0].tasks.filter((task) => task.reportType !== 'site_cost_ratio')
  await pool.query('UPDATE server_app."采集批次" SET "任务内容"=$2::jsonb WHERE "编号"=$1', [
    b.id,
    JSON.stringify(b)
  ])
  const forged = structuredClone(b)
  forged.shops[0].tasks.push({
    id: randomUUID(),
    reportType: 'site_cost_ratio',
    status: 'pending',
    attempt: 1
  })
  assert.equal(
    (await send('/api/client/batches/' + b.id + '/checkpoint', forged, { client: owner })).status,
    400
  )
  await finishBatch(owner, b)
  const resumed = await success('/api/client/batches/' + b.id + '/resume', {}, { client: owner })
  assert.deepEqual(
    resumed.shops[0].tasks.map((task) => task.reportType),
    ['product', 'content']
  )
  await finishBatch(owner, resumed)
})
test('expired batch leases reject writes until explicitly resumed', async () => {
  const b = await newBatch(owner, storeId)
  await pool.query(
    'UPDATE server_app."采集批次" SET "租约到期时间"=now()-interval \'1 second\' WHERE "编号"=$1',
    [b.id]
  )
  assert.equal(
    (await send('/api/client/batches/' + b.id + '/lease', {}, { client: owner })).status,
    409
  )
  assert.equal(
    (
      await send('/api/client/batches/' + b.id + '/tasks/' + b.shops[0].tasks[0].id + '/csv', csv, {
        client: owner
      })
    ).status,
    409
  )
  const resumed = await success('/api/client/batches/' + b.id + '/resume', {}, { client: owner })
  await finishBatch(owner, resumed)
})
test('unknown platform creation outcome requires explicit recreation on resume', async () => {
  const b = await newBatch(owner, storeId),
    id = b.shops[0].tasks[0].id
  b.shops[0].tasks[0].status = 'creating'
  await success('/api/client/batches/' + b.id + '/checkpoint', b, { client: owner })
  await finishBatch(owner, b)
  let resumed = await success('/api/client/batches/' + b.id + '/resume', {}, { client: owner })
  assert.equal(resumed.shops[0].tasks[0].id, id)
  assert.equal(resumed.shops[0].tasks[0].errorCode, 'REPORT_CREATION_UNCERTAIN')
  await finishBatch(owner, resumed)
  resumed = await success(
    '/api/client/batches/' + b.id + '/resume',
    { recreateUncertain: true },
    { client: owner }
  )
  assert.notEqual(resumed.shops[0].tasks[0].id, id)
  await finishBatch(owner, resumed)
})
test('forged imported checkpoint is rejected and only one active batch is allowed', async () => {
  const b = await newBatch(owner, storeId)
  assert.equal(
    (
      await send(
        '/api/client/batches',
        { storeIds: [storeId], reportDate: '2026-01-02' },
        { client: owner }
      )
    ).status,
    409
  )
  b.shops[0].tasks[0].status = 'imported'
  assert.equal(
    (await send('/api/client/batches/' + b.id + '/checkpoint', b, { client: owner })).status,
    409
  )
  b.shops[0].tasks[0].status = 'pending'
  await finishBatch(owner, b)
})
test('rejecting a change preserves the old device; approving revokes old sessions and leases', async () => {
  let req = await success('/api/client/device-change', {
    ...(await challenge('owner', second)),
    reason: '更换办公电脑'
  })
  await success(
    '/api/admin/device-changes/' + req.id + '/reject',
    { reason: '核实后再申请' },
    { admin: true }
  )
  assert.equal((await success('/api/client/device-change/status', req)).status, 'rejected')
  await success('/api/client/session', undefined, { client: owner })
  const b = await newBatch(owner, storeId)
  req = await success('/api/client/device-change', {
    ...(await challenge('owner', second)),
    reason: '已核实'
  })
  assert.equal((await send('/api/client/login', await challenge('owner', second))).status, 403)
  await success('/api/admin/device-changes/' + req.id + '/approve', {}, { admin: true })
  assert.equal((await send('/api/client/session', undefined, { client: owner })).status, 401)
  assert.equal(
    (
      await send('/api/client/batches/' + b.id + '/tasks/' + b.shops[0].tasks[0].id + '/csv', csv, {
        client: owner
      })
    ).status,
    401
  )
  owner = await login('owner', second)
  assert.equal((await success('/api/client/device-change/status', req)).status, 'approved')
  assert.equal((await send('/api/client/login', await challenge('owner', first))).status, 403)
})
test('disabled account and password reset revoke access without clearing binding', async () => {
  await success(
    '/api/admin/accounts/' + other.user.id + '/status',
    { enabled: false },
    { admin: true }
  )
  assert.equal((await send('/api/client/session', undefined, { client: other })).status, 401)
  await success(
    '/api/admin/accounts/' + other.user.id + '/status',
    { enabled: true },
    { admin: true }
  )
  other = await login('other', third)
  await success('/api/admin/accounts/' + other.user.id + '/password', { password }, { admin: true })
  assert.equal((await send('/api/client/session', undefined, { client: other })).status, 401)
  assert.equal((await send('/api/client/login', await challenge('other', first))).status, 403)
})
test('concurrent first logins cannot bind two computers', async () => {
  await success('/api/admin/accounts', { username: 'race', password }, { admin: true })
  const proofs = await Promise.all([
    challenge('race', device('race-a')),
    challenge('race', device('race-b'))
  ])
  const responses = await Promise.all(proofs.map((proof) => send('/api/client/login', proof)))
  assert.equal(responses.filter((r) => r.status === 200).length, 1)
})
test('admin sees all current report owners and parsed preview data', async () => {
  const rows = await success('/api/admin/reports', undefined, { admin: true })
  assert.ok(rows.length)
  assert.ok(rows.every((row) => row.account_id))
  assert.ok(rows.every((row) => row.report_date === '2026-01-02'))
  const data = await success(
    '/api/admin/reports/' + batch.shops[0].tasks[0].id + '/data',
    undefined,
    { admin: true }
  )
  assert.equal(data.headers[0], '日期')
})
