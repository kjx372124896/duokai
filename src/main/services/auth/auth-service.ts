import { app, BrowserWindow, safeStorage } from 'electron'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname, platform, release } from 'node:os'
import path from 'node:path'
import { parse } from 'dotenv'
import type { AuthState, ClientUser } from '../../../shared/auth'
import { setAccountId } from './context'

interface Identity {
  id: string
  privateKey: string
  publicKey: string
  label: string
  platform: string
  fingerprint: string
}
interface Vault {
  identity: Identity
  session?: { token: string; user: ClientUser }
  pending?: { id: string; pollToken: string }
}
let vault: Vault
let state: AuthState
let proof: { challengeId: string; signature: string } | undefined
let onUnavailable: () => Promise<void> = async () => {}
let verification: Promise<void> | undefined
let restore: Promise<AuthState> | undefined
let timer: NodeJS.Timeout | undefined

function file(): string {
  return path.join(app.getPath('userData'), 'client-identity.bin')
}
function save(): void {
  if (!safeStorage.isEncryptionAvailable())
    throw new Error('系统凭据加密不可用，无法保存设备授权。')
  const target = file(),
    temporary = target + '.tmp'
  writeFileSync(temporary, safeStorage.encryptString(JSON.stringify(vault)), { mode: 0o600 })
  renameSync(temporary, target)
}
function initialize(): void {
  if (state) return
  const configFile = path.join(
    app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath(),
    '.env'
  )
  const config = existsSync(configFile) ? parse(readFileSync(configFile)) : {}
  const url = new URL(process.env.SERVER_URL || config.SERVER_URL || 'http://127.0.0.1:8788')
  if (
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  )
    throw new Error('服务地址须为 HTTPS；本机模拟可使用 http://127.0.0.1:8788。')
  if (existsSync(file())) {
    try {
      vault = JSON.parse(safeStorage.decryptString(readFileSync(file()))) as Vault
    } catch {
      throw new Error(
        '设备凭据无法解密，请使用原 Windows 用户，或备份并移除 client-identity.bin 后申请换机。'
      )
    }
  } else {
    const keys = generateKeyPairSync('ed25519')
    vault = {
      identity: {
        id: randomUUID(),
        privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        label: hostname(),
        platform: platform() + ' ' + release(),
        fingerprint: createHash('sha256')
          .update(hostname() + '\n' + platform() + '\n' + process.arch)
          .digest('hex')
      }
    }
    save()
  }
  state = {
    status: vault.session ? 'offline' : vault.pending ? 'pending' : 'signedOut',
    serverUrl: url.origin,
    deviceLabel: vault.identity.label,
    user: vault.session?.user
  }
  timer = setInterval(() => {
    if (vault.session) void requireOnline().catch(() => undefined)
  }, 10_000)
  timer.unref()
}
function emit(patch: Partial<AuthState>): void {
  state = { ...state, ...patch }
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send('auth:changed', state)
}
export function getAuthState(): AuthState {
  initialize()
  return structuredClone(state)
}
export function setAuthUnavailableHandler(handler: () => Promise<void>): void {
  onUnavailable = handler
}
function failure(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}
async function unavailable(revoked: boolean, message: string): Promise<void> {
  if (revoked) {
    delete vault.session
    save()
  }
  emit({
    status: revoked ? 'signedOut' : 'offline',
    message,
    user: revoked ? undefined : state.user
  })
  // Keep the owner context while stopping Chrome so cleanup still resolves the local profile.
  await onUnavailable()
}
export async function serverRequest<T>(
  method: string,
  route: string,
  data?: unknown,
  signed = true
): Promise<T> {
  initialize()
  const body = Buffer.isBuffer(data)
    ? data
    : data === undefined
      ? Buffer.alloc(0)
      : Buffer.from(JSON.stringify(data))
  const headers: Record<string, string> = {
    'content-type': Buffer.isBuffer(data) ? 'text/csv' : 'application/json'
  }
  if (signed) {
    if (!vault.session) throw failure('请先登录客户端账号。', 'CLIENT_LOGIN_REQUIRED')
    const timestamp = String(Date.now()),
      nonce = randomBytes(20).toString('hex')
    const digest = createHash('sha256').update(body).digest('hex')
    headers.authorization = 'Bearer ' + vault.session.token
    headers['x-device-time'] = timestamp
    headers['x-device-nonce'] = nonce
    headers['x-device-signature'] = sign(
      null,
      Buffer.from([method, route, timestamp, nonce, digest].join('\n')),
      vault.identity.privateKey
    ).toString('base64')
  }
  let response: Response
  try {
    response = await fetch(state.serverUrl + route, {
      method,
      headers,
      body: body.length ? new Uint8Array(body).buffer : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(Buffer.isBuffer(data) ? 150_000 : 12_000)
    })
  } catch {
    if (signed) await unavailable(false, '无法连接服务器，店铺操作与采集已暂停。')
    throw failure('无法连接服务器，请检查网络和服务地址。', 'SERVER_OFFLINE')
  }
  const value = (await response.json()) as { result: T; error?: { code: string; message: string } }
  if (!response.ok) {
    if (signed && response.status === 401)
      await unavailable(true, value.error?.message || '设备授权已失效。')
    if (signed && response.status >= 500)
      await unavailable(false, '服务器暂不可用，店铺操作与采集已暂停。')
    throw failure(value.error?.message || '服务请求失败。', value.error?.code || 'SERVER_ERROR')
  }
  return value.result
}
export async function requireOnline(): Promise<void> {
  initialize()
  if (verification) return verification
  verification = (async () => {
    const session = vault.session
    const result = await serverRequest<{ user: ClientUser }>('GET', '/api/client/session')
    if (!session || vault.session !== session)
      throw failure('登录状态已变化，请重试。', 'CLIENT_LOGIN_REQUIRED')
    setAccountId(result.user.id)
    emit({ status: 'authenticated', user: result.user, message: undefined })
  })().finally(() => {
    verification = undefined
  })
  return verification
}
export async function restoreAuth(): Promise<AuthState> {
  initialize()
  if (restore) return restore
  restore = (async () => {
    if (vault.session) {
      setAccountId(vault.session.user.id)
      await requireOnline().catch(() => undefined)
    }
    if (vault.pending && !vault.session) await pollDeviceChange().catch(() => undefined)
    return getAuthState()
  })().finally(() => {
    restore = undefined
  })
  return restore
}
export async function login(username: string, password: string): Promise<AuthState> {
  initialize()
  if (vault.session) throw new Error('请先退出当前账号。')
  const { id, publicKey, label, platform, fingerprint } = vault.identity
  const device = { id, publicKey, label, platform, fingerprint }
  const challenge = await serverRequest<{
    challengeId: string
    nonce: string
    bindingStatus: string
  }>('POST', '/api/client/challenge', { username, password, device }, false)
  proof = {
    challengeId: challenge.challengeId,
    signature: sign(
      null,
      Buffer.from(['login', challenge.challengeId, challenge.nonce].join('\n')),
      vault.identity.privateKey
    ).toString('base64')
  }
  if (challenge.bindingStatus === 'mismatch') {
    emit({
      status: 'deviceBound',
      message: '账号已绑定其他电脑。可填写原因申请换机，等待管理员批准。'
    })
    return getAuthState()
  }
  const result = await serverRequest<{ token: string; user: ClientUser }>(
    'POST',
    '/api/client/login',
    proof,
    false
  )
  vault.session = result
  delete vault.pending
  proof = undefined
  save()
  setAccountId(result.user.id)
  emit({ status: 'authenticated', user: result.user, message: undefined, changeStatus: undefined })
  return getAuthState()
}
export async function applyDeviceChange(reason: string): Promise<AuthState> {
  if (!proof) throw new Error('请先输入账号密码，再申请更换设备。')
  const result = await serverRequest<{ id: string; pollToken: string }>(
    'POST',
    '/api/client/device-change',
    { ...proof, reason },
    false
  )
  vault.pending = result
  proof = undefined
  save()
  emit({
    status: 'pending',
    changeStatus: 'pending',
    message: '换机申请已提交，请等待管理员审批。'
  })
  return getAuthState()
}
export async function pollDeviceChange(): Promise<AuthState> {
  initialize()
  if (!vault.pending) return getAuthState()
  const result = await serverRequest<{
    status: 'pending' | 'approved' | 'rejected'
    reason?: string
  }>('POST', '/api/client/device-change/status', vault.pending, false)
  emit({
    status: 'pending',
    changeStatus: result.status,
    message:
      result.status === 'approved'
        ? '换机已批准，请重新输入账号密码登录。'
        : result.status === 'rejected'
          ? '换机申请已拒绝。' + (result.reason || '')
          : '申请审批中，旧电脑仍可使用。'
  })
  return getAuthState()
}
export async function logout(): Promise<AuthState> {
  initialize()
  await onUnavailable()
  if (vault.session) await serverRequest('POST', '/api/client/logout', {}).catch(() => undefined)
  delete vault.session
  proof = undefined
  save()
  setAccountId(null)
  emit({ status: 'signedOut', user: undefined, message: undefined })
  return getAuthState()
}
