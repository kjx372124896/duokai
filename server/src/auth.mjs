import { randomUUID } from 'node:crypto'
import { audit, transaction } from './database.mjs'
import {
  fail,
  hash,
  passwordHash,
  passwordMatches,
  publicKey,
  requestProof,
  text,
  token,
  username,
  uuid,
  verifySignature
} from './crypto.mjs'

const failures = new Map()
export const accountView = (row) => ({
  id: row.id,
  username: row.username,
  displayName: row.display_name,
  role: row.role
})

async function credentials(pool, input, role, address) {
  const name = username(input.username)
  const key = name + ':' + address
  const attempt = failures.get(key)
  if (attempt && attempt.until > Date.now() && attempt.count >= 10) fail('LOGIN_RATE_LIMIT', 429)
  const row = (
    await pool.query('SELECT * FROM server_app."账号" WHERE "用户名"=$1 AND "角色"=$2', [
      name,
      role
    ])
  ).rows[0]
  if (!row?.enabled || !(await passwordMatches(input.password, row.password_hash))) {
    const previous = attempt?.until > Date.now() ? attempt.count : 0
    failures.set(key, { count: previous + 1, until: Date.now() + 5 * 60_000 })
    if (failures.size > 10000)
      for (const [id, value] of failures) if (value.until < Date.now()) failures.delete(id)
    fail('INVALID_CREDENTIALS', 401)
  }
  failures.delete(key)
  return row
}

function deviceInput(input) {
  return {
    id: uuid(input?.id),
    publicKey: publicKey(input?.publicKey),
    label: text(input?.label, 120),
    platform: text(input?.platform, 120),
    fingerprint: /^[a-f0-9]{64}$/.test(input?.fingerprint || '') ? input.fingerprint : ''
  }
}
async function saveDevice(db, device) {
  const existing = (
    await db.query('SELECT "公钥" FROM server_app."设备" WHERE "编号"=$1', [device.id])
  ).rows[0]
  if (existing && existing.public_key !== device.publicKey) fail('DEVICE_KEY_CHANGED', 409)
  const saved = await db.query(
    'INSERT INTO server_app."设备"("编号","公钥","名称","平台","设备指纹") VALUES($1,$2,$3,$4,$5) ON CONFLICT("编号") DO UPDATE SET "名称"=excluded."名称","平台"=excluded."平台","最近在线时间"=now() WHERE server_app."设备"."公钥"=excluded."公钥" RETURNING "编号"',
    [device.id, device.publicKey, device.label, device.platform, device.fingerprint]
  )
  if (!saved.rowCount) fail('DEVICE_KEY_CHANGED', 409)
}
function challengeDevice(row) {
  return {
    id: row.device_id,
    publicKey: row.public_key,
    label: row.label,
    platform: row.platform,
    fingerprint: row.fingerprint
  }
}
async function readChallenge(db, input) {
  const row = (
    await db.query(
      'SELECT * FROM server_app."登录验证" WHERE "编号"=$1 AND "使用时间" IS NULL AND "到期时间">now() FOR UPDATE',
      [uuid(input.challengeId)]
    )
  ).rows[0]
  if (
    !row ||
    !verifySignature(row.public_key, ['login', row.id, row.nonce].join('\n'), input.signature)
  )
    fail('INVALID_LOGIN_PROOF', 401)
  const account = (
    await db.query('SELECT * FROM server_app."账号" WHERE "编号"=$1 FOR UPDATE', [row.account_id])
  ).rows[0]
  if (!account.enabled || account.revision !== row.revision) fail('LOGIN_CHALLENGE_EXPIRED', 401)
  return { challenge: row, account }
}

export async function adminLogin(pool, input, address) {
  const account = await credentials(pool, input, 'admin', address)
  const secret = token()
  const csrf = token()
  await pool.query(
    'INSERT INTO server_app."登录会话"("令牌摘要","账号编号","登录渠道","授权版本","请求校验令牌","到期时间") VALUES($1,$2,\'admin\',$3,$4,now()+interval \'12 hours\')',
    [hash(secret), account.id, account.revision, csrf]
  )
  return { token: secret, csrfToken: csrf, user: accountView(account) }
}
export async function authenticateAdmin(pool, request, mutation = false) {
  const cookie = (request.headers.cookie || '')
    .split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith('shop_admin='))
    ?.slice(11)
  const row = (
    await pool.query(
      'SELECT s."编号" AS "会话编号",s."请求校验令牌",a.* FROM server_app."登录会话" s JOIN server_app."账号" a ON a."编号"=s."账号编号" WHERE s."令牌摘要"=$1 AND s."登录渠道"=\'admin\' AND s."撤销时间" IS NULL AND s."到期时间">now() AND s."授权版本"=a."授权版本" AND a."启用" AND a."角色"=\'admin\'',
      [hash(cookie || '')]
    )
  ).rows[0]
  if (!row) fail('ADMIN_LOGIN_REQUIRED', 401)
  if (mutation && request.headers['x-csrf-token'] !== row.csrf_token) fail('INVALID_CSRF', 403)
  return { ...accountView(row), sessionId: row.session_id, csrfToken: row.csrf_token }
}

