import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'dotenv'
export const serverRoot = fileURLToPath(new URL('../', import.meta.url))
export const envFile = process.env.SHOP_SERVER_ENV_FILE || path.join(serverRoot, '.env')
let file = {}
try {
  file = parse(readFileSync(envFile))
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}
export const config = { ...file, ...process.env }
export const storageRoot = path.resolve(serverRoot, config.SERVER_STORAGE_ROOT || './data')
