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
    await pool.query('SELECT * FROM server_app.accounts WHERE username=$1 AND role=$2', [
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
    await db.query('SELECT public_key FROM server_app.devices WHERE id=$1', [device.id])
  ).rows[0]
  if (existing && existing.public_key !== device.publicKey) fail('DEVICE_KEY_CHANGED', 409)
  const saved = await db.query(
    'INSERT INTO server_app.devices(id,public_key,label,platform,fingerprint) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET label=excluded.label,platform=excluded.platform,last_seen_at=now() WHERE server_app.devices.public_key=excluded.public_key RETURNING id',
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
      'SELECT * FROM server_app.login_challenges WHERE id=$1 AND used_at IS NULL AND expires_at>now() FOR UPDATE',
      [uuid(input.challengeId)]
    )
  ).rows[0]
  if (
    !row ||
    !verifySignature(row.public_key, ['login', row.id, row.nonce].join('\n'), input.signature)
  )
    fail('INVALID_LOGIN_PROOF', 401)
  const account = (
    await db.query('SELECT * FROM server_app.accounts WHERE id=$1 FOR UPDATE', [row.account_id])
  ).rows[0]
  if (!account.enabled || account.revision !== row.revision) fail('LOGIN_CHALLENGE_EXPIRED', 401)
  return { challenge: row, account }
}

export async function adminLogin(pool, input, address) {
  const account = await credentials(pool, input, 'admin', address)
  const secret = token()
  const csrf = token()
  await pool.query(
    "INSERT INTO server_app.sessions(token_hash,account_id,channel,revision,csrf_token,expires_at) VALUES($1,$2,'admin',$3,$4,now()+interval '12 hours')",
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
      "SELECT s.id AS session_id,s.csrf_token,a.* FROM server_app.sessions s JOIN server_app.accounts a ON a.id=s.account_id WHERE s.token_hash=$1 AND s.channel='admin' AND s.revoked_at IS NULL AND s.expires_at>now() AND s.revision=a.revision AND a.enabled AND a.role='admin'",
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
    "INSERT INTO server_app.login_challenges(id,nonce,account_id,device_id,public_key,label,platform,fingerprint,revision,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '3 minutes')",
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
      await db.query('UPDATE server_app.accounts SET bound_device_id=$2,revision=$3 WHERE id=$1', [
        account.id,
        challenge.device_id,
        account.revision
      ])
      await audit(db, account.id, 'device.first_bound', challenge.device_id)
    }
    const secret = token()
    await db.query(
      "INSERT INTO server_app.sessions(token_hash,account_id,device_id,channel,revision,expires_at) VALUES($1,$2,$3,'client',$4,now()+interval '7 days')",
      [hash(secret), account.id, challenge.device_id, account.revision]
    )
    await db.query('UPDATE server_app.login_challenges SET used_at=now() WHERE id=$1', [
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
        "SELECT id,device_id FROM server_app.device_changes WHERE account_id=$1 AND status='pending' FOR UPDATE",
        [account.id]
      )
    ).rows[0]
    if (pending && pending.device_id !== challenge.device_id) fail('OTHER_CHANGE_PENDING', 409)
    const pollToken = token()
    let id = pending?.id
    if (pending)
      await db.query('UPDATE server_app.device_changes SET poll_token_hash=$2 WHERE id=$1', [
        id,
        hash(pollToken)
      ])
    else {
      id = randomUUID()
      await db.query(
        'INSERT INTO server_app.device_changes(id,account_id,previous_device_id,device_id,public_key,label,platform,fingerprint,expected_revision,poll_token_hash,reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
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
    await db.query('UPDATE server_app.login_challenges SET used_at=now() WHERE id=$1', [
      challenge.id
    ])
    await audit(db, account.id, 'device.change_requested', id)
    return { id, pollToken, status: 'pending' }
  })
}
export async function deviceChangeStatus(pool, input) {
  const row = (
    await pool.query(
      'SELECT status,review_reason FROM server_app.device_changes WHERE id=$1 AND poll_token_hash=$2',
      [uuid(input.id), hash(text(input.pollToken, 100))]
    )
  ).rows[0]
  if (!row) fail('REQUEST_NOT_FOUND', 404)
  return { status: row.status, reason: row.review_reason }
}
export async function reviewDeviceChange(pool, actor, id, approve, reason) {
  return transaction(pool, async (db) => {
    const candidate = (
      await db.query('SELECT account_id FROM server_app.device_changes WHERE id=$1', [uuid(id)])
    ).rows[0]
    if (!candidate) fail('REQUEST_ALREADY_REVIEWED', 409)
    const account = (
      await db.query('SELECT * FROM server_app.accounts WHERE id=$1 FOR UPDATE', [
        candidate.account_id
      ])
    ).rows[0]
    const request = (
      await db.query('SELECT * FROM server_app.device_changes WHERE id=$1 FOR UPDATE', [id])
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
        'UPDATE server_app.accounts SET bound_device_id=$2,revision=revision+1 WHERE id=$1',
        [account.id, request.device_id]
      )
      await db.query(
        "UPDATE server_app.sessions SET revoked_at=now() WHERE account_id=$1 AND channel='client' AND revoked_at IS NULL",
        [account.id]
      )
      await db.query(
        "UPDATE server_app.batches SET status='interrupted',lease_until=now(),payload=jsonb_set(payload,'{status}','\"interrupted\"'::jsonb) WHERE account_id=$1 AND status='running'",
        [account.id]
      )
    }
    await db.query(
      'UPDATE server_app.device_changes SET status=$2,reviewed_by=$3,review_reason=$4,reviewed_at=now() WHERE id=$1',
      [id, approve ? 'approved' : 'rejected', actor.id, text(reason || '', 500, true)]
    )
    await audit(db, actor.id, approve ? 'device.change_approved' : 'device.change_rejected', id)
    return { status: approve ? 'approved' : 'rejected' }
  })
}

export async function guardClient(db, context) {
  const row = (
    await db.query(
      "SELECT a.id FROM server_app.accounts a JOIN server_app.sessions s ON s.account_id=a.id WHERE a.id=$1 AND a.enabled AND a.role='client' AND a.bound_device_id=$2 AND a.revision=$3 AND s.id=$4 AND s.revision=a.revision AND s.revoked_at IS NULL AND s.expires_at>now() FOR SHARE OF a,s",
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
        "SELECT s.id AS session_id,s.account_id,s.device_id,s.revision,d.public_key,a.username,a.display_name FROM server_app.sessions s JOIN server_app.accounts a ON a.id=s.account_id JOIN server_app.devices d ON d.id=s.device_id WHERE s.token_hash=$1 AND s.channel='client' AND s.revoked_at IS NULL AND s.expires_at>now() AND a.enabled AND a.bound_device_id=s.device_id AND a.revision=s.revision",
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
      "INSERT INTO server_app.request_nonces(session_id,nonce,expires_at) VALUES($1,$2,now()+interval '5 minutes') ON CONFLICT DO NOTHING RETURNING nonce",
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
    await db.query('DELETE FROM server_app.request_nonces WHERE expires_at<now()')
    await db.query('UPDATE server_app.devices SET last_seen_at=now() WHERE id=$1', [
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
        "INSERT INTO server_app.accounts(username,display_name,password_hash,role) VALUES($1,$2,$3,'client') RETURNING id,username,display_name,role",
        [name, text(input.displayName || name, 120), password]
      )
    ).rows[0]
    await audit(db, actor.id, 'account.created', row.id)
    return accountView(row)
  })
}
