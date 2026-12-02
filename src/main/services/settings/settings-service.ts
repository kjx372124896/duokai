import { app } from 'electron'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import type { AppSettings } from '../../../shared/types'
import { DEFAULT_START_URL } from '../../../shared/constants'
import { getSetting, setSetting } from '../../database/database'

export function getDefaultProfileRoot(): string {
  return getSetting('default_profile_root') || path.join(app.getPath('userData'), 'profiles')
}

export function getChromeExecutablePath(): string {
  return getSetting('chrome_executable_path') || ''
}

export function getSettings(): AppSettings {
  return {
    defaultProfileRoot: getDefaultProfileRoot(),
    chromeExecutablePath: getChromeExecutablePath(),
    defaultStartUrl: getSetting('default_start_url') || DEFAULT_START_URL
  }
}

export function setDefaultProfileRoot(value: string): AppSettings {
  if (!path.isAbsolute(value)) throw new Error('默认 Profile 根目录必须是绝对路径。')
  const target = path.resolve(value)
  mkdirSync(target, { recursive: true })
  if (!statSync(target).isDirectory()) throw new Error('默认 Profile 根目录无效。')
  setSetting('default_profile_root', target)
  return getSettings()
}

export function setChromeExecutablePath(value: string): AppSettings {
  if (!existsSync(value) || !statSync(value).isFile() || path.basename(value).toLowerCase() !== 'chrome.exe') {
    throw new Error('请选择有效的 chrome.exe 文件。')
  }
  setSetting('chrome_executable_path', path.resolve(value))
  return getSettings()
}
