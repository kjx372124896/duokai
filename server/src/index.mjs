import { createReportPool } from './report-repository.mjs'
import { bootstrap, migrate } from './database.mjs'
import { createApp } from './app.mjs'
import { config, envFile, storageRoot } from './config.mjs'
const pool = createReportPool(envFile)
let server
try {
  await migrate(pool)
  await bootstrap(pool, config)
  const port = Number(config.SERVER_PORT || 8788)
  server = createApp({
    pool,
    storageRoot,
    publicOrigin: config.PUBLIC_ORIGIN || 'http://127.0.0.1:' + port,
    legacyRoot: config.LEGACY_REPORT_ROOT || ''
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, config.SERVER_HOST || '127.0.0.1', resolve)
  })
  console.log('Shop Multi Open API ready on port ' + port + '. Admin page /admin')
} catch {
  console.error('Server startup failed. Check server/.env and PostgreSQL permissions.')
  await pool.end()
  process.exitCode = 1
}
let closing = false
async function close() {
  if (closing) return
  closing = true
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()))
  await pool.end()
}
process.on('SIGTERM', () => void close())
process.on('SIGINT', () => void close())
