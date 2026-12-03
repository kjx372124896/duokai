import { spawn } from 'node:child_process'
import { mkdtemp, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const temporary = await mkdtemp(path.join(os.tmpdir(), 'shop-update-ui-'))
await mkdir(path.join(root, 'verification'), { recursive: true })
const env = { ...process.env, SHOP_UPDATE_UI_ROOT: root, SHOP_UPDATE_UI_DATA: temporary }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(
  path.join(root, 'node_modules/electron/dist/electron.exe'),
  [path.join(root, 'scripts/fixtures/update-ui-main.cjs')],
  { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
)
child.stdout.pipe(process.stdout)
child.stderr.pipe(process.stderr)
const timer = setTimeout(() => child.kill(), 45000)
try {
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  if (code !== 0) process.exitCode = 1
} finally {
  clearTimeout(timer)
}
