import { app, BrowserWindow, ipcMain } from 'electron'
import electronUpdater from 'electron-updater'
import { readDesktopConfig } from '../desktop-config'
import { UpdateController, updateSources } from './update-controller.mjs'
import type { UpdateState } from '../../../shared/updates'

let controller: UpdateController
export function initializeUpdates(canInstall: () => boolean): void {
  let sources = updateSources({})
  let configError = false
  try {
    sources = updateSources(readDesktopConfig())
  } catch {
    configError = true
  }
  controller = new UpdateController({
    currentVersion: app.getVersion(),
    sources,
    createUpdater: (options) => {
      const updater = new electronUpdater.NsisUpdater(options)
      updater.logger = null
      return updater
    },
    enabled: !configError && app.isPackaged && process.platform === 'win32',
    disabledMessage: configError ? '更新地址配置无效，请检查 UPDATE_URL。' : '开发模式不安装更新。',
    canInstall
  })
  controller.on('changed', (state: UpdateState) => {
    for (const window of BrowserWindow.getAllWindows())
      if (!window.isDestroyed()) window.webContents.send('updates:changed', state)
  })
  ipcMain.handle('updates:state', () => controller.snapshot())
  ipcMain.handle('updates:check', () => controller.check())
  ipcMain.handle('updates:download', () => controller.download())
  ipcMain.handle('updates:cancel', () => controller.cancel())
  ipcMain.handle('updates:install', () => controller.install())
  if (app.isPackaged && process.platform === 'win32') {
    const timer = setTimeout(() => void controller.check(), 15000)
    timer.unref()
    const interval = setInterval(() => void controller.check(), 6 * 60 * 60 * 1000)
    interval.unref()
    app.once('before-quit', () => {
      clearTimeout(timer)
      clearInterval(interval)
      controller.cancel()
    })
  }
}
export function isInstallingUpdate(): boolean {
  return controller?.snapshot().status === 'installing'
}
