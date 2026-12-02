import http from 'node:http'
import path from 'node:path'
import { readFile, realpath } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import {
  adminLogin,
  authenticateAdmin,
  authenticateClient,
  createAccount,
  createChallenge,
  deviceChangeStatus,
  finishLogin,
  requestDeviceChange,
  reviewDeviceChange
} from './auth.mjs'
import {
  archiveShop,
  assignLegacy,
  bindShopIdentity,
  createBatch,
  legacySummary,
  listBatches,
  listShops,
  renewBatch,
  resumeBatch,
  saveShop,
  updateBatch,
  uploadReport
} from './collection.mjs'
import { audit, transaction } from './database.mjs'
import { fail, hash, passwordHash, uuid } from './crypto.mjs'
import { createReleaseMirror } from './update-mirror.mjs'

const messages = {
  INVALID_CREDENTIALS: '账号或密码错误。',
  PASSWORD_LENGTH: '密码需要 8 至 128 个字符。',
  INVALID_USERNAME: '账号使用 2 至 64 位字母、数字、点、下划线或连字符。',
  DEVICE_BOUND: '账号已绑定其他电脑，请申请更换设备。',
  DEVICE_AUTH_REVOKED: '当前设备授权已失效，请重新登录。',
  CLIENT_LOGIN_REQUIRED: '请先登录客户端账号。',
  ADMIN_LOGIN_REQUIRED: '请先登录管理员账号。',
  INVALID_DEVICE_PROOF: '设备签名验证失败。',
  DEVICE_KEY_CHANGED: '设备凭据发生变化，请重新申请设备授权。',
  OTHER_CHANGE_PENDING: '该账号已有其他设备的换机申请，请联系管理员处理。',
  STALE_DEVICE_REQUEST: '账号授权已变化，请拒绝此申请并重新申请。',
  REQUEST_ALREADY_REVIEWED: '此申请已处理，请刷新列表。',
  LOGIN_CHALLENGE_EXPIRED: '登录验证已过期，请重试。',
  BATCH_ACTIVE: '已有采集任务运行中。',
  BATCH_LEASE_EXPIRED: '任务授权已到期，请继续或重试该批次。',
  BATCH_COMPLETED: '该批次已完成。',
  STORE_NOT_FOUND: '店铺不存在或不属于当前账号。',
  BATCH_NOT_FOUND: '批次不存在或不属于当前账号。',
  TASK_NOT_FOUND: '报表任务不存在。',
  INVALID_REPORT_DATE: '请选择昨日或更早的有效日期。',
  SESSION_IDENTITY_MISMATCH: '万相台账号与店铺绑定身份不一致。',
  NEWER_REPORT_EXISTS: '已有更新批次的数据，请重新采集。',
  ARTIFACT_HASH_MISMATCH: 'CSV 文件校验失败。',
  LEGACY_FILES_UNAVAILABLE: '历史 CSV 文件不可用，请检查服务端 LEGACY_REPORT_ROOT。',
  LOGIN_RATE_LIMIT: '登录失败次数较多，请稍后再试。',
  REPORT_INVALID_CSV: '报表格式或日期不正确，未修改已入库数据。',
  REPORT_NOT_IMPORTED: '服务端尚未完成该报表入库。',
  FILE_SUPERSEDED: '该历史文件已被新版本覆盖，请下载最新报表。'
}
function json(response, status, value) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  response.end(JSON.stringify(value))
}
async function readBody(request, limit) {
  if (Number(request.headers['content-length'] || 0) > limit) fail('PAYLOAD_TOO_LARGE', 413)
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) fail('PAYLOAD_TOO_LARGE', 413)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}
async function reportFile(pool, storageRoot, id, ownerId) {
  const row = (
    await pool.query(
      'SELECT i.* FROM shop_reports.imports i JOIN shop_reports.report_partitions p ON p.import_id=i.id WHERE i.id=$1 AND ($2::uuid IS NULL OR i.account_id=$2)',
      [uuid(id), ownerId]
    )
  ).rows[0]
  if (!row?.account_id) fail('REPORT_NOT_FOUND', 404)
  const file = row.files.find((item) => item.kind === 'csv')
  if (
    !file ||
    file.path.split('/').length !== 2 ||
    file.path.split('/')[0] !== row.account_id ||
    path.basename(file.path.split('/')[1]) !== file.path.split('/')[1]
  )
    fail('REPORT_NOT_FOUND', 404)
  const root = await realpath(path.join(storageRoot, 'reports'))
  const resolved = await realpath(path.join(root, file.path))
  const relative = path.relative(root, resolved)
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
    fail('REPORT_NOT_FOUND', 404)
  const bytes = await readFile(resolved)
  if (hash(bytes) !== file.sha256) fail('FILE_SUPERSEDED', 409)
  return { bytes, name: path.basename(resolved) }
}

