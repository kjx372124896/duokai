import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { app, shell } from 'electron'
import WebSocket from 'ws'
import type {
  BatchChromeResult,
  ChromeAction,
  ChromeInfo,
  StoreRecord,
  StoreRuntimeState
} from '../../../shared/types'
import { writeLaunchHistory } from '../../database/database'
import { getStore, listStores } from '../stores/store-service'
import { requireOnline } from '../auth/auth-service'
import { getChromeExecutablePath, getSettings } from '../settings/settings-service'
import { configureSessionRestore } from '../profiles/session-restore'

interface RunningChrome {
  storeId: string
  profilePath: string
  pid?: number
  port: number
  webSocketUrl: string
}

interface ChromeProcessInfo {
  pid: number
  commandLine: string
}

const running = new Map<string, RunningChrome>()
const operations = new Map<string, StoreRuntimeState>()
const collectionReservations = new Set<string>()
const batchConcurrency = 2
const runExecutable = promisify(execFile)
let batchRunning = false
let chromeProcessCache: ChromeProcessInfo[] = []
let chromeProcessCacheAt = 0
let chromeProcessScan: Promise<ChromeProcessInfo[]> | null = null

async function listChromeProcesses(force = false): Promise<ChromeProcessInfo[]> {
  if (chromeProcessScan) return chromeProcessScan
  if (!force && Date.now() - chromeProcessCacheAt < 4000) return chromeProcessCache
  const command =
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding; $OutputEncoding = [Console]::OutputEncoding; ' +
    '$rows = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = \'chrome.exe\'" | ' +
    "Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '--type=' } | " +
    "Select-Object @{Name='pid';Expression={$_.ProcessId}}, @{Name='commandLine';Expression={$_.CommandLine}}); " +
    'ConvertTo-Json -InputObject $rows -Compress'
  chromeProcessScan = runExecutable(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', command],
    {
      encoding: 'utf8',
      timeout: 7000,
      windowsHide: true
    }
  )
    .then(({ stdout }) => {
      const output = stdout.trim()
      const parsed = output ? (JSON.parse(output) as ChromeProcessInfo | ChromeProcessInfo[]) : []
      chromeProcessCache = Array.isArray(parsed) ? parsed : [parsed]
      chromeProcessCacheAt = Date.now()
      return chromeProcessCache
    })
    .finally(() => {
      chromeProcessScan = null
    })
  return chromeProcessScan
}

function candidateChromePaths(): string[] {
  const candidates = [
    getChromeExecutablePath(),
    path.join(
      process.env.PROGRAMFILES || 'C:\\Program Files',
      'Google',
      'Chrome',
      'Application',
      'chrome.exe'
    ),
    path.join(
      process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
      'Google',
      'Chrome',
      'Application',
      'chrome.exe'
    ),
    path.join(
      process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local'),
      'Google',
      'Chrome',
      'Application',
      'chrome.exe'
    )
  ]
  return [...new Set(candidates.filter(Boolean))]
}

export async function detectChrome(): Promise<ChromeInfo> {
  for (const candidate of candidateChromePaths()) {
    if (!existsSync(candidate)) continue
    try {
      const { stdout } = await runExecutable(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '(Get-Item -LiteralPath $env:SHOP_MULTI_OPEN_CHROME_EXE).VersionInfo.ProductVersion'
        ],
        {
          encoding: 'utf8',
          timeout: 5000,
          windowsHide: true,
          env: { ...process.env, SHOP_MULTI_OPEN_CHROME_EXE: candidate }
        }
      )
      return { path: candidate, version: stdout.trim() || '版本信息暂不可用' }
    } catch {
      return { path: candidate, version: '版本信息暂不可用' }
    }
  }
  return { path: null, version: null }
}

function chromePathOrThrow(): string {
  const chromePath = candidateChromePaths().find((candidate) => existsSync(candidate))
  if (!chromePath) {
    throw new Error('未找到 Google Chrome。请安装 Chrome，或在系统设置中指定 chrome.exe 路径。')
  }
  return chromePath
}

