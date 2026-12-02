import { Client } from 'pg'

// Physical SQL names are Chinese; these mappings also preserve the existing HTTP API contract.
export const databaseTables = {
  server_app: {
    devices: '设备',
    accounts: '账号',
    sessions: '登录会话',
    login_challenges: '登录验证',
    device_changes: '换机申请',
    request_nonces: '请求防重放',
    shops: '店铺',
    shop_accounts: '店铺平台账号',
    batches: '采集批次',
    audit_events: '操作审计'
  },
  shop_reports: {
    schema_migrations: '结构迁移',
    imports: '报表导入',
    report_partitions: '报表日期索引',
    data_rows: '报表明细',
    report_data: '报表数据'
  }
}

export const databaseColumns = {
  id: '编号',
  public_key: '公钥',
  label: '名称',
  platform: '平台',
  fingerprint: '设备指纹',
  created_at: '创建时间',
  updated_at: '更新时间',
  last_seen_at: '最近在线时间',
  username: '用户名',
  display_name: '显示名称',
  password_hash: '密码摘要',
  role: '角色',
  enabled: '启用',
  bound_device_id: '绑定设备编号',
  revision: '授权版本',
  token_hash: '令牌摘要',
  account_id: '账号编号',
  device_id: '设备编号',
  channel: '登录渠道',
  csrf_token: '请求校验令牌',
  expires_at: '到期时间',
  revoked_at: '撤销时间',
  nonce: '随机校验码',
  used_at: '使用时间',
  previous_device_id: '原设备编号',
  expected_revision: '申请授权版本',
  poll_token_hash: '查询令牌摘要',
  reason: '申请原因',
  status: '状态',
  reviewed_by: '审核人编号',
  review_reason: '审核说明',
  reviewed_at: '审核时间',
  session_id: '会话编号',
  store_name: '店铺名称',
  shop_identifier: '平台店铺标识',
  start_url: '启动网址',
  remark: '备注',
  archived: '已归档',
  shop_id: '关联店铺编号',
  member_id: '平台会员编号',
  payload: '任务内容',
  lease_until: '租约到期时间',
  actor_id: '操作人编号',
  action: '操作',
  subject_id: '对象编号',
  detail: '详情',
  version: '版本',
  applied_at: '应用时间',
  batch_id: '批次编号',
  store_id: '店铺编号',
  report_type: '报表类型',
  report_date: '报表日期',
  requested_at: '采集请求时间',
  imported_at: '导入时间',
  schema_hash: '表头摘要',
  headers: '原始表头',
  row_count: '行数',
  encoding: '文件编码',
  files: '文件清单',
  config: '采集配置',
  import_id: '导入编号',
  row_number: '行号',
  row_data: '指标数据'
}

export function quoteIdentifier(value) {
  return '"' + value.replaceAll('"', '""') + '"'
}

const apiColumns = new Map(Object.entries(databaseColumns).map(([api, sql]) => [sql, api]))
function apiResult(result) {
  if (Array.isArray(result)) return result.map(apiResult)
  if (result?.rows) {
    result.rows = result.rows.map((row) =>
      Array.isArray(row)
        ? row
        : Object.fromEntries(
            Object.entries(row).map(([key, value]) => [apiColumns.get(key) ?? key, value])
          )
    )
  }
  return result
}

// Normalize result keys only. SQL is executed verbatim against the Chinese physical schema.
export class ChineseDatabaseClient extends Client {
  query(...args) {
    const last = args.length - 1
    if (typeof args[last] === 'function') {
      const callback = args[last]
      args[last] = (error, result) => callback(error, error ? result : apiResult(result))
    }
    const result = super.query(...args)
    return result?.then ? result.then(apiResult) : result
  }
}
