import {
  createHash,
  createPublicKey,
  randomBytes,
  scrypt,
  timingSafeEqual,
  verify
} from 'node:crypto'
import { promisify } from 'node:util'
const derive = promisify(scrypt)
export const hash = (value) => createHash('sha256').update(value).digest('hex')
export const token = () => randomBytes(32).toString('hex')
export function fail(code, status = 400) {
  throw Object.assign(new Error(code), { code, status })
}
export function uuid(value) {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  )
    fail('INVALID_ID')
  return value
}
export function text(value, max = 200, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim()))
    fail('INVALID_INPUT')
  return value.trim()
}
export function username(value) {
  const name = text(value, 64).toLowerCase()
  if (!/^[a-z0-9_.@-]{2,64}$/.test(name)) fail('INVALID_USERNAME')
  return name
}
export async function passwordHash(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128)
    fail('PASSWORD_LENGTH')
  const salt = randomBytes(16).toString('hex')
  const key = await derive(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  return 'scrypt$' + salt + '$' + key.toString('hex')
}
export async function passwordMatches(password, stored) {
  if (typeof password !== 'string' || password.length > 128 || typeof stored !== 'string')
    return false
  const match = /^scrypt\$([a-f0-9]{32})\$([a-f0-9]{128})$/.exec(stored)
  if (!match) return false
  const key = await derive(password, match[1], 64, {
    N: 32768,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024
  })
  return timingSafeEqual(key, Buffer.from(match[2], 'hex'))
}
export function publicKey(value) {
  if (typeof value !== 'string' || value.length > 500) fail('INVALID_DEVICE_KEY')
  try {
    const key = createPublicKey(value)
    if (key.asymmetricKeyType !== 'ed25519') fail('INVALID_DEVICE_KEY')
    return key.export({ type: 'spki', format: 'pem' }).toString()
  } catch {
    fail('INVALID_DEVICE_KEY')
  }
}
export function verifySignature(key, message, signature) {
  try {
    return (
      typeof signature === 'string' &&
      signature.length < 200 &&
      verify(null, Buffer.from(message), key, Buffer.from(signature, 'base64'))
    )
  } catch {
    return false
  }
}
export function requestProof(method, route, timestamp, nonce, body) {
  return [method, route, timestamp, nonce, hash(body)].join('\n')
}
