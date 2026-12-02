import { createReportPool } from './report-repository.mjs'
import { migrate, bootstrap } from './database.mjs'
import { config, envFile } from './config.mjs'
const pool = createReportPool(envFile)
try {
  await migrate(pool)
  await bootstrap(pool, config)
  console.log('Server database and administrator initialized.')
} catch {
  console.error('Server migration failed. Check server/.env and PostgreSQL permissions.')
  process.exitCode = 1
} finally {
  await pool.end()
}