async function readDevToolsEndpoint(
  profilePath: string
): Promise<{ port: number; webSocketUrl: string } | null> {
  const activePortFile = path.join(profilePath, 'DevToolsActivePort')
  try {
    const [portLine, socketPath] = readFileSync(activePortFile, 'utf8').trim().split(/\r?\n/)
    const port = Number(portLine)
    if (
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      !/^\/devtools\/browser\/[\w-]+$/.test(socketPath)
    )
      return null
    const origin = '127.0.0.1:' + port
    const response = await fetch('http://' + origin + '/json/version', {
      signal: AbortSignal.timeout(1500),
      redirect: 'error'
    })
    if (!response.ok) return null
    const payload = (await response.json()) as { webSocketDebuggerUrl?: string }
    const webSocketUrl = 'ws://' + origin + socketPath
    return payload.webSocketDebuggerUrl === webSocketUrl ? { port, webSocketUrl } : null
  } catch {
    return null
  }
}

async function waitForDevTools(
  profilePath: string,
  child: ChildProcess,
  timeoutMs = 20000
): Promise<{ port: number; webSocketUrl: string }> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (child.exitCode !== null && child.exitCode !== 0) {
      throw new Error('Chrome 启动器异常退出，退出码：' + child.exitCode)
    }
    const endpoint = await readDevToolsEndpoint(profilePath)
    if (endpoint) return endpoint
    await delay(250)
  }
  throw new Error('等待 Chrome CDP 初始化超时。请检查 Chrome 是否正常启动。')
}

function findProfileProcess(
  profilePath: string,
  processes: ChromeProcessInfo[]
): ChromeProcessInfo | undefined {
  const expected = path.resolve(profilePath).toLowerCase()
  return processes.find(({ commandLine }) => {
    const args =
      commandLine.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((arg) => arg.replaceAll('"', '')) ?? []
    const index = args.findIndex((arg) => /^--user-data-dir(?:=|$)/i.test(arg))
    if (index < 0) return false
    const arg = args[index]
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[index + 1]
    return Boolean(
      value && path.isAbsolute(value) && path.resolve(value).toLowerCase() === expected
    )
  })
}

async function findChromeProcessPid(profilePath: string, force = false): Promise<number | null> {
  const processInfo = findProfileProcess(profilePath, await listChromeProcesses(force))
  return processInfo && isProcessAlive(processInfo.pid) ? processInfo.pid : null
}

async function assertProfileNotInUse(profilePath: string): Promise<void> {
  const activePid = await findChromeProcessPid(profilePath, true)
  if (activePid) {
    throw new Error(
      '该 Profile 已被 Chrome 进程（PID ' + activePid + '）使用，请先关闭对应浏览器。'
    )
  }
  if (
    existsSync(path.join(profilePath, 'SingletonLock')) ||
    existsSync(path.join(profilePath, 'lockfile'))
  ) {
    throw new Error(
      '检测到 Chrome Profile 锁文件，但没有确认到对应浏览器进程。为保护登录数据，请先确认 Chrome 已完全退出，再处理残留锁文件。程序不会自动删除锁文件。'
    )
  }
}

export function isStoreRunning(storeId: string): boolean {
  return running.has(storeId) || operations.has(storeId) || collectionReservations.has(storeId)
}

export function isStoreReserved(storeId: string): boolean {
  return collectionReservations.has(storeId)
}

export function reserveCollectionStores(ids: string[]): void {
  if (collectionReservations.size || ids.some((id) => operations.has(id)))
    throw new Error('店铺正在执行浏览器操作，请稍后开始采集。')
  ids.forEach((id) => collectionReservations.add(id))
}

export function releaseCollectionStores(): void {
  collectionReservations.clear()
}

export async function prepareBackgroundStore(storeId: string): Promise<StoreRuntimeState> {
  if (!collectionReservations.has(storeId)) throw new Error('采集环境未被预留。')
  await runChromeOperation(storeId, 'close', false, true)
  return runChromeOperation(storeId, 'launch', true, true)
}

export function closeBackgroundStore(storeId: string): Promise<StoreRuntimeState> {
  return runChromeOperation(storeId, 'close', false, true)
}

