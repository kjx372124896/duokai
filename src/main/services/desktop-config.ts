import { app } from 'electron'
import path from 'node:path'
import { readDesktopConfigStore } from './desktop-config-store.mjs'

export function readDesktopConfig(): Record<string, string> {
  return readDesktopConfigStore({
    isPackaged: app.isPackaged,
    configDirectory: app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath(),
    userDataDirectory: app.getPath('userData')
  })
}
