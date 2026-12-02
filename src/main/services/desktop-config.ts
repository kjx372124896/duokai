import { app } from 'electron'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parse } from 'dotenv'
import { DEFAULT_SERVER_URL } from '../../shared/client-config.mjs'

export function readDesktopConfig(): Record<string, string> {
  const file = path.join(
    app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath(),
    '.env'
  )
  const config = existsSync(file) ? parse(readFileSync(file)) : {}
  const savedFile = path.join(app.getPath('userData'), 'client-config.json')
  const saved: Record<string, string> = {}
  try {
    const value = JSON.parse(readFileSync(savedFile, 'utf8'))
    for (const key of ['SERVER_URL', 'UPDATE_URL'])
      if (typeof value[key] === 'string') saved[key] = value[key]
  } catch {
    /* First launch has no persisted public addresses. */
  }
  const resolved = {
    SERVER_URL: DEFAULT_SERVER_URL,
    ...saved,
    ...config,
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined
      )
    )
  }
  // NSIS may replace the installation directory. Persist only public endpoints.
  for (const key of ['SERVER_URL', 'UPDATE_URL']) {
    const value = resolved[key]
    if (value === '') {
      saved[key] = ''
      continue
    }
    if (!value) continue
    try {
      const url = new URL(value)
      if (
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (url.protocol !== 'https:' &&
          !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      )
        continue
      saved[key] = value
    } catch {
      /* The service reports invalid configured addresses. */
    }
  }
  if (JSON.stringify(saved) !== (existsSync(savedFile) ? readFileSync(savedFile, 'utf8') : '{}')) {
    writeFileSync(savedFile + '.tmp', JSON.stringify(saved), { mode: 0o600 })
    renameSync(savedFile + '.tmp', savedFile)
  }
  return resolved
}