async function runChromeOperation(
  storeId: string,
  action: ChromeAction,
  headless = false,
  collector = false
): Promise<StoreRuntimeState> {
  if (typeof storeId !== 'string' || !storeId) throw new Error('店铺标识无效。')
  if (collectionReservations.has(storeId) && !collector)
    throw new Error('该店铺已进入采集队列，请在采集结束后操作浏览器。')
  if (operations.has(storeId)) throw new Error('该店铺正在执行浏览器操作，请稍后重试。')
  const store = getStore(storeId)
  operations.set(storeId, { storeId, status: action === 'launch' ? 'starting' : 'closing' })
  try {
    const current = await refreshRuntime(storeId, true)
    if (action === 'launch') {
      if (current.status === 'running') return current
      const state = await startChrome(store, headless)
      writeLaunchHistory(storeId, action, state.status)
      return state
    }
    if (current.status !== 'running') {
      await discoverExistingRuntime(
        storeId,
        store.profilePath,
        await listChromeProcesses(true),
        true
      )
    }
    const runtime = running.get(storeId)
    if (!runtime) return { storeId, status: 'not_started' }
    const state = await stopChrome(runtime)
    writeLaunchHistory(storeId, action, 'closed')
    return state
  } catch (error) {
    writeLaunchHistory(storeId, action, 'error')
    throw error
  } finally {
    operations.delete(storeId)
  }
}

export function launchStore(storeId: string): Promise<StoreRuntimeState> {
  return runChromeOperation(storeId, 'launch')
}

export function closeStore(storeId: string): Promise<StoreRuntimeState> {
  return runChromeOperation(storeId, 'close')
}

export async function runChromeBatch(action: unknown, ids: unknown): Promise<BatchChromeResult[]> {
  if (action !== 'launch' && action !== 'close') throw new Error('批量操作类型无效。')
  if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== 'string' || !id)) {
    throw new Error('请选择要操作的店铺。')
  }
  if (batchRunning) throw new Error('已有批量操作正在执行，请稍后重试。')
  const operation = action
  const storeIds = Array.from(new Set<string>(ids))
  const results: BatchChromeResult[] = []
  let nextIndex = 0
  batchRunning = true
  try {
    async function runWorker(): Promise<void> {
      while (nextIndex < storeIds.length) {
        const index = nextIndex++
        const storeId = storeIds[index]
        try {
          await requireOnline()
          results[index] = { storeId, state: await runChromeOperation(storeId, operation) }
        } catch (error) {
          results[index] = {
            storeId,
            error: error instanceof Error ? error.message : String(error)
          }
        }
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(batchConcurrency, storeIds.length) }, runWorker)
    )
    return results
  } finally {
    batchRunning = false
  }
}

async function startChrome(store: StoreRecord, headless: boolean): Promise<StoreRuntimeState> {
  const storeId = store.id
  await assertProfileNotInUse(store.profilePath)
  const chromePath = chromePathOrThrow()
  const activePortFile = path.join(store.profilePath, 'DevToolsActivePort')
  if (existsSync(activePortFile)) unlinkSync(activePortFile)
  const child = spawn(
    chromePath,
    [
      '--user-data-dir=' + store.profilePath,
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      // Restore session cookies as well as tabs through Chrome's own session handling.
      '--restore-last-session',
      ...(headless
        ? ['--headless=new', 'about:blank']
        : ['--new-window', store.startUrl || getSettings().defaultStartUrl])
    ],
    { detached: false, stdio: 'ignore', windowsHide: headless }
  )
  try {
    const cdp = await Promise.race([
      waitForDevTools(store.profilePath, child),
      new Promise<never>((_resolve, reject) => child.once('error', reject))
    ])
    await configureSessionRestore(cdp.port, cdp.webSocketUrl)
    const browserPid = await findChromeProcessPid(store.profilePath, true)
    const runtime: RunningChrome = {
      storeId,
      profilePath: store.profilePath,
      pid: browserPid || (child.exitCode === null ? child.pid : undefined),
      port: cdp.port,
      webSocketUrl: cdp.webSocketUrl
    }
    running.set(storeId, runtime)
    chromeProcessCacheAt = 0
    return { storeId, status: 'running', pid: runtime.pid, port: cdp.port }
  } catch (error) {
    if (child.pid && child.exitCode === null) child.kill()
    throw error
  }
}

