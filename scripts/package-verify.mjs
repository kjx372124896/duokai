import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile, mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { parse } from 'dotenv'

const require = createRequire(import.meta.url)
const builderRequire = createRequire(require.resolve('app-builder-lib'))
const asar = builderRequire('@electron/asar')
const archive = path.resolve('dist/win-unpacked/resources/app.asar')
const entries = asar.listPackage(archive).map((name) => name.replaceAll('\\', '/'))
assert.deepEqual(
  entries.filter((name) =>
    /(?:^|\/)(?:server|\.env|\.local-postgres|pg|pg-pool|pg-protocol)(?:\/|$)/.test(name)
  ),
  []
)
const config = parse(await readFile('server/.env'))
const bytes = await readFile(archive)
for (const secret of [config.PGPASSWORD, config.ADMIN_PASSWORD, config.INITIAL_CLIENT_PASSWORD])
  if (secret) assert.equal(bytes.includes(Buffer.from(secret)), false)
const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'shop-package-verify-'))
// Reproduce the installed client inheriting the old development address cache.
await writeFile(
  path.join(dataRoot, 'client-config.json'),
  JSON.stringify({
    SERVER_URL: 'http://127.0.0.1:8788',
    UPDATE_URL: 'http://127.0.0.1:8788/updates/'
  })
)
const portServer = createServer()
await new Promise((resolve) => portServer.listen(0, '127.0.0.1', resolve))
const port = portServer.address().port
await new Promise((resolve) => portServer.close(resolve))
const childEnv = { ...process.env, SHOP_MULTI_OPEN_DATA_ROOT: dataRoot }
delete childEnv.ELECTRON_RUN_AS_NODE
delete childEnv.SERVER_URL
delete childEnv.UPDATE_URL
const child = spawn(
  path.resolve('dist/win-unpacked/shop-multi-open.exe'),
  ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port],
  {
    windowsHide: true,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  }
)
child.stdout.resume()
let stderr = ''
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString()
})
child.once('exit', (code) => {
  if (code) console.error('Packaged process exit:', code, stderr.slice(-2500))
})
const exited = new Promise((resolve) => child.once('exit', resolve))
let socket,
  id = 0
const pending = new Map()
const wait = async (check) => {
  const end = Date.now() + 20000
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('Packaged client startup timed out')
}
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const call = ++id
    const timer = setTimeout(() => {
      pending.delete(call)
      reject(new Error('Packaged client request timed out'))
    }, 15000)
    pending.set(call, (result) => {
      clearTimeout(timer)
      if (result.error || result.result?.exceptionDetails)
        reject(new Error('Packaged client operation failed'))
      else resolve(result.result)
    })
    socket.send(JSON.stringify({ id: call, method, params }))
  })
const evaluate = async (expression) =>
  (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result
    .value
try {
  const target = await wait(async () => {
    try {
      return (await fetch('http://127.0.0.1:' + port + '/json/list').then((r) => r.json())).find(
        (t) => t.type === 'page' && t.url.startsWith('file:')
      )
    } catch {
      return false
    }
  })
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  socket.addEventListener('message', (event) => {
    const result = JSON.parse(event.data)
    pending.get(result.id)?.(result)
    pending.delete(result.id)
  })
  await wait(() =>
    evaluate(
      `typeof window.shopApi?.getAuthState==='function'&&document.querySelector('.login-form button')?.disabled===false`
    )
  )
  assert.equal((await evaluate('window.shopApi.getAuthState()')).status, 'signedOut')
  assert.equal(
    (await evaluate('window.shopApi.getAuthState()')).serverUrl,
    'https://duokai.kejinxi.top'
  )
  assert.deepEqual(JSON.parse(await readFile(path.join(dataRoot, 'client-config.json'), 'utf8')), {
    SERVER_URL: 'https://duokai.kejinxi.top'
  })
  assert.equal(await evaluate(`window.shopApi.listStores().then(()=>false,()=>true)`), true)
  assert.ok((await readFile(path.join(dataRoot, 'shop-multi-open.sqlite'))).length)
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  await mkdir('verification', { recursive: true })
  await writeFile('verification/package-login.png', Buffer.from(shot.data, 'base64'))
  console.log(
    'PASS packaged Windows client starts with native SQLite and blocks unauthenticated operations'
  )
  console.log(
    'PASS desktop package excludes server code, PostgreSQL driver and all configured credentials'
  )
  console.log('PASS packaged client replaces legacy loopback endpoints with the production server')
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    void send('Browser.close').catch(() => undefined)
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))])
    socket.close()
  }
  child.kill()
}
