import { app, dialog, ipcMain } from 'electron'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { isInstallingUpdate } from '../services/updates/update-service'
import {
  applyDeviceChange,
  getAuthState,
  login,
  logout,
  pollDeviceChange,
  requireOnline,
  restoreAuth
} from '../services/auth/auth-service'
import type { StoreInput, StoreUpdateInput } from '../../shared/types'
import { listLaunchHistory } from '../database/database'
import {
  closeStore,
  detectChrome,
  getRuntimeStates,
  isStoreRunning,
  isStoreReserved,
  launchStore,
  openProfileDirectory,
  runChromeBatch
} from '../services/chrome/chrome-service'
import {
  checkReportDatabase,
  getCollectionState,
  openReportDirectory,
  retryCollection,
  shutdownCollection,
  startCollection,
  stopCollection,
  synchronizeCollections
} from '../services/reports/collection-service'
import {
  createStore,
  deleteStoreRecord,
  flushStoreChanges,
  getStore,
  listStores,
  synchronizeStores,
  updateStore
} from '../services/stores/store-service'
import {
  getSettings,
  setChromeExecutablePath,
  setDefaultProfileRoot
} from '../services/settings/settings-service'

let accountRestore: Promise<import('../../shared/auth').AuthState> | undefined
let accountTransition = false
const businessRequests = new Set<Promise<unknown>>()
export function businessOperationsActive(): boolean {
  return accountTransition || businessRequests.size > 0
}
async function exclusive<T>(action: () => Promise<T>): Promise<T> {
  if (isInstallingUpdate()) throw new Error('正在安装更新，请稍后重试。')
  if (accountTransition) throw new Error('账号正在切换，请稍后重试。')
  accountTransition = true
  try {
    await Promise.allSettled([...businessRequests])
    return await action()
  } finally {
    accountTransition = false
  }
}
async function syncAccount(): Promise<void> {
  await synchronizeStores()
  await synchronizeCollections()
}
export function registerIpcHandlers(): void {
  const handle = (channel: string, handler: Parameters<typeof ipcMain.handle>[1]): void => {
    ipcMain.handle(channel, (event, ...args) => {
      if (isInstallingUpdate()) throw new Error('正在安装更新，请稍后重试。')
      if (accountTransition) throw new Error('账号正在切换，请稍后重试。')
      const operation = (async () => {
        await requireOnline()
        return handler(event, ...args)
      })()
      businessRequests.add(operation)
      void operation.finally(() => businessRequests.delete(operation)).catch(() => undefined)
      return operation
    })
  }
  ipcMain.handle('auth:state', () => getAuthState())
  ipcMain.handle('auth:restore', () => {
    if (!accountRestore)
      accountRestore = exclusive(async () => {
        const state = await restoreAuth()
        if (state.status === 'authenticated') await syncAccount()
        return getAuthState()
      }).finally(() => {
        accountRestore = undefined
      })
    return accountRestore
  })
  ipcMain.handle('auth:login', (_event, username: string, password: string) =>
    exclusive(async () => {
      await shutdownCollection()
      const state = await login(username, password)
      if (state.status === 'authenticated') await syncAccount()
      return getAuthState()
    })
  )
  ipcMain.handle('auth:retry', () =>
    exclusive(async () => {
      await requireOnline()
      await syncAccount()
      return getAuthState()
    })
  )
  ipcMain.handle('auth:logout', () =>
    exclusive(async () => {
      await shutdownCollection()
      const running = await getRuntimeStates()
      for (const store of running) if (store.status === 'running') await closeStore(store.storeId)
      return logout()
    })
  )
  ipcMain.handle('auth:device-change', (_event, reason: string) => applyDeviceChange(reason))
  ipcMain.handle('auth:device-status', () => pollDeviceChange())

  handle('stores:list', () => listStores())
  handle('stores:create', async (_event, input: StoreInput) => {
    const store = createStore(input)
    await flushStoreChanges()
    return store
  })
  handle('stores:update', async (_event, id: string, input: StoreUpdateInput) => {
    if (isStoreReserved(id)) throw new Error('该店铺已进入采集队列，请等待采集结束后编辑。')
    const store = updateStore(id, input)
    await flushStoreChanges()
    return store
  })
  handle('stores:delete', async (_event, id: string) => {
    getStore(id)
    const states = await getRuntimeStates()
    if (
      states.some((state) => state.storeId === id && state.status === 'running') ||
      isStoreRunning(id)
    ) {
      throw new Error('请先关闭该店铺的 Chrome 浏览器，再删除店铺记录。')
    }
    const result = deleteStoreRecord(id)
    await flushStoreChanges()
    return result
  })
  handle('directories:choose', async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    return result.canceled ? null : result.filePaths[0] || null
  })
  handle('chrome:choose-executable', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Google Chrome', extensions: ['exe'] }]
    })
    return result.canceled ? null : result.filePaths[0] || null
  })
  handle('settings:get', () => getSettings())
  handle('settings:set-default-root', (_event, value: string) => setDefaultProfileRoot(value))
  handle('settings:set-chrome-path', (_event, value: string) => setChromeExecutablePath(value))
  handle('chrome:detect', () => detectChrome())
  handle('chrome:launch', (_event, id: string) => launchStore(id))
  handle('chrome:close', (_event, id: string) => {
    getStore(id)
    return closeStore(id)
  })
  handle('chrome:batch', (_event, action: unknown, ids: unknown) => runChromeBatch(action, ids))
  handle('chrome:runtime-states', () => getRuntimeStates())
  handle('logs:list', () => listLaunchHistory())
  handle('reports:state', () => getCollectionState())
  handle('reports:start', (_event, reportDate: unknown) => startCollection(reportDate))
  handle('reports:retry', (_event, id: unknown, recreate: unknown) => retryCollection(id, recreate))
  ipcMain.handle('reports:stop', () => stopCollection())
  handle('reports:database', () => checkReportDatabase())
  handle('reports:open-directory', () => openReportDirectory())
  handle('profiles:open-directory', (_event, id: string) => openProfileDirectory(id))
  handle('app:get-default-profile-root', () => path.join(app.getPath('userData'), 'profiles'))
  handle('app:validate-chrome-path', (_event, value: string) => {
    return Boolean(
      value &&
      existsSync(value) &&
      statSync(value).isFile() &&
      path.basename(value).toLowerCase() === 'chrome.exe'
    )
  })
}
