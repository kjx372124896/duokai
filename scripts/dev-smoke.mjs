/* eslint-disable @typescript-eslint/explicit-function-return-type -- This smoke test runs directly in Node.js. */
import WebSocket from 'ws'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const devToolsUrl = 'http://127.0.0.1:' + (process.env.SHOP_MULTI_OPEN_DEBUG_PORT || '9230') + '/json/list'
const rendererPort = process.env.SHOP_MULTI_OPEN_RENDERER_PORT || '5173'
let testUrl = ''
let socket
let evaluateRenderer
let defaultStore
let customStore
let customRoot
let cleanupSafe = true
const results = []
const deletedStoreIds = new Set()

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function connectWebSocket(url, timeoutMs = 8000) {
  const ws = new WebSocket(url, { handshakeTimeout: timeoutMs })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时：' + url)), timeoutMs)
    ws.once('open', () => { clearTimeout(timer); resolve() })
    ws.once('error', (error) => { clearTimeout(timer); reject(error) })
  })
  return ws
}

async function evaluateChrome(port, expression) {
  let pageTarget
  const startedAt = Date.now()
  while (Date.now() - startedAt < 12000) {
    const pageTargets = await fetch('http://127.0.0.1:' + port + '/json/list').then((response) => response.json())
    pageTarget = pageTargets.find((item) => item.type === 'page' && item.url.startsWith(testUrl))
    if (pageTarget?.webSocketDebuggerUrl) break
    await delay(200)
  }
  if (!pageTarget?.webSocketDebuggerUrl) throw new Error('未找到测试店铺页面的 CDP target，port=' + port)

  const pageSocket = await connectWebSocket(pageTarget.webSocketDebuggerUrl)
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome Runtime.evaluate 超时')), 10000)
      pageSocket.on('message', (buffer) => {
        const message = JSON.parse(buffer.toString())
        if (message.id !== 1) return
        clearTimeout(timer)
        if (message.error) reject(new Error(message.error.message))
        else if (message.result?.exceptionDetails) reject(new Error(message.result.exceptionDetails.text || 'Chrome 页面执行失败'))
        else resolve(message.result?.result?.value)
      })
      pageSocket.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true }
      }))
    })
  } finally {
    pageSocket.close()
  }
}

async function closeAndDeleteSmokeStore(store) {
  if (!store?.id || !evaluateRenderer || deletedStoreIds.has(store.id)) return
  try {
    await evaluateRenderer('window.shopApi.closeStore(' + JSON.stringify(store.id) + ')')
  } catch (error) {
    cleanupSafe = false
    console.warn('无法确认 Chrome 已关闭，保留测试 Profile：', store.storeName, error)
    return
  }
  try {
    await evaluateRenderer('window.shopApi.deleteStore(' + JSON.stringify(store.id) + ')')
    deletedStoreIds.add(store.id)
  } catch (error) {
    cleanupSafe = false
    console.warn('无法删除测试店铺记录：', store.storeName, error)
  }
}

async function closeTestWindow(runtime) {
  if (!Number.isInteger(runtime.pid) || runtime.pid <= 0) throw new Error('测试 Chrome 进程标识无效')
  const { stdout } = await promisify(execFile)('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command', '(Get-Process -Id ' + runtime.pid + ').CloseMainWindow()'
  ], { timeout: 5000, windowsHide: true })
  if (stdout.trim() !== 'True') throw new Error('未能通过 Windows 关闭测试 Chrome 窗口')
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    const states = await evaluateRenderer('window.shopApi.getRuntimeStates()')
    if (states.find(({ storeId }) => storeId === runtime.storeId)?.status === 'not_started') return
    await delay(250)
  }
  throw new Error('手动关闭测试窗口后 Chrome 未退出')
}

