import { app, BrowserWindow, shell } from 'electron'
import { join } from 'node:path'
import { existsSync, mkdirSync } from 'node:fs'
import appIcon from '../../resources/shop-logo.png?asset'
import { initDatabase } from './database/database'
import { businessOperationsActive, registerIpcHandlers } from './ipc/handlers'
import { initializeUpdates } from './services/updates/update-service'
import {
  collectionActive,
  initializeCollections,
  shutdownCollection,
  stopCollection
} from './services/reports/collection-service'

import { setAuthUnavailableHandler } from './services/auth/auth-service'

if (process.env.SHOP_MULTI_OPEN_DATA_ROOT) {
  mkdirSync(process.env.SHOP_MULTI_OPEN_DATA_ROOT, { recursive: true })
  app.setPath('userData', process.env.SHOP_MULTI_OPEN_DATA_ROOT)
} else if (app.isPackaged) {
  const developmentData = join(app.getPath('appData'), 'shop-multi-open')
  if (
    !existsSync(join(app.getPath('userData'), 'shop-multi-open.sqlite')) &&
    existsSync(join(developmentData, 'shop-multi-open.sqlite'))
  )
    app.setPath('userData', developmentData)
}

const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) app.quit()

// 仅开发模式开放本机 DevTools 调试端口，生产版本不会启用。
if (process.env.ELECTRON_RENDERER_URL) {
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1')
  app.commandLine.appendSwitch('remote-debugging-port', '9230')
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#f5f7fb',
    icon: appIcon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  mainWindow.once('ready-to-show', () => mainWindow.show())
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (process.env.ELECTRON_RENDERER_URL && url.startsWith(process.env.ELECTRON_RENDERER_URL))
      return
    if (!url.startsWith('file://')) event.preventDefault()
  })
  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  if (!singleInstance) return
  app.setAppUserModelId('com.kejinxi.shop-multi-open')
  app.setName('店铺多开')
  initDatabase()
  initializeCollections()
  setAuthUnavailableHandler(stopCollection)
  initializeUpdates(() => !collectionActive() && !businessOperationsActive())
  registerIpcHandlers()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('second-instance', () => {
  const window = BrowserWindow.getAllWindows()[0]
  if (window?.isMinimized()) window.restore()
  window?.show()
  window?.focus()
})

let shuttingDown = false
app.on('before-quit', (event) => {
  if (shuttingDown || !collectionActive()) return
  event.preventDefault()
  shuttingDown = true
  void shutdownCollection().finally(() => app.quit())
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// 关闭管理器窗口不会自动关闭已打开的 Chrome，避免误关用户正在操作的店铺。
