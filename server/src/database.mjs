import { randomUUID } from 'node:crypto'
import { migrateDatabase } from './schema-migration.mjs'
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
  await migrateDatabase(pool)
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
    if ((await pool.query('SELECT 1 FROM server_app."账号" WHERE "用户名"=$1', [name])).rowCount)
      continue
    await pool.query(
      'INSERT INTO server_app."账号"("编号","用户名","显示名称","密码摘要","角色") VALUES($1,$2,$3,$4,$5) ON CONFLICT("用户名") DO NOTHING',
      [randomUUID(), name, input.displayName, await passwordHash(input.password), input.role]
    )
  }
  if (
    !(await pool.query('SELECT 1 FROM server_app."账号" WHERE "角色"=\'admin\' AND "启用"'))
      .rowCount
  )
    throw new Error(
      'Configure ADMIN_USERNAME and ADMIN_PASSWORD in the server .env before startup.'
    )
}
export async function audit(db, actorId, action, subjectId, detail = {}) {
  await db.query(
    'INSERT INTO server_app."操作审计"("操作人编号","操作","对象编号","详情") VALUES($1,$2,$3,$4::jsonb)',
    [actorId, action, subjectId, JSON.stringify(detail)]
  )
}