export function createApp({
  pool,
  storageRoot,
  publicOrigin = 'http://127.0.0.1:8788',
  legacyRoot = '',
  updateMirror = createReleaseMirror({ storageRoot })
}) {
  const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url))
  const server = http.createServer(async (request, response) => {
    response.setHeader('x-content-type-options', 'nosniff')
    response.setHeader('referrer-policy', 'same-origin')
    response.setHeader(
      'content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    )
    try {
      const url = new URL(request.url, 'http://local.invalid')
      const route = url.pathname
      const method = request.method
      if (await updateMirror.handle(request, response, route)) return
      if (route === '/health' && method === 'GET') {
        await pool.query('SELECT 1')
        return json(response, 200, { ok: true })
      }
      const assets = {
        '/admin': 'index.html',
        '/admin/': 'index.html',
        '/admin/app.js': 'app.js',
        '/admin/style.css': 'style.css'
      }
      if (method === 'GET' && assets[route]) {
        const file = assets[route]
        const bytes = await readFile(path.join(publicDirectory, file))
        response.writeHead(200, {
          'content-type': file.endsWith('.html')
            ? 'text/html; charset=utf-8'
            : file.endsWith('.js')
              ? 'text/javascript; charset=utf-8'
              : 'text/css; charset=utf-8',
          'cache-control': 'no-store'
        })
        return response.end(bytes)
      }
      const csv = route.endsWith('/csv') && method === 'POST'
      const raw = await readBody(request, csv ? 250 * 1024 * 1024 : 2 * 1024 * 1024)
      let input = {}
      if (raw.length && !csv) {
        try {
          input = JSON.parse(raw.toString('utf8'))
        } catch {
          fail('INVALID_JSON')
        }
      }
      const ok = (value) => json(response, 200, { ok: true, result: value })
      if (route === '/api/admin/login' && method === 'POST') {
        if (request.headers.origin !== publicOrigin) fail('INVALID_ORIGIN', 403)
        const result = await adminLogin(pool, input, request.socket.remoteAddress || 'local')
        response.setHeader(
          'set-cookie',
          'shop_admin=' +
            result.token +
            '; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=43200' +
            (publicOrigin.startsWith('https:') ? '; Secure' : '')
        )
        return ok({ user: result.user, csrfToken: result.csrfToken })
      }
      if (route === '/api/client/challenge' && method === 'POST')
        return ok(await createChallenge(pool, input, request.socket.remoteAddress || 'local'))
      if (route === '/api/client/login' && method === 'POST')
        return ok(await finishLogin(pool, input))
      if (route === '/api/client/device-change' && method === 'POST')
        return ok(await requestDeviceChange(pool, input))
      if (route === '/api/client/device-change/status' && method === 'POST')
        return ok(await deviceChangeStatus(pool, input))

      if (route.startsWith('/api/admin/')) {
        const actor = await authenticateAdmin(pool, request, method !== 'GET')
        if (route === '/api/admin/session' && method === 'GET')
          return ok({
            user: {
              id: actor.id,
              username: actor.username,
              displayName: actor.displayName,
              role: actor.role
            },
            csrfToken: actor.csrfToken
          })
        if (route === '/api/admin/logout' && method === 'POST') {
          await pool.query('UPDATE server_app.sessions SET revoked_at=now() WHERE id=$1', [
            actor.sessionId
          ])
          response.setHeader(
            'set-cookie',
            'shop_admin=; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=0'
          )
          return ok({ loggedOut: true })
        }
        if (route === '/api/admin/accounts' && method === 'GET')
          return ok(
            (
              await pool.query(
                'SELECT a.id,a.username,a.display_name,a.role,a.enabled,a.created_at,a.bound_device_id,d.label AS device_label,d.platform,d.fingerprint,d.last_seen_at FROM server_app.accounts a LEFT JOIN server_app.devices d ON d.id=a.bound_device_id ORDER BY a.created_at'
              )
            ).rows
          )
        if (route === '/api/admin/accounts' && method === 'POST')
          return ok(await createAccount(pool, actor, input))
        const accountAction = /^\/api\/admin\/accounts\/([^/]+)\/(status|password)$/.exec(route)
        if (accountAction && method === 'POST') {
          const id = uuid(accountAction[1])
          const password =
            accountAction[2] === 'password' ? await passwordHash(input.password) : null
          if (accountAction[2] === 'status' && typeof input.enabled !== 'boolean')
            fail('INVALID_INPUT')
          await transaction(pool, async (db) => {
            const result = await db.query(
              accountAction[2] === 'password'
                ? "UPDATE server_app.accounts SET password_hash=$2,revision=revision+1 WHERE id=$1 AND role='client' RETURNING id"
                : "UPDATE server_app.accounts SET enabled=$2,revision=revision+1 WHERE id=$1 AND role='client' RETURNING id",
              [id, password ?? input.enabled]
            )
            if (!result.rowCount) fail('ACCOUNT_NOT_FOUND', 404)
            await db.query(
              'UPDATE server_app.sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL',
              [id]
            )
            await db.query(
              "UPDATE server_app.batches SET status='interrupted',lease_until=now(),payload=jsonb_set(payload,'{status}','\"interrupted\"'::jsonb) WHERE account_id=$1 AND status='running'",
              [id]
            )
            await audit(db, actor.id, 'account.' + accountAction[2], id)
          })
          return ok({ saved: true })
        }
        if (route === '/api/admin/shops' && method === 'GET')
          return ok(
            (
              await pool.query(
                'SELECT s.id,s.account_id,a.username,s.store_name,s.start_url,s.remark,s.archived,s.created_at,sa.member_id FROM server_app.shops s JOIN server_app.accounts a ON a.id=s.account_id LEFT JOIN server_app.shop_accounts sa ON sa.shop_id=s.id ORDER BY a.username,s.created_at DESC'
              )
            ).rows
          )
        if (route === '/api/admin/device-changes' && method === 'GET')
          return ok(
            (
              await pool.query(
                'SELECT r.id,r.reason,r.status,r.label,r.platform,r.fingerprint,r.created_at,r.reviewed_at,r.review_reason,a.username,a.display_name,d.label AS previous_label FROM server_app.device_changes r JOIN server_app.accounts a ON a.id=r.account_id LEFT JOIN server_app.devices d ON d.id=r.previous_device_id ORDER BY r.created_at DESC LIMIT 200'
              )
            ).rows
          )
        const review = /^\/api\/admin\/device-changes\/([^/]+)\/(approve|reject)$/.exec(route)
        if (review && method === 'POST')
          return ok(
            await reviewDeviceChange(
              pool,
              actor,
              review[1],
              review[2] === 'approve',
              input.reason || ''
            )
          )
        if (route === '/api/admin/legacy' && method === 'GET') return ok(await legacySummary(pool))
        if (route === '/api/admin/legacy/assign' && method === 'POST')
          return ok(await assignLegacy(pool, actor, input.accountId, storageRoot, legacyRoot))
        if (route === '/api/admin/reports' && method === 'GET') {
          const owner = url.searchParams.get('accountId')
          if (owner) uuid(owner)
          return ok(
            (
              await pool.query(
                'SELECT i.id,i.account_id,a.username,i.store_id,i.store_name,i.report_type,i.report_date,i.row_count,i.encoding,i.imported_at,i.headers,i.files FROM shop_reports.imports i JOIN shop_reports.report_partitions p ON p.import_id=i.id JOIN server_app.accounts a ON a.id=i.account_id WHERE ($1::uuid IS NULL OR i.account_id=$1) ORDER BY i.imported_at DESC LIMIT 300',
                [owner]
              )
            ).rows
          )
        }
        const preview = /^\/api\/admin\/reports\/([^/]+)\/data$/.exec(route)
        if (preview && method === 'GET') {
          const record = (
            await pool.query(
              'SELECT headers FROM shop_reports.imports WHERE id=$1 AND account_id IS NOT NULL',
              [uuid(preview[1])]
            )
          ).rows[0]
          if (!record) fail('REPORT_NOT_FOUND', 404)
          const page = Math.max(0, Math.min(100000, Number(url.searchParams.get('page')) || 0))
          return ok({
            headers: record.headers,
            rows: (
              await pool.query(
                'SELECT row_data FROM shop_reports.data_rows WHERE import_id=$1 ORDER BY row_number LIMIT 50 OFFSET $2',
                [preview[1], page * 50]
              )
            ).rows.map((row) => row.row_data)
          })
        }
        const download = /^\/api\/admin\/reports\/([^/]+)\/csv$/.exec(route)
        if (download && method === 'GET') {
          const file = await reportFile(pool, storageRoot, download[1], null)
          response.writeHead(200, {
            'content-type': 'text/csv',
            'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.name)
          })
          return response.end(file.bytes)
        }
      }
      if (route.startsWith('/api/client/')) {
        const ctx = await authenticateClient(pool, request, url.pathname + url.search, raw)
        if (route === '/api/client/session' && method === 'GET') return ok({ user: ctx.user })
        if (route === '/api/client/logout' && method === 'POST') {
          await pool.query('UPDATE server_app.sessions SET revoked_at=now() WHERE id=$1', [
            ctx.sessionId
          ])
          return ok({ loggedOut: true })
        }
        if (route === '/api/client/shops' && method === 'GET') return ok(await listShops(pool, ctx))
        const shop = /^\/api\/client\/shops\/([^/]+)$/.exec(route)
        if (shop && method === 'PUT') return ok(await saveShop(pool, ctx, shop[1], input))
        if (shop && method === 'DELETE') return ok(await archiveShop(pool, ctx, shop[1]))
        const identity = /^\/api\/client\/shops\/([^/]+)\/identity$/.exec(route)
        if (identity && method === 'POST')
          return ok(await bindShopIdentity(pool, ctx, identity[1], input))
        if (route === '/api/client/batches' && method === 'GET')
          return ok(await listBatches(pool, ctx))
        if (route === '/api/client/batches' && method === 'POST')
          return ok(await createBatch(pool, ctx, input))
        const batch = /^\/api\/client\/batches\/([^/]+)\/(checkpoint|resume|lease)$/.exec(route)
        if (batch && method === 'POST')
          return ok(
            await (batch[2] === 'checkpoint'
              ? updateBatch(pool, ctx, batch[1], input)
              : batch[2] === 'resume'
                ? resumeBatch(pool, ctx, batch[1], input)
                : renewBatch(pool, ctx, batch[1]))
          )
        const upload = /^\/api\/client\/batches\/([^/]+)\/tasks\/([^/]+)\/csv$/.exec(route)
        if (upload && method === 'POST')
          return ok(await uploadReport(pool, ctx, upload[1], upload[2], raw, storageRoot))
        const download = /^\/api\/client\/reports\/([^/]+)\/csv$/.exec(route)
        if (download && method === 'GET') {
          const file = await reportFile(pool, storageRoot, download[1], ctx.accountId)
          response.writeHead(200, {
            'content-type': 'text/csv',
            'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.name)
          })
          return response.end(file.bytes)
        }
      }
      fail('NOT_FOUND', 404)
    } catch (error) {
      const code =
        error.code === '23505'
          ? 'ALREADY_EXISTS'
          : typeof error.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code)
            ? error.code
            : 'SERVER_ERROR'
      const status = error.status || (error.code === '23505' ? 409 : 500)
      if (!response.headersSent)
        json(response, status, {
          ok: false,
          error: {
            code,
            message:
              messages[code] ||
              (status < 500
                ? '请求未能完成，请刷新后重试。'
                : '服务端处理失败，请检查服务运行状态。')
          }
        })
      else response.destroy()
    }
  })
  server.requestTimeout = 180000
  return server
}