export async function createChallenge(pool, input, address) {
  const account = await credentials(pool, input, 'client', address)
  const device = deviceInput(input.device)
  const id = randomUUID()
  const nonce = token()
  await pool.query(
    'INSERT INTO server_app."登录验证"("编号","随机校验码","账号编号","设备编号","公钥","名称","平台","设备指纹","授权版本","到期时间") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval \'3 minutes\')',
    [
      id,
      nonce,
      account.id,
      device.id,
      device.publicKey,
      device.label,
      device.platform,
      device.fingerprint,
      account.revision
    ]
  )
  return {
    challengeId: id,
    nonce,
    bindingStatus:
      account.bound_device_id && account.bound_device_id !== device.id ? 'mismatch' : 'ready'
  }
}
export async function finishLogin(pool, input) {
  return transaction(pool, async (db) => {
    const { challenge, account } = await readChallenge(db, input)
    if (account.bound_device_id && account.bound_device_id !== challenge.device_id)
      fail('DEVICE_BOUND', 403)
    await saveDevice(db, challengeDevice(challenge))
    if (!account.bound_device_id) {
      account.revision++
      await db.query(
        'UPDATE server_app."账号" SET "绑定设备编号"=$2,"授权版本"=$3 WHERE "编号"=$1',
        [account.id, challenge.device_id, account.revision]
      )
      await audit(db, account.id, 'device.first_bound', challenge.device_id)
    }
    const secret = token()
    await db.query(
      'INSERT INTO server_app."登录会话"("令牌摘要","账号编号","设备编号","登录渠道","授权版本","到期时间") VALUES($1,$2,$3,\'client\',$4,now()+interval \'7 days\')',
      [hash(secret), account.id, challenge.device_id, account.revision]
    )
    await db.query('UPDATE server_app."登录验证" SET "使用时间"=now() WHERE "编号"=$1', [
      challenge.id
    ])
    await audit(db, account.id, 'client.login', challenge.device_id)
    return { token: secret, user: accountView(account) }
  })
}

export async function requestDeviceChange(pool, input) {
  return transaction(pool, async (db) => {
    const { challenge, account } = await readChallenge(db, input)
    if (account.bound_device_id === challenge.device_id) fail('DEVICE_ALREADY_BOUND', 409)
    await saveDevice(db, challengeDevice(challenge))
    const pending = (
      await db.query(
        'SELECT "编号","设备编号" FROM server_app."换机申请" WHERE "账号编号"=$1 AND "状态"=\'pending\' FOR UPDATE',
        [account.id]
      )
    ).rows[0]
    if (pending && pending.device_id !== challenge.device_id) fail('OTHER_CHANGE_PENDING', 409)
    const pollToken = token()
    let id = pending?.id
    if (pending)
      await db.query('UPDATE server_app."换机申请" SET "查询令牌摘要"=$2 WHERE "编号"=$1', [
        id,
        hash(pollToken)
      ])
    else {
      id = randomUUID()
      await db.query(
        'INSERT INTO server_app."换机申请"("编号","账号编号","原设备编号","设备编号","公钥","名称","平台","设备指纹","申请授权版本","查询令牌摘要","申请原因") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [
          id,
          account.id,
          account.bound_device_id,
          challenge.device_id,
          challenge.public_key,
          challenge.label,
          challenge.platform,
          challenge.fingerprint,
          account.revision,
          hash(pollToken),
          text(input.reason, 500)
        ]
      )
    }
    await db.query('UPDATE server_app."登录验证" SET "使用时间"=now() WHERE "编号"=$1', [
      challenge.id
    ])
    await audit(db, account.id, 'device.change_requested', id)
    return { id, pollToken, status: 'pending' }
  })
}
export async function deviceChangeStatus(pool, input) {
  const row = (
    await pool.query(
      'SELECT "状态","审核说明" FROM server_app."换机申请" WHERE "编号"=$1 AND "查询令牌摘要"=$2',
      [uuid(input.id), hash(text(input.pollToken, 100))]
    )
  ).rows[0]
  if (!row) fail('REQUEST_NOT_FOUND', 404)
  return { status: row.status, reason: row.review_reason }
}
export async function reviewDeviceChange(pool, actor, id, approve, reason) {
  return transaction(pool, async (db) => {
    const candidate = (
      await db.query('SELECT "账号编号" FROM server_app."换机申请" WHERE "编号"=$1', [uuid(id)])
    ).rows[0]
    if (!candidate) fail('REQUEST_ALREADY_REVIEWED', 409)
    const account = (
      await db.query('SELECT * FROM server_app."账号" WHERE "编号"=$1 FOR UPDATE', [
        candidate.account_id
      ])
    ).rows[0]
    const request = (
      await db.query('SELECT * FROM server_app."换机申请" WHERE "编号"=$1 FOR UPDATE', [id])
    ).rows[0]
    if (request.status !== 'pending') fail('REQUEST_ALREADY_REVIEWED', 409)
    if (approve) {
      if (
        !account.enabled ||
        account.revision !== request.expected_revision ||
        account.bound_device_id !== request.previous_device_id
      )
        fail('STALE_DEVICE_REQUEST', 409)
      await saveDevice(db, challengeDevice(request))
      await db.query(
        'UPDATE server_app."账号" SET "绑定设备编号"=$2,"授权版本"="授权版本"+1 WHERE "编号"=$1',
        [account.id, request.device_id]
      )
      await db.query(
        'UPDATE server_app."登录会话" SET "撤销时间"=now() WHERE "账号编号"=$1 AND "登录渠道"=\'client\' AND "撤销时间" IS NULL',
        [account.id]
      )
      await db.query(
        'UPDATE server_app."采集批次" SET "状态"=\'interrupted\',"租约到期时间"=now(),"任务内容"=jsonb_set("任务内容",\'{status}\',\'"interrupted"\'::jsonb) WHERE "账号编号"=$1 AND "状态"=\'running\'',
        [account.id]
      )
    }
    await db.query(
      'UPDATE server_app."换机申请" SET "状态"=$2,"审核人编号"=$3,"审核说明"=$4,"审核时间"=now() WHERE "编号"=$1',
      [id, approve ? 'approved' : 'rejected', actor.id, text(reason || '', 500, true)]
    )
    await audit(db, actor.id, approve ? 'device.change_approved' : 'device.change_rejected', id)
    return { status: approve ? 'approved' : 'rejected' }
  })
}

