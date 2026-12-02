import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopApi, StoreInput, StoreUpdateInput } from '../shared/types'

const api: DesktopApi = {
  getUpdateState: () => ipcRenderer.invoke('updates:state'),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  downloadUpdate: () => ipcRenderer.invoke('updates:download'),
  cancelUpdateDownload: () => ipcRenderer.invoke('updates:cancel'),
  installUpdate: () => ipcRenderer.invoke('updates:install'),
  onUpdateChanged: (handler) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      state: import('../shared/updates').UpdateState
    ): void => handler(state)
    ipcRenderer.on('updates:changed', listener)
    return () => ipcRenderer.removeListener('updates:changed', listener)
  },
  getAuthState: () => ipcRenderer.invoke('auth:state'),
  restoreAuth: () => ipcRenderer.invoke('auth:restore'),
  login: (username, password) => ipcRenderer.invoke('auth:login', username, password),
  logout: () => ipcRenderer.invoke('auth:logout'),
  retryConnection: () => ipcRenderer.invoke('auth:retry'),
  applyDeviceChange: (reason) => ipcRenderer.invoke('auth:device-change', reason),
  pollDeviceChange: () => ipcRenderer.invoke('auth:device-status'),
  onAuthChanged: (handler) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      state: import('../shared/auth').AuthState
    ): void => handler(state)
    ipcRenderer.on('auth:changed', listener)
    return () => ipcRenderer.removeListener('auth:changed', listener)
  },

  getCollectionState: () => ipcRenderer.invoke('reports:state'),
  startCollection: (range) => ipcRenderer.invoke('reports:start', range),
  retryCollection: (id, recreate = false) => ipcRenderer.invoke('reports:retry', id, recreate),
  stopCollection: () => ipcRenderer.invoke('reports:stop'),
  checkReportDatabase: () => ipcRenderer.invoke('reports:database'),
  openReportDirectory: () => ipcRenderer.invoke('reports:open-directory'),
  listStores: () => ipcRenderer.invoke('stores:list'),
  createStore: (input: StoreInput) => ipcRenderer.invoke('stores:create', input),
  updateStore: (id: string, input: StoreUpdateInput) =>
    ipcRenderer.invoke('stores:update', id, input),
  deleteStore: (id: string) => ipcRenderer.invoke('stores:delete', id),
  chooseDirectory: () => ipcRenderer.invoke('directories:choose'),
  chooseChromeExecutable: () => ipcRenderer.invoke('chrome:choose-executable'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setDefaultProfileRoot: (value: string) => ipcRenderer.invoke('settings:set-default-root', value),
  setChromeExecutablePath: (value: string) => ipcRenderer.invoke('settings:set-chrome-path', value),
  detectChrome: () => ipcRenderer.invoke('chrome:detect'),
  launchStore: (id: string) => ipcRenderer.invoke('chrome:launch', id),
  closeStore: (id: string) => ipcRenderer.invoke('chrome:close', id),
  runChromeBatch: (action, ids) => ipcRenderer.invoke('chrome:batch', action, ids),
  getRuntimeStates: () => ipcRenderer.invoke('chrome:runtime-states'),
  listLaunchHistory: () => ipcRenderer.invoke('logs:list'),
  openProfileDirectory: (id: string) => ipcRenderer.invoke('profiles:open-directory', id)
}

contextBridge.exposeInMainWorld('shopApi', api)
