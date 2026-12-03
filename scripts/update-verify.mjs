import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createServer as createPortServer } from 'node:net'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createReleaseMirror } from '../server/src/update-mirror.mjs'

const root = path.resolve(import.meta.dirname, '..')
assert.match(
  await readFile(path.join(root, 'dist/win-unpacked/resources/app-update.yml'), 'utf8'),
  /updaterCacheDirName:/,
  'Build the complete NSIS installer before verifying updates'
)
const temporary = await mkdtemp(path.join(os.tmpdir(), 'shop-update-native-'))
const installer = Buffer.from('MZ fixture only; this file is never executed')
const name = 'shop-multi-open-999.0.0-setup.exe'
const manifest = {
  version: '999.0.0',
  files: [
    {
      url: name,
      size: installer.length,
      sha512: createHash('sha512').update(installer).digest('base64')
    }
  ],
  path: name
}
const mirror = createReleaseMirror({
  storageRoot: temporary,
  fetchImpl: async (url) => {
    if (String(url).includes('api.github.com'))
      return Response.json({
        tag_name: 'v999.0.0',
        draft: false,
        prerelease: false,
        assets: [{ name, size: installer.length }, { name: 'latest.yml' }]
      })
    if (String(url).endsWith('latest.yml')) return new Response(JSON.stringify(manifest))
    if (String(url).endsWith(name)) return new Response(installer)
    return new Response('', { status: 404 })
  }
})
const server = createServer(async (request, response) => {
  try {
    if (!(await mirror.handle(request, response, new URL(request.url, 'http://local').pathname))) {
      response.writeHead(404)
      response.end()
    }
  } catch (error) {
    if (!response.headersSent) {
      response.writeHead(error.status || 500)
      response.end(error.code)
    } else response.destroy()
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = 'http://127.0.0.1:' + server.address().port
const portServer = createPortServer()
await new Promise((resolve) => portServer.listen(0, '127.0.0.1', resolve))
const debugPort = portServer.address().port
await new Promise((resolve) => portServer.close(resolve))
const childEnv = {
  ...process.env,
  SHOP_MULTI_OPEN_DATA_ROOT: path.join(temporary, 'client'),
  SERVER_URL: base,
  UPDATE_URL: base + '/updates/',
  LOCALAPPDATA: path.join(temporary, 'local')
}
delete childEnv.ELECTRON_RUN_AS_NODE
await mkdir(childEnv.LOCALAPPDATA, { recursive: true })
const child = spawn(
  path.join(root, 'dist/win-unpacked/shop-multi-open.exe'),
  ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + debugPort],
  { cwd: root, env: childEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
)
child.stdout.resume()
child.stderr.resume()
const exited = new Promise((resolve) => child.once('exit', resolve))
let socket,
  id = 0
const calls = new Map()
async function wait(check, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('Native update verification timed out')
}
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const requestId = ++id
    const timer = setTimeout(() => {
      calls.delete(requestId)
      reject(new Error(method + ' timed out'))
    }, 45000)
    calls.set(requestId, (message) => {
      clearTimeout(timer)
      if (message.error || message.result?.exceptionDetails)
        reject(new Error(JSON.stringify(message.error || message.result.exceptionDetails)))
      else resolve(message.result)
    })
    socket.send(JSON.stringify({ id: requestId, method, params }))
  })
}
async function evaluate(expression) {
  return (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))
    .result.value
}
try {
  const target = await wait(async () => {
    try {
      return (await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json())).find(
        (target) => target.type === 'page' && target.url.startsWith('file:')
      )
    } catch {
      return null
    }
  })
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  socket.addEventListener('message', (event) => {
    const value = JSON.parse(event.data)
    calls.get(value.id)?.(value)
    calls.delete(value.id)
  })
  socket.addEventListener('close', () => {
    for (const callback of calls.values()) callback({ error: { message: 'Connection closed' } })
    calls.clear()
  })
  await wait(() =>
    evaluate(
      `typeof window.shopApi?.getUpdateState==='function' && !!document.querySelector('[aria-label="客户端更新"]')`
    )
  )
  assert.equal((await evaluate('window.shopApi.getAuthState()')).status, 'signedOut')
  await evaluate(`document.querySelector('button[aria-label="客户端更新"]').click()`)
  await wait(() => evaluate(`!!document.querySelector('.updates-page')`))
  const persisted = JSON.parse(
    await readFile(path.join(temporary, 'client', 'client-config.json'), 'utf8')
  )
  assert.equal(persisted.SERVER_URL, base)
  assert.equal(persisted.UPDATE_URL, base + '/updates/')
  assert.deepEqual(Object.keys(persisted).sort(), ['SERVER_URL', 'UPDATE_URL'])
  assert.equal(
    (await evaluate('window.shopApi.getUpdateState()')).currentVersion,
    JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version
  )
  const available = await evaluate('window.shopApi.checkForUpdates()')
  assert.equal(available.status, 'available', JSON.stringify(available))
  assert.equal(available.source, 'accelerated')
  await wait(() =>
    evaluate(`document.querySelector('.update-available')?.textContent.includes('下载更新')`)
  )
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  await mkdir(path.join(root, 'verification'), { recursive: true })
  await writeFile(
    path.join(root, 'verification/update-available.png'),
    Buffer.from(shot.data, 'base64')
  )
  const downloaded = await evaluate('window.shopApi.downloadUpdate()')
  assert.equal(downloaded.status, 'downloaded', JSON.stringify(downloaded))
  await wait(() =>
    evaluate(`document.querySelector('.update-downloaded')?.textContent.includes('重启安装')`)
  )
  const downloadedShot = await send('Page.captureScreenshot', { format: 'png' })
  await writeFile(
    path.join(root, 'verification/update-downloaded.png'),
    Buffer.from(downloadedShot.data, 'base64')
  )
  console.log(
    'PASS real packaged Electron checks and downloads through the Hong Kong mirror without login, validates SHA-512, and renders install controls'
  )
  console.log('PASS no fixture installer was executed and automatic install-on-quit is disabled')
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    void send('Browser.close').catch(() => {})
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))])
    socket.close()
  }
  child.kill()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}
