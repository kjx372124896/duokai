import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { migrateReports } from './report-repository.mjs'
import { passwordHash, username } from './crypto.mjs'

export async function transaction(pool, callback) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const value = await callback(client)
    await client.query('COMMIT')
    return value
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}
export async function migrate(pool) {
  await migrateReports(pool)
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('server_app.migration'))")
    await db.query(sql)
  })
}
export async function bootstrap(pool, config) {
  for (const input of [
    {
      username: config.ADMIN_USERNAME || 'admin',
      password: config.ADMIN_PASSWORD,
      displayName: '管理员',
      role: 'admin'
    },
    {
      username: config.INITIAL_CLIENT_USERNAME,
      password: config.INITIAL_CLIENT_PASSWORD,
      displayName: '默认账号',
      role: 'client'
    }
  ]) {
    if (!input.username || !input.password) continue
    const name = username(input.username)
    if ((await pool.query('SELECT 1 FROM server_app.accounts WHERE username=$1', [name])).rowCount)
      continue
    await pool.query(
      'INSERT INTO server_app.accounts(id,username,display_name,password_hash,role) VALUES($1,$2,$3,$4,$5) ON CONFLICT(username) DO NOTHING',
      [randomUUID(), name, input.displayName, await passwordHash(input.password), input.role]
    )
  }
  if (
    !(await pool.query("SELECT 1 FROM server_app.accounts WHERE role='admin' AND enabled")).rowCount
  )
    throw new Error(
      'Configure ADMIN_USERNAME and ADMIN_PASSWORD in the server .env before startup.'
    )
}
export async function audit(db, actorId, action, subjectId, detail = {}) {
  await db.query(
    'INSERT INTO server_app.audit_events(actor_id,action,subject_id,detail) VALUES($1,$2,$3,$4::jsonb)',
    [actorId, action, subjectId, JSON.stringify(detail)]
  )
}