try {
  const targets = await fetch(devToolsUrl).then((response) => {
    if (!response.ok) throw new Error('开发模式 DevTools 不可用，请先运行 pnpm dev。')
    return response.json()
  })
  const target = targets.find((item) => item.type === 'page' && item.url.includes(':' + rendererPort + '/'))
  if (!target?.webSocketDebuggerUrl) {
    throw new Error('没有找到渲染页面，请确认 Vite 使用端口 ' + rendererPort + ' 并运行 pnpm dev。')
  }
  testUrl = new URL(target.url).origin + '/'

  socket = await connectWebSocket(target.webSocketDebuggerUrl)
  let nextId = 0
  const pending = new Map()
  socket.on('message', (buffer) => {
    const message = JSON.parse(buffer.toString())
    if (!message.id) return
    const task = pending.get(message.id)
    if (!task) return
    clearTimeout(task.timer)
    pending.delete(message.id)
    if (message.error) task.reject(new Error(message.error.message))
    else if (message.result?.exceptionDetails) task.reject(new Error(message.result.exceptionDetails.text || 'Renderer 执行失败'))
    else task.resolve(message.result?.result?.value)
  })

  evaluateRenderer = (expression) => new Promise((resolve, reject) => {
    const id = ++nextId
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('Renderer IPC/脚本调用超时：' + expression.slice(0, 100)))
    }, 30000)
    pending.set(id, { resolve, reject, timer })
    socket.send(JSON.stringify({
      id,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true }
    }))
  })

  const settings = await evaluateRenderer('window.shopApi.getSettings()')
  if (!settings.defaultProfileRoot) throw new Error('默认 Profile 根目录没有配置')
  results.push({ check: 'renderer-preload-api', passed: true, renderer: testUrl })
  console.log('PASS renderer-preload-api')

  defaultStore = await evaluateRenderer('window.shopApi.createStore(' + JSON.stringify({
    storeName: '自动化验收默认目录',
    platform: 'taobao',
    profilePathMode: 'default',
    startUrl: testUrl,
    remark: 'smoke test'
  }) + ')')
  if (!existsSync(defaultStore.profilePath)) throw new Error('默认 Profile 文件夹未自动创建')
  results.push({ check: 'default-profile-created', passed: true, profilePath: defaultStore.profilePath })
  console.log('PASS default-profile-created')

  customRoot = mkdtempSync(path.join(os.tmpdir(), 'shop-multi-open-custom-'))
  customStore = await evaluateRenderer('window.shopApi.createStore(' + JSON.stringify({
    storeName: '自动化验收自定义目录',
    platform: 'taobao',
    profilePathMode: 'custom',
    customProfilePath: path.join(customRoot, 'shop-profile'),
    startUrl: testUrl,
    remark: 'smoke test'
  }) + ')')
  if (!existsSync(customStore.profilePath)) throw new Error('自定义 Profile 文件夹未自动创建')
  results.push({ check: 'custom-profile-created', passed: customStore.profilePath === path.join(customRoot, 'shop-profile') })
  console.log('PASS custom-profile-created')

  const testIds = [defaultStore.id, customStore.id]
  const batchIds = [defaultStore.id, 'smoke-test-missing-store', defaultStore.id, customStore.id]
  const [defaultResult, missingResult, customResult] = await evaluateRenderer(
    'window.shopApi.runChromeBatch("launch", ' + JSON.stringify(batchIds) + ')'
  )
  const defaultLaunch = defaultResult.state
  const customLaunch = customResult?.state
  if (!missingResult?.error || !defaultLaunch || !customLaunch || defaultResult.storeId !== defaultStore.id ||
    customResult.storeId !== customStore.id) {
    throw new Error('批量启动没有逐店返回结果或没有去除重复店铺')
  }
  results.push({ check: 'batch-allows-partial-failure-and-deduplicates', passed: true })
  console.log('PASS batch-allows-partial-failure-and-deduplicates')
  if (defaultLaunch.status !== 'running' || customLaunch.status !== 'running' || !defaultLaunch.port || !customLaunch.port) {
    throw new Error('Chrome 未能使用独立 Profile 启动并建立 CDP 连接')
  }
  if (defaultLaunch.port === customLaunch.port) throw new Error('两个店铺意外使用相同 CDP 端口')

  const defaultCdp = await fetch('http://127.0.0.1:' + defaultLaunch.port + '/json/version').then((response) => response.json())
  const customCdp = await fetch('http://127.0.0.1:' + customLaunch.port + '/json/version').then((response) => response.json())
  for (const cdp of [defaultCdp, customCdp]) {
    const address = new URL(cdp.webSocketDebuggerUrl)
    if (address.protocol !== 'ws:' || !['127.0.0.1', 'localhost'].includes(address.hostname)) {
      throw new Error('CDP WebSocket 地址不是本机回环地址')
    }
  }
  results.push({ check: 'two-chrome-profiles-and-cdp', passed: true, ports: [defaultLaunch.port, customLaunch.port] })
  console.log('PASS two-chrome-profiles-and-cdp')

  await evaluateChrome(defaultLaunch.port, "localStorage.setItem('shop-multi-open-marker', 'default-profile')")
  await evaluateChrome(customLaunch.port, "localStorage.setItem('shop-multi-open-marker', 'custom-profile')")
  for (const [port, marker] of [[defaultLaunch.port, 'default'], [customLaunch.port, 'custom']]) {
    const written = await evaluateChrome(port, `(() => {
      document.cookie = 'smoke-session=${marker}; Path=/; SameSite=Lax'
      document.cookie = 'smoke-persistent=${marker}; Max-Age=86400; Path=/; SameSite=Lax'
      return document.cookie.includes('smoke-session=${marker}') && document.cookie.includes('smoke-persistent=${marker}')
    })()`)
    if (!written) throw new Error('测试 Cookie 未能在首次启动时写入')
  }
  await closeTestWindow(defaultLaunch)
  results.push({ check: 'native-window-close', passed: true })
  console.log('PASS native-window-close')
  const batchClose = await evaluateRenderer('window.shopApi.runChromeBatch("close", ' + JSON.stringify(testIds) + ')')
  if (batchClose.length !== 2 || batchClose.some((result) => result.state?.status !== 'not_started')) {
    throw new Error('批量关闭未能结束两个 Chrome 实例')
  }
  results.push({ check: 'batch-graceful-close', passed: true })
  console.log('PASS batch-graceful-close')

  const defaultReopen = await evaluateRenderer('window.shopApi.launchStore(' + JSON.stringify(defaultStore.id) + ')')
  const customReopen = await evaluateRenderer('window.shopApi.launchStore(' + JSON.stringify(customStore.id) + ')')
  const defaultMarker = await evaluateChrome(defaultReopen.port, "localStorage.getItem('shop-multi-open-marker')")
  const customMarker = await evaluateChrome(customReopen.port, "localStorage.getItem('shop-multi-open-marker')")
  if (defaultMarker !== 'default-profile' || customMarker !== 'custom-profile') {
    throw new Error('Chrome 关闭并重新启动后，Profile 本地存储未能正确恢复或发生串号')
  }
  results.push({ check: 'local-storage-persisted-and-isolated', passed: true })
  console.log('PASS local-storage-persisted-and-isolated')

  for (const [port, marker] of [[defaultReopen.port, 'default'], [customReopen.port, 'custom']]) {
    const restored = await evaluateChrome(port, `(() => {
      const cookies = document.cookie.split(';').map((value) => value.trim())
      return {
        session: cookies.includes('smoke-session=${marker}'),
        persistent: cookies.includes('smoke-persistent=${marker}')
      }
    })()`)
    if (!restored.session || !restored.persistent) {
      throw new Error('Chrome 重启后 Cookie 持久化或隔离失败：' + JSON.stringify(restored))
    }
  }
  results.push({ check: 'session-and-persistent-cookies-restored-and-isolated', passed: true })
  console.log('PASS session-and-persistent-cookies-restored-and-isolated')

  await evaluateRenderer('window.shopApi.closeStore(' + JSON.stringify(defaultStore.id) + ')')
  await evaluateRenderer('window.shopApi.closeStore(' + JSON.stringify(customStore.id) + ')')
  results.push({ check: 'chrome-graceful-close', passed: true })
  console.log('PASS chrome-graceful-close')

  const fakeLock = path.join(defaultStore.profilePath, 'lockfile')
  writeFileSync(fakeLock, 'simulated stale lock', { flag: 'wx' })
  try {
    const [blocked] = await evaluateRenderer('window.shopApi.runChromeBatch("launch", ' + JSON.stringify([defaultStore.id]) + ')')
    if (!blocked.error?.includes('锁文件')) throw new Error('批量启动没有报告 Profile 锁文件错误')
  } finally {
    rmSync(fakeLock)
  }

  const conflict = await evaluateRenderer('(async () => { try { await window.shopApi.createStore(' +
    JSON.stringify({
      storeName: '冲突目录测试',
      platform: 'taobao',
      profilePathMode: 'custom',
      customProfilePath: defaultStore.profilePath,
      startUrl: testUrl,
      remark: ''
    }) + '); return { rejected: false } } catch (error) { return { rejected: true, message: error.message } } })()')
  if (!conflict.rejected) throw new Error('重复 Profile 路径没有被拦截')
  results.push({ check: 'profile-path-conflict-blocked', passed: true })
  console.log('PASS profile-path-conflict-blocked')

  const nonEmptyPath = path.join(customRoot, 'not-empty')
  mkdirSync(nonEmptyPath)
  writeFileSync(path.join(nonEmptyPath, 'keep.txt'), 'do not overwrite')
  const nonEmpty = await evaluateRenderer('(async () => { try { await window.shopApi.createStore(' +
    JSON.stringify({
      storeName: '非空目录保护测试',
      platform: 'taobao',
      profilePathMode: 'custom',
      customProfilePath: nonEmptyPath,
      startUrl: testUrl,
      remark: ''
    }) + '); return { rejected: false } } catch (error) { return { rejected: true, message: error.message } } })()')
  if (!nonEmpty.rejected || !existsSync(path.join(nonEmptyPath, 'keep.txt'))) {
    throw new Error('非空自定义目录未得到保护')
  }
  results.push({ check: 'non-empty-custom-folder-protected', passed: true })
  console.log('PASS non-empty-custom-folder-protected')

  const defaultDelete = await evaluateRenderer('window.shopApi.deleteStore(' + JSON.stringify(defaultStore.id) + ')')
  deletedStoreIds.add(defaultStore.id)
  const customDelete = await evaluateRenderer('window.shopApi.deleteStore(' + JSON.stringify(customStore.id) + ')')
  deletedStoreIds.add(customStore.id)
  if (!defaultDelete.profileRetained || !customDelete.profileRetained ||
      !existsSync(defaultStore.profilePath) || !existsSync(customStore.profilePath)) {
    throw new Error('删除店铺记录时 Profile 数据未保留')
  }
  results.push({ check: 'delete-record-keeps-profile', passed: true })
  console.log('PASS delete-record-keeps-profile')

  const entries = await evaluateRenderer('window.shopApi.listLaunchHistory()')
  for (const id of testIds) {
    const shopEntries = entries.filter((entry) => entry.storeId === id)
    if (!shopEntries.some(({ action, status }) => action === 'launch' && status === 'running') ||
      !shopEntries.some(({ action, status }) => action === 'close' && status === 'closed') ||
      shopEntries.some((entry) => entry.storeName !== null || 'message' in entry)) {
      throw new Error('运行日志没有保留已删除店铺的启动和关闭记录')
    }
  }
  if (!entries.some(({ storeId, action, status }) => storeId === defaultStore.id && action === 'launch' && status === 'error')) {
    throw new Error('运行日志缺少已知店铺的启动失败记录')
  }
  results.push({ check: 'launch-history-keeps-deleted-store-events', passed: true })
  console.log('PASS launch-history-keeps-deleted-store-events')

  console.log(JSON.stringify({ passed: results.length, results }, null, 2))
} catch (error) {
  console.error('SMOKE TEST FAILED:', error)
  process.exitCode = 1
} finally {
  if (defaultStore?.id) await closeAndDeleteSmokeStore(defaultStore)
  if (customStore?.id) await closeAndDeleteSmokeStore(customStore)
  if (socket) socket.close()
  if (cleanupSafe) {
    if (defaultStore?.profilePath && existsSync(defaultStore.profilePath)) {
      try {
        rmSync(defaultStore.profilePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
      } catch (error) {
        console.warn('无法清理默认测试 Profile：', error.message)
      }
    }
    if (customRoot && existsSync(customRoot)) {
      try {
        rmSync(customRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
      } catch (error) {
        console.warn('无法清理自定义测试 Profile：', error.message)
      }
    }
  } else {
    console.warn('为保护仍可能运行的 Chrome Profile，已保留测试目录供人工检查。')
  }
}
