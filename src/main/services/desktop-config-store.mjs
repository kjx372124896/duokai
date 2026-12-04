import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parse } from 'dotenv'
import { DEFAULT_SERVER_URL } from '../../shared/client-config.mjs'

function isLoopbackAddress(value) {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname)
  } catch {
    return false
  }
}

export function readDesktopConfigStore({
  isPackaged,
  configDirectory,
  userDataDirectory,
  environment = process.env
}) {
  const file = path.join(configDirectory, '.env')
  const config = existsSync(file) ? parse(readFileSync(file)) : {}
  // Legacy clients share user data so profiles and device identities remain available.
  // Development endpoints must never overwrite the installed client's addresses.
  const savedFile = path.join(
    userDataDirectory,
    isPackaged ? 'client-config.json' : 'client-config.development.json'
  )
  const saved = {}
  try {
    const value = JSON.parse(readFileSync(savedFile, 'utf8'))
    for (const key of ['SERVER_URL', 'UPDATE_URL'])
      if (typeof value[key] === 'string' && !(isPackaged && isLoopbackAddress(value[key])))
        saved[key] = value[key]
  } catch {
    /* First launch has no persisted public addresses. */
  }
  const resolved = {
    SERVER_URL: DEFAULT_SERVER_URL,
    ...saved,
    ...config,
    ...Object.fromEntries(Object.entries(environment).filter(([, value]) => value !== undefined))
  }
  // An explicit .env/environment override still supports isolated local diagnostics.
  // Only public endpoints survive installer replacement.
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
