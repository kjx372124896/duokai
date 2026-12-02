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
import { buildReportSchemaDefinition } from './report-core/report-data.mjs'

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
      'SELECT i.* FROM shop_reports."报表导入" i JOIN shop_reports."报表日期索引" p ON p."导入编号"=i."编号" WHERE i."编号"=$1 AND ($2::uuid IS NULL OR i."账号编号"=$2)',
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
          await pool.query('UPDATE server_app."登录会话" SET "撤销时间"=now() WHERE "编号"=$1', [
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
                'SELECT a."编号",a."用户名",a."显示名称",a."角色",a."启用",a."创建时间",a."绑定设备编号",d."名称" AS device_label,d."平台",d."设备指纹",d."最近在线时间" FROM server_app."账号" a LEFT JOIN server_app."设备" d ON d."编号"=a."绑定设备编号" ORDER BY a."创建时间"'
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
                ? 'UPDATE server_app."账号" SET "密码摘要"=$2,"授权版本"="授权版本"+1 WHERE "编号"=$1 AND "角色"=\'client\' RETURNING "编号"'
                : 'UPDATE server_app."账号" SET "启用"=$2,"授权版本"="授权版本"+1 WHERE "编号"=$1 AND "角色"=\'client\' RETURNING "编号"',
              [id, password ?? input.enabled]
            )
            if (!result.rowCount) fail('ACCOUNT_NOT_FOUND', 404)
            await db.query(
              'UPDATE server_app."登录会话" SET "撤销时间"=now() WHERE "账号编号"=$1 AND "撤销时间" IS NULL',
              [id]
            )
            await db.query(
              'UPDATE server_app."采集批次" SET "状态"=\'interrupted\',"租约到期时间"=now(),"任务内容"=jsonb_set("任务内容",\'{status}\',\'"interrupted"\'::jsonb) WHERE "账号编号"=$1 AND "状态"=\'running\'',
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
                'SELECT s."编号",s."账号编号",a."用户名",s."店铺名称",s."启动网址",s."备注",s."已归档",s."创建时间",sa."平台会员编号" FROM server_app."店铺" s JOIN server_app."账号" a ON a."编号"=s."账号编号" LEFT JOIN server_app."店铺平台账号" sa ON sa."关联店铺编号"=s."编号" ORDER BY a."用户名",s."创建时间" DESC'
              )
            ).rows
          )
        if (route === '/api/admin/device-changes' && method === 'GET')
          return ok(
            (
              await pool.query(
                'SELECT r."编号",r."申请原因",r."状态",r."名称",r."平台",r."设备指纹",r."创建时间",r."审核时间",r."审核说明",a."用户名",a."显示名称",d."名称" AS previous_label FROM server_app."换机申请" r JOIN server_app."账号" a ON a."编号"=r."账号编号" LEFT JOIN server_app."设备" d ON d."编号"=r."原设备编号" ORDER BY r."创建时间" DESC LIMIT 200'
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
                'SELECT i."编号",i."账号编号",a."用户名",i."店铺编号",i."店铺名称",i."报表类型",i."报表日期",i."行数",i."文件编码",i."导入时间",i."原始表头",i."文件清单" FROM shop_reports."报表导入" i JOIN shop_reports."报表日期索引" p ON p."导入编号"=i."编号" JOIN server_app."账号" a ON a."编号"=i."账号编号" WHERE ($1::uuid IS NULL OR i."账号编号"=$1) ORDER BY i."导入时间" DESC LIMIT 300',
                [owner]
              )
            ).rows
          )
        }
        const preview = /^\/api\/admin\/reports\/([^/]+)\/data$/.exec(route)
        if (preview && method === 'GET') {
          const record = (
            await pool.query(
              'SELECT "原始表头","报表类型" FROM shop_reports."报表导入" WHERE "编号"=$1 AND "账号编号" IS NOT NULL',
              [uuid(preview[1])]
            )
          ).rows[0]
          if (!record) fail('REPORT_NOT_FOUND', 404)
          const page = Math.max(0, Math.min(100000, Number(url.searchParams.get('page')) || 0))
          return ok({
            headers: record.headers,
            columnKeys: buildReportSchemaDefinition(record.report_type, record.headers).columns.map(
              (column) => column.columnKey
            ),
            rows: (
              await pool.query(
                'SELECT "指标数据" FROM shop_reports."报表明细" WHERE "导入编号"=$1 ORDER BY "行号" LIMIT 50 OFFSET $2',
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
          await pool.query('UPDATE server_app."登录会话" SET "撤销时间"=now() WHERE "编号"=$1', [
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