export async function guardClient(db, context) {
  const row = (
    await db.query(
      'SELECT a."编号" FROM server_app."账号" a JOIN server_app."登录会话" s ON s."账号编号"=a."编号" WHERE a."编号"=$1 AND a."启用" AND a."角色"=\'client\' AND a."绑定设备编号"=$2 AND a."授权版本"=$3 AND s."编号"=$4 AND s."授权版本"=a."授权版本" AND s."撤销时间" IS NULL AND s."到期时间">now() FOR SHARE OF a,s',
      [context.accountId, context.deviceId, context.revision, context.sessionId]
    )
  ).rows[0]
  if (!row) fail('DEVICE_AUTH_REVOKED', 401)
}
export async function authenticateClient(pool, request, route, body) {
  const bearer = (request.headers.authorization || '').replace(/^Bearer /, '')
  const timestamp = request.headers['x-device-time']
  const nonce = request.headers['x-device-nonce']
  if (
    !/^[a-f0-9]{64}$/.test(bearer) ||
    !/^\d{13}$/.test(timestamp || '') ||
    Math.abs(Date.now() - Number(timestamp)) > 120000 ||
    !/^[a-f0-9]{32,64}$/.test(nonce || '')
  )
    fail('CLIENT_LOGIN_REQUIRED', 401)
  return transaction(pool, async (db) => {
    const session = (
      await db.query(
        'SELECT s."编号" AS "会话编号",s."账号编号",s."设备编号",s."授权版本",d."公钥",a."用户名",a."显示名称" FROM server_app."登录会话" s JOIN server_app."账号" a ON a."编号"=s."账号编号" JOIN server_app."设备" d ON d."编号"=s."设备编号" WHERE s."令牌摘要"=$1 AND s."登录渠道"=\'client\' AND s."撤销时间" IS NULL AND s."到期时间">now() AND a."启用" AND a."绑定设备编号"=s."设备编号" AND a."授权版本"=s."授权版本"',
        [hash(bearer)]
      )
    ).rows[0]
    if (!session) fail('DEVICE_AUTH_REVOKED', 401)
    if (
      !verifySignature(
        session.public_key,
        requestProof(request.method, route, timestamp, nonce, body),
        request.headers['x-device-signature']
      )
    )
      fail('INVALID_DEVICE_PROOF', 401)
    const inserted = await db.query(
      'INSERT INTO server_app."请求防重放"("会话编号","随机校验码","到期时间") VALUES($1,$2,now()+interval \'5 minutes\') ON CONFLICT DO NOTHING RETURNING "随机校验码"',
      [session.session_id, nonce]
    )
    if (!inserted.rowCount) fail('REPLAYED_REQUEST', 401)
    const context = {
      accountId: session.account_id,
      deviceId: session.device_id,
      revision: session.revision,
      sessionId: session.session_id,
      user: {
        id: session.account_id,
        username: session.username,
        displayName: session.display_name,
        role: 'client'
      }
    }
    await guardClient(db, context)
    await db.query('DELETE FROM server_app."请求防重放" WHERE "到期时间"<now()')
    await db.query('UPDATE server_app."设备" SET "最近在线时间"=now() WHERE "编号"=$1', [
      session.device_id
    ])
    return context
  })
}
export async function createAccount(pool, actor, input) {
  const name = username(input.username)
  const password = await passwordHash(input.password)
  return transaction(pool, async (db) => {
    const row = (
      await db.query(
        'INSERT INTO server_app."账号"("用户名","显示名称","密码摘要","角色") VALUES($1,$2,$3,\'client\') RETURNING "编号","用户名","显示名称","角色"',
        [name, text(input.displayName || name, 120), password]
      )
    ).rows[0]
    await audit(db, actor.id, 'account.created', row.id)
    return accountView(row)
  })
}
