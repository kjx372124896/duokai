import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parse } from 'dotenv'
import { createReportPool, migrateReports } from '../server/src/report-repository.mjs'
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = path.join(root, '.local-postgres')
const data = path.join(directory, 'data')
const bin = process.env.POSTGRES_BIN || 'D:/PostgreSQL/17/bin'
const executable = (name) => path.join(bin, name + (process.platform === 'win32' ? '.exe' : ''))
const execute = promisify(execFile)
const action = process.argv[2] || 'start'
const invoke = (name, args) =>
  execute(executable(name), args, { windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024 })
async function allocatePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}
async function control(args) {
  await new Promise((resolve, reject) => {
    const child = spawn(executable('pg_ctl'), ['-D', data, ...args], {
      windowsHide: true,
      stdio: 'ignore'
    })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('PostgreSQL operation timed out'))
    }, 60000)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve() : reject(new Error('PostgreSQL operation failed'))
    })
  })
}
try {
  if (!['start', 'stop'].includes(action)) throw new Error('Use start or stop.')
  if (action === 'stop') {
    if (existsSync(path.join(data, 'PG_VERSION'))) await control(['-m', 'fast', '-w', 'stop'])
    console.log('本项目的本地 PostgreSQL 已停止。')
  } else {
    if (!existsSync(path.join(data, 'PG_VERSION'))) {
      if (!process.argv.includes('--init'))
        throw new Error('首次初始化请运行 pnpm db:local -- --init。')
      await mkdir(directory, { recursive: true })
      const password = randomBytes(32).toString('hex')
      const passwordFile = path.join(directory, 'init-password')
      await writeFile(passwordFile, password, { flag: 'wx', mode: 0o600 })
      try {
        await invoke('initdb', [
          '-D',
          data,
          '-U',
          'shop_multi_open_dev',
          '--encoding=UTF8',
          '--no-locale',
          '--auth-host=scram-sha-256',
          '--auth-local=trust',
          '--pwfile=' + passwordFile
        ])
      } finally {
        await unlink(passwordFile)
      }
      await writeFile(
        path.join(root, 'server', '.env'),
        [
          'PGHOST=127.0.0.1',
          'PGPORT=54329',
          'PGDATABASE=postgres',
          'PGUSER=shop_multi_open_dev',
          'PGPASSWORD=' + password,
          'PGSSLMODE=disable',
          'PGSSLROOTCERT='
        ].join('\n') + '\n'
      )
    }
    let running = false
    const configured = parse(await readFile(path.join(root, 'server', '.env')))
    if (
      !['127.0.0.1', 'localhost'].includes(configured.PGHOST) ||
      configured.PGUSER !== 'shop_multi_open_dev'
    ) {
      throw new Error(
        '当前 server/.env 使用其他数据库连接，请直接启动应用。管理本项目本地实例时请先恢复它的本地 .env 配置。'
      )
    }
    try {
      await invoke('pg_ctl', ['-D', data, 'status'])
      running = true
    } catch {
      /* Start the project's own stopped cluster. */
    }
    const portFile = path.join(directory, 'port')
    const port = existsSync(portFile)
      ? Number(await readFile(portFile, 'utf8'))
      : await allocatePort()
    if (!Number.isInteger(port) || port < 1024 || port > 65535)
      throw new Error('Invalid development port')
    await writeFile(portFile, String(port))
    const localEnv = await readFile(path.join(root, 'server', '.env'), 'utf8')
    await writeFile(
      path.join(root, 'server', '.env'),
      localEnv.replace(/^PGPORT=.*$/m, 'PGPORT=' + port)
    )
    if (!running)
      await control([
        '-l',
        path.join(directory, 'server.log'),
        '-o',
        '-h 127.0.0.1 -p ' + port,
        '-w',
        'start'
      ])
    let pool = createReportPool(path.join(root, 'server', '.env'))
    const existing = await pool.query("SELECT 1 FROM pg_database WHERE datname='shop_multi_open'")
    if (!existing.rowCount) await pool.query('CREATE DATABASE shop_multi_open')
    await pool.end()
    const env = await readFile(path.join(root, 'server', '.env'), 'utf8')
    await writeFile(
      path.join(root, 'server', '.env'),
      env.replace(/^PGDATABASE=.*$/m, 'PGDATABASE=shop_multi_open')
    )
    pool = createReportPool(path.join(root, 'server', '.env'))
    try {
      await migrateReports(pool)
    } finally {
      await pool.end()
    }
    console.log('本地开发数据库已就绪，127.0.0.1:' + port + ' / shop_multi_open / shop_reports。')
  }
} catch (error) {
  console.error(
    error.message?.startsWith('首次') || error.message?.startsWith('当前 server/.env')
      ? error.message
      : '本地 PostgreSQL 操作失败，请检查 PostgreSQL 安装路径、.env 端口和 .local-postgres/server.log。'
  )
  process.exitCode = 1
}