async function refreshRuntime(
  storeId: string,
  duringOperation = false
): Promise<StoreRuntimeState> {
  const runtime = running.get(storeId)
  if (!runtime) return { storeId, status: 'not_started' }
  if (runtime.port > 0) {
    const endpoint = await readDevToolsEndpoint(runtime.profilePath)
    if (endpoint?.webSocketUrl === runtime.webSocketUrl) {
      return { storeId, status: 'running', pid: runtime.pid, port: runtime.port }
    }
  }
  const pending = operations.get(storeId)
  if (!duringOperation && pending) return pending
  const activePid = await findChromeProcessPid(runtime.profilePath, true)
  const currentOperation = operations.get(storeId)
  if (!duringOperation && currentOperation) return currentOperation
  if (activePid) {
    runtime.pid = activePid
    const endpoint = await readDevToolsEndpoint(runtime.profilePath)
    if (endpoint) {
      Object.assign(runtime, endpoint)
      return { storeId, status: 'running', pid: activePid, port: endpoint.port }
    }
    runtime.port = 0
    runtime.webSocketUrl = ''
    return {
      storeId,
      status: 'running',
      pid: activePid,
      message: 'Chrome 正在运行，但 CDP 当前不可用。'
    }
  }
  if (running.get(storeId) === runtime) {
    running.delete(storeId)
    writeLaunchHistory(storeId, 'exit', 'closed')
  }
  return { storeId, status: 'not_started' }
}

async function sendBrowserClose(webSocketUrl: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(webSocketUrl, { handshakeTimeout: 4000 })
    const timer = setTimeout(() => {
      socket.terminate()
      reject(new Error('CDP 关闭请求超时。'))
    }, 5000)
    socket.once('open', () => socket.send(JSON.stringify({ id: 1, method: 'Browser.close' })))
    socket.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (!isProcessAlive(pid)) return true
    await delay(200)
  }
  return !isProcessAlive(pid)
}

async function waitForChromeExit(profilePath: string, timeoutMs: number): Promise<number | null> {
  const pid = await findChromeProcessPid(profilePath, true)
  if (pid && !(await waitForProcessExit(pid, timeoutMs))) return pid
  // 再做一次进程命令行核验，防止 Chrome 启动器 PID 与实际浏览器 PID 不同。
  return findChromeProcessPid(profilePath, true)
}

async function stopChrome(runtime: RunningChrome): Promise<StoreRuntimeState> {
  const { storeId, profilePath } = runtime
  if (runtime.webSocketUrl) {
    try {
      await sendBrowserClose(runtime.webSocketUrl)
    } catch {
      // CDP may close its socket before the close acknowledgement.
    }
  }

  const activePid = await waitForChromeExit(profilePath, 7000)
  if (activePid) {
    throw new Error(
      'Chrome 未能完全退出（PID ' + activePid + '）。请在该店铺的 Chrome 窗口中手动关闭浏览器。'
    )
  }
  running.delete(storeId)
  chromeProcessCache = []
  chromeProcessCacheAt = 0
  return { storeId, status: 'not_started' }
}

async function discoverExistingRuntime(
  storeId: string,
  profilePath: string,
  processes: ChromeProcessInfo[],
  closing = false
): Promise<StoreRuntimeState> {
  const processInfo = findProfileProcess(profilePath, processes)
  if (!processInfo) return { storeId, status: 'not_started' }

  const { port, webSocketUrl } = (await readDevToolsEndpoint(profilePath)) ?? {
    port: 0,
    webSocketUrl: ''
  }

  const operation = operations.get(storeId)
  if (!closing && operation) return operation
  if (!isProcessAlive(processInfo.pid)) return { storeId, status: 'not_started' }
  if (!running.has(storeId))
    running.set(storeId, { storeId, profilePath, pid: processInfo.pid, port, webSocketUrl })
  return {
    storeId,
    status: 'running',
    pid: processInfo.pid,
    port: port || undefined,
    message: port ? undefined : '检测到 Chrome 正在运行，但没有恢复到 CDP 连接。'
  }
}

export async function getRuntimeStates(): Promise<StoreRuntimeState[]> {
  const stores = listStores()
  if (!stores.length) return []
  return Promise.all(
    stores.map(async (store) => {
      const pending = operations.get(store.id)
      if (pending) return pending
      const current = await refreshRuntime(store.id)
      return (
        operations.get(store.id) ??
        (current.status === 'running'
          ? current
          : await discoverExistingRuntime(store.id, store.profilePath, await listChromeProcesses()))
      )
    })
  )
}

export async function openProfileDirectory(storeId: string): Promise<void> {
  const store = getStore(storeId)
  const result = await shell.openPath(store.profilePath)
  if (result) throw new Error(result)
}
