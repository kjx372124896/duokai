let csrf = '',
  accounts = [],
  activeTab = 'accounts'
const $ = (id) => document.getElementById(id)
function notice(message, error = false) {
  $('notice').textContent = message
  $('notice').className = error ? 'error' : 'success'
}
async function api(route, body) {
  const response = await fetch('/api/admin/' + route, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const result = await response.json()
  if (!response.ok) {
    if (response.status === 401) showLogin()
    throw new Error(result.error?.message || '请求失败。')
  }
  return result.result
}
function run(action) {
  return async (event) => {
    const button = event?.currentTarget
    if (button?.tagName === 'BUTTON') button.disabled = true
    try {
      await action(event)
    } catch (error) {
      notice(error.message, true)
    } finally {
      if (button?.tagName === 'BUTTON') button.disabled = false
    }
  }
}
function showLogin() {
  $('login').hidden = false
  $('workspace').hidden = true
  $('identity').textContent = ''
  csrf = ''
}
function table(target, headings, rows) {
  const scroll = document.createElement('div')
  scroll.className = 'table-scroll'
  const table = document.createElement('table'),
    head = document.createElement('tr'),
    body = document.createElement('tbody')
  for (const title of headings) {
    const th = document.createElement('th')
    th.textContent = title
    head.append(th)
  }
  const thead = document.createElement('thead')
  thead.append(head)
  table.append(thead, body)
  for (const row of rows) {
    const tr = document.createElement('tr')
    for (const value of row) {
      const td = document.createElement('td')
      if (value instanceof Node) td.append(value)
      else td.textContent = String(value ?? '—')
      tr.append(td)
    }
    body.append(tr)
  }
  if (!rows.length) {
    const tr = document.createElement('tr'),
      td = document.createElement('td')
    td.colSpan = headings.length
    td.textContent = '暂无记录'
    tr.append(td)
    body.append(tr)
  }
  scroll.append(table)
  $(target).replaceChildren(scroll)
}
function actions(...items) {
  const div = document.createElement('div')
  for (const [label, action, kind] of items) {
    const button = document.createElement('button')
    button.textContent = label
    button.className = kind || 'quiet'
    button.onclick = run(action)
    div.append(button)
  }
  return div
}
function date(value) {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
}
async function loadAccounts() {
  accounts = await api('accounts')
  table(
    'accounts-table',
    ['账号', '显示名称', '状态', '绑定设备', '最近在线', '操作'],
    accounts.map((a) => [
      a.username,
      a.display_name,
      a.enabled ? '启用' : '停用',
      a.device_label ? a.device_label + ' / ' + a.platform : '未绑定',
      date(a.last_seen_at),
      a.role === 'admin'
        ? '管理员'
        : actions(
            [
              a.enabled ? '停用' : '启用',
              async () => {
                if (!confirm('确认' + (a.enabled ? '停用' : '启用') + ' ' + a.username + '？'))
                  return
                await api('accounts/' + a.id + '/status', { enabled: !a.enabled })
                await loadAccounts()
              }
            ],
            [
              '重置密码',
              async () => {
                $('password-form').dataset.accountId = a.id
                $('password-account').textContent = a.username
                $('password-form').reset()
                $('password-dialog').showModal()
              }
            ]
          )
    ])
  )
  const previous = $('report-owner').value
  $('report-owner').replaceChildren(
    new Option('全部账号', ''),
    ...accounts.filter((a) => a.role === 'client').map((a) => new Option(a.username, a.id))
  )
  $('report-owner').value = previous
  const legacy = await api('legacy')
  $('legacy').replaceChildren()
  if (legacy.reports) {
    const p = document.createElement('p')
    p.textContent =
      '待归属历史数据：' +
      legacy.stores +
      ' 家店铺 / ' +
      legacy.reports +
      ' 份报表 / ' +
      legacy.rows +
      ' 行。'
    const select = document.createElement('select')
    select.append(
      ...accounts
        .filter((a) => a.role === 'client' && a.enabled)
        .map((a) => new Option(a.username, a.id))
    )
    const button = document.createElement('button')
    button.textContent = '迁入所选账号'
    button.onclick = run(async () => {
      if (!select.value || !confirm('确认将全部未归属数据迁入所选账号？')) return
      await api('legacy/assign', { accountId: select.value })
      notice('历史数据已迁入。')
      await loadAccounts()
    })
    $('legacy').append(p, select, button)
  }
}
async function loadDevices() {
  const rows = await api('device-changes')
  table(
    'devices-table',
    ['账号', '旧设备 → 新设备', '申请原因', '申请时间', '审批状态', '操作'],
    rows.map((r) => [
      r.username,
      (r.previous_label || '未绑定') + ' → ' + r.label + ' / ' + r.platform,
      r.reason,
      date(r.created_at),
      { pending: '待审批', approved: '已批准', rejected: '已拒绝' }[r.status] +
        (r.review_reason ? ' · ' + r.review_reason : ''),
      r.status === 'pending'
        ? actions(
            [
              '批准换机',
              async () => {
                if (!confirm('批准 ' + r.username + ' 使用 ' + r.label + '？旧设备会立即失效。'))
                  return
                await api('device-changes/' + r.id + '/approve', {})
                notice('换机已批准。')
                await loadDevices()
              }
            ],
            [
              '拒绝',
              async () => {
                const reason = prompt('拒绝原因（可选）：', '')
                if (reason === null) return
                await api('device-changes/' + r.id + '/reject', { reason })
                await loadDevices()
              },
              'danger'
            ]
          )
        : date(r.reviewed_at)
    ])
  )
}
async function loadReports() {
  const rows = await api(
    'reports' +
      ($('report-owner').value ? '?accountId=' + encodeURIComponent($('report-owner').value) : '')
  )
  table(
    'reports-table',
    ['账号', '店铺', '日期', '类型', '行数', '导入时间', '操作'],
    rows.map((r) => [
      r.username,
      r.store_name,
      String(r.report_date).slice(0, 10),
      { product: '商品', content: '内容', site_cost_ratio: '全站费比模式' }[r.report_type] ||
        r.report_type,
      r.row_count,
      date(r.imported_at),
      actions(
        [
          '预览',
          async () => {
            const data = await api('reports/' + r.id + '/data')
            table(
              'preview',
              data.headers,
              data.rows.map((row) =>
                data.headers.map(
                  (_header, index) => row['c' + String(index + 1).padStart(4, '0')] ?? ''
                )
              )
            )
          }
        ],
        [
          '下载 CSV',
          async () => {
            const link = document.createElement('a')
            link.href = '/api/admin/reports/' + r.id + '/csv'
            link.click()
          }
        ]
      )
    ])
  )
}
async function loadShops() {
  const rows = await api('shops')
  table(
    'shops-table',
    ['账号', '店铺', '平台身份', '启动网址', '备注', '状态'],
    rows.map((s) => [
      s.username,
      s.store_name,
      s.member_id || '采集时绑定',
      s.start_url,
      s.remark,
      s.archived ? '已归档' : '正常'
    ])
  )
}
async function refresh() {
  if (activeTab === 'shops') await loadShops()
  if (activeTab === 'accounts') await loadAccounts()
  if (activeTab === 'devices') await loadDevices()
  if (activeTab === 'reports') {
    if (!accounts.length) await loadAccounts()
    await loadReports()
  }
}
async function enter(result) {
  csrf = result.csrfToken
  $('identity').textContent = result.user.displayName || result.user.username
  $('login').hidden = true
  $('workspace').hidden = false
  await refresh()
}
$('login-form').onsubmit = run(async (event) => {
  event.preventDefault()
  const data = Object.fromEntries(new FormData(event.target))
  const result = await api('login', data)
  event.target.reset()
  notice('登录成功。')
  await enter(result)
})
$('create-form').onsubmit = run(async (event) => {
  event.preventDefault()
  await api('accounts', Object.fromEntries(new FormData(event.target)))
  event.target.reset()
  notice('账号已创建，可在客户端首次登录绑定电脑。')
  await loadAccounts()
})
document.querySelectorAll('[data-tab]').forEach(
  (button) =>
    (button.onclick = run(async () => {
      activeTab = button.dataset.tab
      for (const name of ['accounts', 'devices', 'shops', 'reports'])
        $(name).hidden = name !== activeTab
      document
        .querySelectorAll('[data-tab]')
        .forEach((b) => b.classList.toggle('active', b === button))
      await refresh()
    }))
)
$('refresh').onclick = run(refresh)
$('report-owner').onchange = run(loadReports)
$('logout').onclick = run(async () => {
  await api('logout', {})
  showLogin()
  notice('已退出。')
})
api('session')
  .then(enter)
  .catch(() => showLogin())

$('password-cancel').onclick = () => {
  $('password-form').reset()
  $('password-dialog').close()
}
$('password-form').onsubmit = run(async (event) => {
  event.preventDefault()
  const form = event.currentTarget
  await api('accounts/' + form.dataset.accountId + '/password', {
    password: new FormData(form).get('password')
  })
  form.reset()
  $('password-dialog').close()
  notice('密码已重置。旧登录已撤销。')
})
