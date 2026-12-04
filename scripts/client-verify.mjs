import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { crc32 } from 'node:zlib'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createReportPool } from '../server/src/report-repository.mjs'
import { bootstrap as initializeAccounts, migrate } from '../server/src/database.mjs'
import { createApp } from '../server/src/app.mjs'
import { createBatch, updateBatch } from '../server/src/collection.mjs'
import { reviewDeviceChange } from '../server/src/auth.mjs'
import { AlimamaReportClient } from '../src/main/services/reports/engine/alimama-report-client.mjs'
import { reportFileName } from '../src/main/services/reports/report-files.mjs'
const root = fileURLToPath(new URL('../', import.meta.url))
const temporary = await mkdtemp(path.join(os.tmpdir(), 'shop-client-verify-'))
const envFile = path.join(temporary, '.env'),
  databaseName = 'shop_client_verify_' + randomUUID().replaceAll('-', '')
const admin = createReportPool(path.join(root, 'server', '.env'))
const password = randomBytes(24).toString('hex')
let pool, server, base, application, connection, processExited
const checks = []
const pass = (name) => {
  checks.push(name)
  console.log('PASS ' + name)
}
function zipFixture(csv) {
  const name = Buffer.from('report.csv')
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt32LE(crc32(csv), 14)
  local.writeUInt32LE(csv.length, 18)
  local.writeUInt32LE(csv.length, 22)
  local.writeUInt16LE(name.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt32LE(crc32(csv), 16)
  central.writeUInt32LE(csv.length, 20)
  central.writeUInt32LE(csv.length, 24)
  central.writeUInt16LE(name.length, 28)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + name.length, 12)
  end.writeUInt32LE(local.length + name.length + csv.length, 16)
  return Buffer.concat([local, name, csv, central, name, end])
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}
async function connect(url) {
  const socket = new WebSocket(url)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  let id = 0
  const pending = new Map()
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    pending.get(message.id)?.(message)
  })
  socket.addEventListener('close', () => {
    for (const callback of pending.values()) callback({ error: { message: 'Connection closed' } })
  })
  return {
    socket,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const callId = ++id
        const timer = setTimeout(() => reject(new Error(method + ' timeout')), 45000)
        pending.set(callId, ({ result, error }) => {
          clearTimeout(timer)
          pending.delete(callId)
          if (error || result?.exceptionDetails)
            reject(new Error(JSON.stringify(error ?? result.exceptionDetails)))
          else resolve(result)
        })
        socket.send(JSON.stringify({ id: callId, method, params }))
      })
    }
  }
}
async function evaluate(client, expression) {
  return (
    await client.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  ).result.value
}
const api = (name, ...args) =>
  evaluate(connection, 'window.shopApi.' + name + '(...' + JSON.stringify(args) + ')')
async function waitFor(check, timeout = 60000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error('Verification condition timed out')
}
let appData = path.join(temporary, 'app-data')
const debugPort = await freePort()
const bootstrap = path.join(temporary, 'bootstrap.cjs')
async function startApp() {
  application = spawn(path.join(root, 'node_modules/electron/dist/electron.exe'), [bootstrap], {
    cwd: root,
    windowsHide: true,
    env: {
      ...process.env,
      ELECTRON_RENDERER_URL: '',
      SHOP_VERIFY_ROOT: appData,
      SHOP_VERIFY_MAIN: path.join(root, 'out/main/index.js'),
      SHOP_VERIFY_PORT: String(debugPort),
      SERVER_URL: base,
      SHOP_VERIFY_ADMIN: base
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  application.stdout.resume()
  application.stderr.resume()
  processExited = new Promise((resolve) => application.once('exit', resolve))
  const target = await waitFor(async () => {
    try {
      const targets = await fetch('http://127.0.0.1:' + debugPort + '/json/list').then((response) =>
        response.json()
      )
      return targets.find((item) => item.type === 'page' && item.url.startsWith('file:'))
    } catch {
      return null
    }
  }, 20000)
  connection = await connect(target.webSocketDebuggerUrl)
  await waitFor(() =>
    evaluate(connection, 'typeof window.shopApi?.getCollectionState === "function"')
  )
}
async function closeApp() {
  if (!connection) return
  void connection.send('Browser.close').catch(() => {})
  let timer
  try {
    await Promise.race([
      processExited,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('App did not close')), 15000)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
  connection.socket.close()
  connection = undefined
}

async function startServer(port = 0) {
  if (!port) port = await freePort()
  server = createApp({
    pool,
    storageRoot: path.join(temporary, 'server-data'),
    publicOrigin: 'http://127.0.0.1:' + port
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  base = 'http://127.0.0.1:' + server.address().port
}
async function screenshot(name) {
  const result = await connection.send('Page.captureScreenshot', { format: 'png' })
  await mkdir(path.join(root, 'verification'), { recursive: true })
  await writeFile(
    path.join(root, 'verification', name + '.png'),
    Buffer.from(result.data, 'base64')
  )
}
try {
  assert.match(databaseName, /^shop_client_verify_[a-f0-9]{32}$/)
  await admin.query('CREATE DATABASE ' + databaseName)
  await writeFile(
    envFile,
    (await readFile(path.join(root, 'server', '.env'), 'utf8')).replace(
      /^PGDATABASE=.*$/m,
      'PGDATABASE=' + databaseName
    )
  )
  pool = createReportPool(envFile)
  await migrate(pool)
  await initializeAccounts(pool, {
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: password,
    INITIAL_CLIENT_USERNAME: 'owner',
    INITIAL_CLIENT_PASSWORD: password
  })
  await startServer()
  await mkdir(appData, { recursive: true })
  await writeFile(
    bootstrap,
    `const {app}=require('electron');app.setPath('userData',process.env.SHOP_VERIFY_ROOT);app.commandLine.appendSwitch('remote-debugging-address','127.0.0.1');app.commandLine.appendSwitch('remote-debugging-port',process.env.SHOP_VERIFY_PORT);require(process.env.SHOP_VERIFY_MAIN);app.whenReady().then(()=>{global.adminVerificationWindow=new(require('electron').BrowserWindow)({show:false,width:1280,height:850,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,offscreen:true,backgroundThrottling:false}});global.adminVerificationWindow.loadURL(process.env.SHOP_VERIFY_ADMIN+'/admin')});`
  )
  await startApp()
  await waitFor(() =>
    evaluate(connection, `document.querySelector('.login-form button')?.disabled===false`)
  )
  await screenshot('client-login')
  assert.equal((await api('getAuthState')).status, 'signedOut')
  await assert.rejects(api('listStores'))
  pass('native login screen blocks business IPC before authentication')
  const adminTarget = await waitFor(async () => {
    const targets = await fetch('http://127.0.0.1:' + debugPort + '/json/list').then((r) =>
      r.json()
    )
    return targets.find((t) => t.url === base + '/admin')
  })
  const adminPage = await connect(adminTarget.webSocketDebuggerUrl)
  await waitFor(() =>
    evaluate(adminPage, `typeof document.querySelector('#login-form')?.requestSubmit==='function'`)
  )
  await evaluate(
    adminPage,
    `document.querySelector('#login-form input[name=username]').value='admin';document.querySelector('#login-form input[name=password]').value=${JSON.stringify(password)};document.querySelector('#login-form').requestSubmit();`
  )
  await waitFor(() =>
    evaluate(
      adminPage,
      `document.querySelector('#workspace')?.hidden===false&&document.querySelectorAll('#accounts-table tbody tr').length>=2`
    )
  )
  await evaluate(
    adminPage,
    `document.querySelector('#create-form input[name=username]').value='web-created';document.querySelector('#create-form input[name=displayName]').value='Web 创建验证';document.querySelector('#create-form input[name=password]').value=${JSON.stringify(password)};document.querySelector('#create-form').requestSubmit();`
  )
  await waitFor(async () =>
    Boolean(
      (await pool.query('SELECT 1 FROM server_app."账号" WHERE "用户名"=\'web-created\'')).rowCount
    )
  )
  await waitFor(() =>
    evaluate(
      adminPage,
      `[...document.querySelectorAll('#accounts-table tbody tr')].some(row=>row.cells[0].textContent==='web-created')`
    )
  )
  await evaluate(
    adminPage,
    `[...document.querySelectorAll('#accounts-table tbody tr')].find(row=>row.cells[0].textContent==='web-created').querySelectorAll('button')[1].click()`
  )
  await waitFor(() => evaluate(adminPage, `document.querySelector('#password-dialog').open===true`))
  assert.equal(
    await evaluate(adminPage, `document.querySelector('#password-form input').type`),
    'password'
  )
  await evaluate(
    adminPage,
    `document.querySelector('#password-form input').value=${JSON.stringify(password)};document.querySelector('#password-form').requestSubmit()`
  )
  await waitFor(() =>
    evaluate(adminPage, `document.querySelector('#password-dialog').open===false`)
  )
  const webShot = await adminPage.send('Page.captureScreenshot', { format: 'png' })
  await mkdir(path.join(root, 'verification'), { recursive: true })
  await writeFile(
    path.join(root, 'verification/admin-accounts.png'),
    Buffer.from(webShot.data, 'base64')
  )
  adminPage.socket.close()
  pass(
    'Web admin renders, signs in with its cookie and creates a business account through the form'
  )

  assert.equal((await api('login', 'owner', password)).status, 'authenticated')
  // Update the LoginGate through its public event; auth IPC must not expose tokens or keys.
  assert.equal('token' in (await api('getAuthState')), false)
  const identityBytes = await readFile(path.join(appData, 'client-identity.bin'))
  assert.ok(!identityBytes.includes(Buffer.from('PRIVATE KEY')))
  const owner = (await pool.query('SELECT * FROM server_app."账号" WHERE "用户名"=\'owner\''))
    .rows[0]
  const profileId = owner.bound_device_id
  const profileRoot = path.join(temporary, '店铺 Profile 根目录')
  await api('setDefaultProfileRoot', profileRoot)
  const stores = []
  for (const storeName of ['串行验证甲店', '串行验证乙店'])
    stores.push(
      await api('createStore', { storeName, platform: 'qianniu', profilePathMode: 'default' })
    )
  for (const store of stores) {
    assert.equal(store.profilePath, path.join(profileRoot, store.storeName))
    assert.deepEqual(await readdir(store.profilePath), [])
  }
  const duplicate = await api('createStore', {
    storeName: stores[0].storeName,
    platform: 'qianniu',
    profilePathMode: 'default'
  })
  assert.equal(path.dirname(duplicate.profilePath), profileRoot)
  assert.notEqual(duplicate.profilePath, stores[0].profilePath)
  await api('deleteStore', duplicate.id)
  const occupied = path.join(profileRoot, '已有资料')
  await mkdir(occupied)
  await writeFile(path.join(occupied, '保留.txt'), 'existing profile data')
  for (const [storeName, expectedFolder] of [
    ['已有资料', null],
    ['CON', '_CON'],
    ['../特殊:店铺', '.._特殊_店铺']
  ]) {
    const created = await api('createStore', {
      storeName,
      platform: 'qianniu',
      profilePathMode: 'default'
    })
    assert.equal(path.dirname(created.profilePath), profileRoot)
    if (expectedFolder) assert.equal(path.basename(created.profilePath), expectedFolder)
    else assert.notEqual(created.profilePath, occupied)
    await api('deleteStore', created.id)
  }
  assert.equal(await readFile(path.join(occupied, '保留.txt'), 'utf8'), 'existing profile data')
  pass('default Profile root creates named shop folders and isolates collisions and reserved names')
  assert.equal(
    (
      await pool.query(
        'SELECT count(*)::int AS count FROM server_app."店铺" WHERE "账号编号"=$1 AND NOT "已归档"',
        [owner.id]
      )
    ).rows[0].count,
    2
  )
  await closeApp()
  await startApp()
  await waitFor(async () => {
    try {
      return (
        (await api('getAuthState')).status === 'authenticated' &&
        (await api('listStores')).length === 2
      )
    } catch {
      return false
    }
  })
  assert.equal(
    (await pool.query('SELECT "绑定设备编号" FROM server_app."账号" WHERE "编号"=$1', [owner.id]))
      .rows[0].bound_device_id,
    profileId
  )
  pass('encrypted device identity and signed session restore after closing and restarting Electron')
  await api('logout')
  assert.equal((await api('login', 'web-created', password)).status, 'authenticated')
  assert.equal((await api('listStores')).length, 0)
  assert.equal((await api('getCollectionState')).batches.length, 0)
  assert.equal((await api('listLaunchHistory')).length, 0)
  await assert.rejects(api('openProfileDirectory', stores[0].id))
  await api('logout')
  await api('login', 'owner', password)
  assert.equal((await api('listStores')).length, 2)
  pass('switching desktop accounts isolates local shops, history, batches and profile access')
  const csvFixture = Buffer.from('日期,指标\n2026-11-29,queue\n'),
    archive = zipFixture(csvFixture),
    engineOutput = path.join(temporary, 'download')
  const reportClient = new AlimamaReportClient({
    session: {
      cookieJar: { getCookieString: async () => '' },
      csrfId: 'fixture',
      loginPointId: 'fixture'
    },
    fetchImpl: async () => new Response(archive)
  })
  const downloaded = await reportClient.downloadAndValidate({
    downloadUrl: 'https://reports.example.com/report.zip',
    outputDir: engineOutput,
    fileStem: 'fixture',
    expectedStartDate: '2026-11-29',
    expectedEndDate: '2026-11-29'
  })
  assert.equal('zipPath' in downloaded, false)
  assert.deepEqual(await readFile(downloaded.csvPath), csvFixture)
  assert.deepEqual(await readdir(engineOutput), ['fixture.csv'])
  const corrupt = Buffer.from(archive)
  corrupt[40] ^= 1
  reportClient.fetchImpl = async () => new Response(corrupt)
  await assert.rejects(
    reportClient.downloadAndValidate({
      downloadUrl: 'https://reports.example.com/bad.zip',
      outputDir: engineOutput,
      fileStem: 'bad'
    })
  )
  assert.deepEqual(await readdir(engineOutput), ['fixture.csv'])
  pass('platform archive is validated in memory and only CSV is stored')
  await closeApp()
  const session = (
    await pool.query(
      'SELECT * FROM server_app."登录会话" WHERE "账号编号"=$1 AND "登录渠道"=\'client\' AND "撤销时间" IS NULL ORDER BY "创建时间" DESC LIMIT 1',
      [owner.id]
    )
  ).rows[0]
  const ctx = {
    accountId: owner.id,
    deviceId: profileId,
    revision: session.revision,
    sessionId: session.id
  }
  const batch = await createBatch(pool, ctx, {
    reportDate: '2026-11-29',
    startDate: '2026-11-29',
    endDate: '2026-11-30',
    storeIds: stores.map((s) => s.id)
  })
  const rangeFixture = Buffer.from('日期,指标\n2026-11-29,queue\n2026-11-30,queue\n')
  const reportRoot = path.join(appData, 'accounts', owner.id, 'reports')
  await mkdir(reportRoot, { recursive: true })
  const pendingRoot = path.join(path.dirname(reportRoot), 'report-checkpoints')
  await mkdir(pendingRoot, { recursive: true })
  for (const shop of batch.shops)
    for (const task of shop.tasks) {
      task.status = 'downloaded'
      task.artifact = {
        csvPath: path.join(pendingRoot, task.id + '.csv'),
        csvSha256: createHash('sha256').update(rangeFixture).digest('hex'),
        encoding: 'UTF-8',
        columns: 2,
        rows: 2
      }
      await writeFile(task.artifact.csvPath, rangeFixture)
    }
  await updateBatch(pool, ctx, batch.id, batch)
  const db = new DatabaseSync(path.join(appData, 'shop-multi-open.sqlite'))
  db.prepare(
    'INSERT INTO collection_batches(id,created_at,status,payload,owner_id) VALUES(?,?,?,?,?)'
  ).run(batch.id, batch.createdAt, 'running', JSON.stringify(batch), owner.id)
  db.close()
  await pool.query(
    `CREATE FUNCTION shop_reports.delay_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."指标"='queue' THEN PERFORM pg_sleep(0.2); END IF; RETURN NEW; END $$;`
  )
  for (const table of ['商品报表', '内容报表', '全站费比报表'])
    await pool.query(
      `CREATE TRIGGER fixture_delay BEFORE INSERT ON shop_reports."${table}" FOR EACH ROW EXECUTE FUNCTION shop_reports.delay_fixture()`
    )
  await startApp()
  await waitFor(async () => {
    try {
      return (
        (await api('getAuthState')).status === 'authenticated' &&
        (await api('getCollectionState')).batches.length
      )
    } catch {
      return false
    }
  })
  await api('retryCollection', batch.id)
  let state
  await waitFor(async () => {
    state = await api('getCollectionState')
    const saved = state.batches.find((b) => b.id === batch.id)
    assert.ok(saved.shops.filter((s) => s.status === 'running').length <= 1)
    if (saved.shops[1].status === 'running') assert.equal(saved.shops[0].status, 'completed')
    return !state.active
  })
  const completed = state.batches.find((b) => b.id === batch.id)
  assert.equal(completed.status, 'completed', JSON.stringify(completed))
  assert.equal(completed.startDate, '2026-11-29')
  assert.equal(completed.endDate, '2026-11-30')
  assert.ok(completed.shops.every((shop) => shop.tasks.every((task) => task.rowCount === 2)))
  assert.equal(
    (
      await pool.query(
        'SELECT 1 FROM shop_reports."报表日期索引" WHERE "导入编号"=ANY($1::uuid[])',
        [completed.shops.flatMap((shop) => shop.tasks.map((task) => task.id))]
      )
    ).rowCount,
    12
  )
  assert.equal(
    (
      await pool.query(
        'SELECT count(*)::int AS count FROM shop_reports."报表导入" WHERE "批次编号"=$1',
        [batch.id]
      )
    ).rows[0].count,
    6
  )
  assert.deepEqual(
    (await readdir(reportRoot)).sort(),
    stores
      .flatMap((s) =>
        ['product', 'content', 'site_cost_ratio'].map((t) =>
          reportFileName(s.storeName, '2026-11-29', t, '2026-11-30')
        )
      )
      .sort()
  )
  assert.deepEqual(await readdir(pendingRoot), [])
  await evaluate(
    connection,
    `[...document.querySelectorAll('.nav-item')].find(e=>e.textContent.includes('报表采集')).click()`
  )
  await waitFor(() =>
    evaluate(connection, `document.querySelectorAll('.collection-table tbody tr').length===2`)
  )
  assert.deepEqual(
    await evaluate(
      connection,
      `[...document.querySelectorAll('.collection-table thead th')].map(e=>e.textContent)`
    ),
    ['执行顺序 / 店铺', '当前阶段', '商品报表', '内容报表', '全站费比模式报表']
  )
  assert.equal(
    await evaluate(
      connection,
      `[...document.querySelectorAll('.collection-table tbody tr')].every(row=>row.cells.length===5)`
    ),
    true
  )
  await screenshot('client-three-reports-completed')
  pass(
    'real utility workers process shops serially, upload CSV and commit PostgreSQL on the server'
  )
  for (const store of stores) await api('deleteStore', store.id)
  const fixtureServer = createHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>Session fixture</title><p>Session fixture</p>')
  })
  await new Promise((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve))
  const fixtureUrl = 'http://127.0.0.1:' + fixtureServer.address().port + '/'
  const store = await api('createStore', {
    storeName: '后台切换验证',
    platform: 'qianniu',
    profilePathMode: 'default',
    startUrl: fixtureUrl
  })
  try {
    const visible = await api('launchStore', store.id)
    const targets = await fetch('http://127.0.0.1:' + visible.port + '/json/list').then((r) =>
      r.json()
    )
    const page = await connect(targets.find((t) => t.url === fixtureUrl).webSocketDebuggerUrl)
    await evaluate(page, `document.cookie='report-fixture=session; Path=/'`)
    page.socket.close()
    const rangeBatch = await api('startCollection', {
      startDate: '2026-11-28',
      endDate: '2026-11-29'
    })
    assert.equal(rangeBatch.startDate, '2026-11-28')
    assert.equal(rangeBatch.endDate, '2026-11-29')
    await assert.rejects(api('launchStore', store.id))
    const background = await waitFor(async () => {
      const runtime = (await api('getRuntimeStates')).find((s) => s.storeId === store.id)
      return runtime?.status === 'running' && runtime.port !== visible.port ? runtime : null
    }, 30000)
    const output = await promisify(execFile)(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-Process -Id ' + background.pid + ').MainWindowHandle'
      ],
      { windowsHide: true }
    )
    assert.equal(output.stdout.trim(), '0')
    const restored = await fetch('http://127.0.0.1:' + background.port + '/json/list').then((r) =>
      r.json()
    )
    const fixture = restored.find((t) => t.url === fixtureUrl)
    assert.ok(fixture)
    const restoredPage = await connect(fixture.webSocketDebuggerUrl)
    assert.equal(
      await evaluate(restoredPage, `document.cookie.includes('report-fixture=session')`),
      true
    )
    restoredPage.socket.close()
    pass(
      'visible shop Chrome closes normally; headless collection has no window and preserves its session cookie'
    )
    await api('stopCollection')
    await waitFor(async () => !(await api('getCollectionState')).active, 45000)
    assert.equal(
      (await api('getRuntimeStates')).find((s) => s.storeId === store.id).status,
      'not_started'
    )
    pass('stop closes headless Chrome and releases the profile')
    await evaluate(
      connection,
      `[...document.querySelectorAll('.nav-item')].find(e=>e.textContent.includes('报表采集')).click()`
    )
    await waitFor(() =>
      evaluate(connection, `document.querySelector('.reports-page h1')?.textContent==='报表采集'`)
    )
    await screenshot('client-reports')
  } finally {
    await api('stopCollection')
    await waitFor(async () => !(await api('getCollectionState')).active)
    await api('closeStore', store.id)
    await api('deleteStore', store.id)
    await new Promise((resolve) => fixtureServer.close(resolve))
  }
  const serverPort = server.address().port
  await new Promise((resolve) => server.close(resolve))
  server = undefined
  await assert.rejects(api('listStores'))
  assert.equal((await api('getAuthState')).status, 'offline')
  await assert.rejects(api('startCollection', '2026-11-29'))
  await startServer(serverPort)
  assert.equal((await api('retryConnection')).status, 'authenticated')
  pass('offline verification blocks business actions and reconnect restores access')
  await closeApp()
  const oldAppData = appData
  appData = path.join(temporary, 'second-device')
  await mkdir(appData, { recursive: true })
  await startApp()
  await waitFor(() =>
    evaluate(connection, `document.querySelector('.login-form button')?.disabled===false`)
  )
  assert.equal((await api('login', 'owner', password)).status, 'deviceBound')
  await assert.rejects(api('listStores'))
  assert.equal((await api('applyDeviceChange', 'Native client test replacement')).status, 'pending')
  await screenshot('client-device-change')
  const request = (
    await pool.query(
      'SELECT * FROM server_app."换机申请" WHERE "账号编号"=$1 AND "状态"=\'pending\'',
      [owner.id]
    )
  ).rows[0]
  const actor = (await pool.query('SELECT * FROM server_app."账号" WHERE "角色"=\'admin\'')).rows[0]
  await reviewDeviceChange(pool, actor, request.id, true, 'verified')
  assert.equal((await api('pollDeviceChange')).changeStatus, 'approved')
  assert.equal((await api('login', 'owner', password)).status, 'authenticated')
  await closeApp()
  appData = oldAppData
  await startApp()
  await waitFor(async () => ['signedOut'].includes((await api('getAuthState')).status))
  await assert.rejects(api('listStores'))
  pass('second native client requires approval; original device is denied after replacement')
  console.log(JSON.stringify({ passed: checks.length, checks }))
} catch (error) {
  console.error('CLIENT VERIFICATION FAILED', error.message)
  process.exitCode = 1
} finally {
  try {
    await closeApp()
  } catch {
    application?.kill()
  }
  if (server) await new Promise((resolve) => server.close(resolve))
  await pool?.end()
  await admin.query('DROP DATABASE ' + databaseName + ' WITH (FORCE)')
  await admin.end()
}
