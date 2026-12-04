import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import type {
  AppSettings,
  ChromeAction,
  ChromeInfo,
  ProfilePathMode,
  RuntimeStatus,
  StoreInput,
  StoreRecord,
  StoreRuntimeState,
  StoreUpdateInput
} from '../../shared/types'
import LaunchHistory from './LaunchHistory'
import type { ClientUser } from '../../shared/auth'
import Reports from './Reports'
import UpdatePanel from './UpdatePanel'
import { useUpdates, updateBadge } from './updates-context'
import shopLogo from './assets/shop-logo.png'
import { DEFAULT_START_URL, STORE_PLATFORM, STORE_PLATFORM_LABEL } from '../../shared/constants'
import { profileFolderName } from '../../shared/profile-folder'

const viewLabels = {
  stores: '店铺管理',
  reports: '报表采集',
  settings: '系统设置',
  history: '运行日志',
  updates: '客户端更新'
}
type View = keyof typeof viewLabels

const runtimeLabels: Record<RuntimeStatus, string> = {
  not_started: '未启动',
  starting: '启动中',
  running: '运行中',
  closing: '关闭中',
  error: '运行异常'
}

const emptySettings: AppSettings = {
  defaultProfileRoot: '',
  chromeExecutablePath: '',
  defaultStartUrl: DEFAULT_START_URL
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function App({ user, onLogout }: { user: ClientUser; onLogout: () => void }): React.JSX.Element {
  const [section, setSection] = useState<Exclude<View, 'updates'>>('stores')
  const { state: updateState, pageOpen, openPage, closePage } = useUpdates()
  const view: View = pageOpen ? 'updates' : section
  function setView(next: View): void {
    if (next === 'updates') openPage()
    else {
      closePage()
      setSection(next)
    }
  }
  const [stores, setStores] = useState<StoreRecord[]>([])
  const [runtime, setRuntime] = useState<Record<string, StoreRuntimeState>>({})
  const [settings, setSettings] = useState<AppSettings>(emptySettings)
  const [chromeInfo, setChromeInfo] = useState<ChromeInfo>({ path: null, version: null })
  const [search, setSearch] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [batchAction, setBatchAction] = useState<ChromeAction | null>(null)
  const [batchOutcome, setBatchOutcome] = useState<{ summary: string; failures: string[] } | null>(
    null
  )
  const [showForm, setShowForm] = useState(false)
  const [editing, setEditing] = useState<StoreRecord | null>(null)
  const [storeName, setStoreName] = useState('')
  const [shopIdentifier, setShopIdentifier] = useState('')
  const [remark, setRemark] = useState('')
  const [startUrl, setStartUrl] = useState(DEFAULT_START_URL)
  const [pathMode, setPathMode] = useState<ProfilePathMode>('default')
  const [customPath, setCustomPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [noticeError, setNoticeError] = useState(false)

  const notify = useCallback((message: string, isError = false) => {
    setNotice(message)
    setNoticeError(isError)
    window.setTimeout(() => setNotice(''), 4200)
  }, [])

  const refresh = useCallback(() => {
    return Promise.all([
      window.shopApi.listStores(),
      window.shopApi.getRuntimeStates(),
      window.shopApi.getSettings(),
      window.shopApi.detectChrome()
    ]).then(([storeRows, runtimeRows, currentSettings, detectedChrome]) => {
      setStores(storeRows)
      setRuntime(Object.fromEntries(runtimeRows.map((item) => [item.storeId, item])))
      setSettings(currentSettings)
      setChromeInfo(detectedChrome)
    })
  }, [])

  useEffect(() => {
    void refresh().catch((error) => notify(errorMessage(error), true))
    const timer = window.setInterval(() => {
      void window.shopApi
        .getRuntimeStates()
        .then((rows) => setRuntime(Object.fromEntries(rows.map((item) => [item.storeId, item]))))
        .catch(() => undefined)
    }, 2500)
    return () => window.clearInterval(timer)
  }, [refresh, notify])

  const filteredStores = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    if (!keyword) return stores
    return stores.filter((store) =>
      [store.storeName, store.shopIdentifier || '', store.remark, store.profilePath].some((value) =>
        value.toLowerCase().includes(keyword)
      )
    )
  }, [stores, search])

  const runningCount = stores.filter((store) => runtime[store.id]?.status === 'running').length
  const selectedStores = filteredStores.filter((store) => selectedIds.includes(store.id))
  const launchable = selectedStores.filter(
    ({ id }) => !runtime[id] || ['not_started', 'error'].includes(runtime[id].status)
  )
  const closable = selectedStores.filter(({ id }) => runtime[id]?.status === 'running')
  const allSelected = filteredStores.length > 0 && selectedStores.length === filteredStores.length
  const browserActionsBusy = busy || batchAction !== null

  function selectStore(id: string, checked: boolean): void {
    setSelectedIds((ids) => (checked ? [...ids, id] : ids.filter((selected) => selected !== id)))
  }

  async function runBatch(action: ChromeAction, targets: StoreRecord[]): Promise<void> {
    const label = action === 'launch' ? '启动' : '关闭'
    setBatchOutcome(null)
    setBatchAction(action)
    try {
      const results = await window.shopApi.runChromeBatch(
        action,
        targets.map(({ id }) => id)
      )
      const failures = results.flatMap((result) => {
        if (!('error' in result)) return []
        const name = targets.find(({ id }) => id === result.storeId)?.storeName ?? result.storeId
        return [name + ' · ' + result.error]
      })
      setBatchOutcome({
        summary:
          '批量' +
          label +
          '完成，' +
          (results.length - failures.length) +
          ' 家成功，' +
          failures.length +
          ' 家失败。',
        failures
      })
      const states = await window.shopApi.getRuntimeStates()
      setRuntime(Object.fromEntries(states.map((state) => [state.storeId, state])))
    } catch (error) {
      notify(errorMessage(error), true)
    } finally {
      setBatchAction(null)
    }
  }

  function resetForm(): void {
    setEditing(null)
    setStoreName('')
    setShopIdentifier('')
    setRemark('')
    setStartUrl(settings.defaultStartUrl || DEFAULT_START_URL)
    setPathMode('default')
    setCustomPath('')
  }

  function openCreateForm(): void {
    resetForm()
    setShowForm(true)
  }

  function openEditForm(store: StoreRecord): void {
    setEditing(store)
    setStoreName(store.storeName)
    setShopIdentifier(store.shopIdentifier || '')
    setRemark(store.remark)
    setStartUrl(store.startUrl)
    setPathMode(store.profilePathMode)
    setCustomPath(store.profilePath)
    setShowForm(true)
  }

  async function chooseCustomPath(): Promise<void> {
    try {
      const selected = await window.shopApi.chooseDirectory()
      if (selected) setCustomPath(selected)
    } catch (error) {
      notify(errorMessage(error), true)
    }
  }

  async function submitStore(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setBusy(true)
    try {
      if (editing) {
        const input: StoreUpdateInput = {
          storeName,
          platform: STORE_PLATFORM,
          shopIdentifier,
          startUrl,
          remark
        }
        await window.shopApi.updateStore(editing.id, input)
        notify('店铺信息已保存。')
      } else {
        const input: StoreInput = {
          storeName,
          platform: STORE_PLATFORM,
          shopIdentifier,
          profilePathMode: pathMode,
          customProfilePath: pathMode === 'custom' ? customPath : undefined,
          startUrl,
          remark
        }
        const created = await window.shopApi.createStore(input)
        notify('店铺环境创建成功：' + created.profilePath)
      }
      setShowForm(false)
      resetForm()
      await refresh()
    } catch (error) {
      notify(errorMessage(error), true)
    } finally {
      setBusy(false)
    }
  }

  async function toggleStore(store: StoreRecord): Promise<void> {
    setBusy(true)
    try {
      if (runtime[store.id]?.status === 'running') {
        await window.shopApi.closeStore(store.id)
        notify('Chrome 已关闭：' + store.storeName)
      } else {
        await window.shopApi.launchStore(store.id)
        notify('Chrome 已启动：' + store.storeName)
      }
      await refresh()
    } catch (error) {
      notify(errorMessage(error), true)
    } finally {
      setBusy(false)
    }
  }

  async function removeStore(store: StoreRecord): Promise<void> {
    const accepted = window.confirm(
      '确定删除店铺记录「' +
        store.storeName +
        '」吗？\n\nProfile 文件夹和登录数据会保留，不会被删除。'
    )
    if (!accepted) return
    try {
      await window.shopApi.deleteStore(store.id)
      setSelectedIds((ids) => ids.filter((id) => id !== store.id))
      notify('店铺记录已删除，Profile 数据已保留。')
      await refresh()
    } catch (error) {
      notify(errorMessage(error), true)
    }
  }

  async function saveSettings(): Promise<void> {
    setBusy(true)
    try {
      let next = settings
      if (settings.defaultProfileRoot.trim()) {
        next = await window.shopApi.setDefaultProfileRoot(settings.defaultProfileRoot.trim())
      }
      if (settings.chromeExecutablePath.trim()) {
        next = await window.shopApi.setChromeExecutablePath(settings.chromeExecutablePath.trim())
      }
      setSettings(next)
      notify('系统设置已保存。')
      await refresh()
    } catch (error) {
      notify(errorMessage(error), true)
    } finally {
      setBusy(false)
    }
  }

  async function browseDefaultRoot(): Promise<void> {
    const selected = await window.shopApi.chooseDirectory()
    if (selected) setSettings((current) => ({ ...current, defaultProfileRoot: selected }))
  }

  async function browseChrome(): Promise<void> {
    const selected = await window.shopApi.chooseChromeExecutable()
    if (selected) setSettings((current) => ({ ...current, chromeExecutablePath: selected }))
  }

  async function openProfile(store: StoreRecord): Promise<void> {
    try {
      await window.shopApi.openProfileDirectory(store.id)
    } catch (error) {
      notify(errorMessage(error), true)
    }
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <img className="brand-mark" src={shopLogo} alt="" />
          <div>
            <strong>店铺多开</strong>
            <span>CHROME PROFILE MANAGER</span>
          </div>
        </div>
        <div className="nav-label">工作台</div>
        <button
          className={'nav-item ' + (view === 'stores' ? 'active' : '')}
          onClick={() => setView('stores')}
        >
          <span className="nav-icon">▦</span> 店铺管理
          <span className="nav-count">{stores.length}</span>
        </button>
        <button
          className={'nav-item ' + (view === 'settings' ? 'active' : '')}
          onClick={() => setView('settings')}
        >
          <span className="nav-icon">⚙</span> 系统设置
        </button>
        <button
          className={'nav-item ' + (view === 'reports' ? 'active' : '')}
          onClick={() => setView('reports')}
        >
          <span className="nav-icon" aria-hidden="true">
            ⇩
          </span>{' '}
          报表采集
        </button>
        <button
          className={'nav-item ' + (view === 'history' ? 'active' : '')}
          onClick={() => setView('history')}
        >
          <span className="nav-icon" aria-hidden="true">
            ≡
          </span>{' '}
          运行日志
        </button>
        <button
          className={'nav-item ' + (view === 'updates' ? 'active' : '')}
          aria-label="客户端更新"
          aria-current={view === 'updates' ? 'page' : undefined}
          onClick={() => setView('updates')}
        >
          <span className="nav-icon" aria-hidden="true">
            ↻
          </span>{' '}
          客户端更新
          {updateState ? (
            <span
              className={
                'nav-count nav-update-badge ' +
                (['available', 'downloaded'].includes(updateState.status) ? 'has-update' : '')
              }
            >
              {updateBadge(updateState)}
            </span>
          ) : null}
        </button>
        <div className="sidebar-bottom">
          <div className="sidebar-status">
            <i /> 已连接服务器
          </div>
          <span>独立 Chrome 用户数据目录</span>
          <span>
            {user.displayName} · {user.username}
          </span>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumb">
            工作台 <span>/</span> {viewLabels[view]}
          </div>
          <div className="topbar-right">
            <span className="chrome-indicator">
              <i /> {chromeInfo.path ? 'Chrome 已就绪' : '未检测到 Chrome'}
            </span>
            <button
              className="secondary-button"
              onClick={() => {
                closePage()
                onLogout()
              }}
            >
              退出 {user.username}
            </button>
          </div>
        </header>

        {view === 'stores' ? (
          <section className="page-content">
            <div className="page-heading">
              <div>
                <div className="eyebrow">SHOP WORKSPACE</div>
                <h1>店铺管理</h1>
                <p>每家店铺使用独立 Chrome Profile，登录数据互相隔离。</p>
              </div>
              <button className="primary-button" onClick={openCreateForm}>
                <b>＋</b> 新增店铺
              </button>
            </div>

            <div className="stats-grid">
              <div className="stat-card">
                <span>店铺总数</span>
                <strong>{stores.length}</strong>
                <small>已创建的浏览器环境</small>
                <div className="stat-symbol blue">▦</div>
              </div>
              <div className="stat-card">
                <span>运行中</span>
                <strong>{runningCount}</strong>
                <small>Chrome 已打开的环境</small>
                <div className="stat-symbol green">↗</div>
              </div>
              <div className="stat-card">
                <span>未启动</span>
                <strong>
                  {
                    stores.filter(({ id }) => !runtime[id] || runtime[id].status === 'not_started')
                      .length
                  }
                </strong>
                <small>等待启动的环境</small>
                <div className="stat-symbol gray">◷</div>
              </div>
            </div>

            <div className="section-toolbar">
              <div>
                <h2>全部店铺</h2>
                <span>{filteredStores.length} 个环境</span>
              </div>
              <div className="search-box">
                <span>⌕</span>
                <input
                  value={search}
                  disabled={batchAction !== null}
                  onChange={(event) => {
                    setSearch(event.target.value)
                    setSelectedIds([])
                  }}
                  placeholder="搜索店铺名称、备注或目录..."
                />
              </div>
            </div>

            {selectedStores.length ? (
              <div className="batch-toolbar">
                <span>
                  {batchAction
                    ? batchAction === 'launch'
                      ? '正在批量启动…'
                      : '正在批量关闭…'
                    : '已选 ' + selectedStores.length + ' 家'}
                </span>
                <button
                  className="secondary-button"
                  disabled={browserActionsBusy || !launchable.length}
                  onClick={() => void runBatch('launch', launchable)}
                >
                  批量启动 ({launchable.length})
                </button>
                <button
                  className="secondary-button"
                  disabled={browserActionsBusy || !closable.length}
                  onClick={() => void runBatch('close', closable)}
                >
                  批量关闭 ({closable.length})
                </button>
                <button
                  className="secondary-button"
                  disabled={batchAction !== null}
                  onClick={() => setSelectedIds([])}
                >
                  清除选择
                </button>
              </div>
            ) : null}

            {batchOutcome ? (
              <div className="batch-outcome" role="status">
                <div>
                  <strong>{batchOutcome.summary}</strong>
                  {batchOutcome.failures.length ? (
                    <ul>
                      {batchOutcome.failures.map((failure, index) => (
                        <li key={index}>{failure}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
                <button
                  className="icon-button"
                  aria-label="关闭批量操作结果"
                  onClick={() => setBatchOutcome(null)}
                >
                  ×
                </button>
              </div>
            ) : null}

            <div className="store-table-wrap">
              <table className="store-table selectable-table">
                <thead>
                  <tr>
                    <th scope="col" className="select-cell">
                      <input
                        type="checkbox"
                        aria-label="选择当前列表中的所有店铺"
                        checked={allSelected}
                        ref={(input) => {
                          if (input) input.indeterminate = !allSelected && selectedStores.length > 0
                        }}
                        disabled={batchAction !== null || !filteredStores.length}
                        onChange={(event) =>
                          setSelectedIds(
                            event.target.checked ? filteredStores.map(({ id }) => id) : []
                          )
                        }
                      />
                    </th>
                    <th>店铺</th>
                    <th>运行状态</th>
                    <th>Profile 存储目录</th>
                    <th>创建方式</th>
                    <th className="actions-head">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredStores.map((store) => {
                    const state = runtime[store.id]?.status || 'not_started'
                    const active = state === 'running'
                    const pending = state === 'starting' || state === 'closing'
                    const statusClass = active
                      ? 'running'
                      : pending
                        ? 'pending'
                        : state === 'error'
                          ? 'failed'
                          : 'stopped'
                    return (
                      <tr key={store.id}>
                        <td className="select-cell">
                          <input
                            type="checkbox"
                            aria-label={'选择 ' + store.storeName}
                            checked={selectedIds.includes(store.id)}
                            disabled={batchAction !== null}
                            onChange={(event) => selectStore(store.id, event.target.checked)}
                          />
                        </td>
                        <td>
                          <div className="store-name-cell">
                            <div className="store-avatar">千</div>
                            <div>
                              <strong>{store.storeName}</strong>
                              <span>
                                {store.shopIdentifier ? store.shopIdentifier + ' · ' : ''}
                                {STORE_PLATFORM_LABEL}
                              </span>
                            </div>
                          </div>
                        </td>
                        <td>
                          <span
                            className={'status-pill ' + statusClass}
                            title={runtime[store.id]?.message}
                          >
                            <i />
                            {runtimeLabels[state]}
                          </span>
                          {active && runtime[store.id]?.port ? (
                            <small className="port-label">CDP :{runtime[store.id]?.port}</small>
                          ) : null}
                        </td>
                        <td>
                          <div className="path-cell" title={store.profilePath}>
                            {store.profilePath}
                          </div>
                        </td>
                        <td>
                          <span className="mode-pill">
                            {store.profilePathMode === 'custom' ? '自定义目录' : '默认目录'}
                          </span>
                        </td>
                        <td>
                          <div className="row-actions">
                            <button
                              className={'small-button ' + (active ? 'stop' : 'start')}
                              disabled={browserActionsBusy || pending}
                              onClick={() => void toggleStore(store)}
                            >
                              {active ? '关闭' : '启动'}
                            </button>
                            <button
                              className="icon-button"
                              title="打开 Profile 目录"
                              onClick={() => void openProfile(store)}
                            >
                              ↗
                            </button>
                            <button
                              className="icon-button"
                              title="编辑店铺"
                              onClick={() => openEditForm(store)}
                            >
                              ✎
                            </button>
                            <button
                              className="icon-button danger"
                              title="删除店铺记录"
                              disabled={browserActionsBusy || pending}
                              onClick={() => void removeStore(store)}
                            >
                              ⌫
                            </button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                  {filteredStores.length === 0 ? (
                    <tr>
                      <td colSpan={6}>
                        <div className="empty-state">
                          <div>▦</div>
                          <strong>{stores.length ? '没有找到匹配的店铺' : '还没有添加店铺'}</strong>
                          <span>
                            {stores.length
                              ? '尝试更换搜索关键词。'
                              : '创建第一个店铺环境，系统会自动生成独立 Profile。'}
                          </span>
                          {!stores.length ? (
                            <button className="primary-button" onClick={openCreateForm}>
                              ＋ 新增店铺
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            <div className="footnote">
              <span>ⓘ</span> 删除店铺只移除管理记录，不会删除 Profile 文件夹或其中保存的登录状态。
            </div>
          </section>
        ) : view === 'reports' ? (
          <Reports />
        ) : view === 'updates' ? (
          <UpdatePanel />
        ) : view === 'history' ? (
          <LaunchHistory />
        ) : (
          <section className="page-content settings-page">
            <div className="page-heading">
              <div>
                <div className="eyebrow">PREFERENCES</div>
                <h1>系统设置</h1>
                <p>配置 Chrome 程序位置与新店铺默认 Profile 存储位置。</p>
              </div>
            </div>
            <div className="settings-card">
              <div className="settings-section">
                <div className="settings-title">
                  <div className="settings-icon">▣</div>
                  <div>
                    <h2>Profile 默认根目录</h2>
                    <p>每个店铺在根目录下创建以店铺名称命名的独立文件夹，例如 F:\店铺名称。</p>
                  </div>
                </div>
                <label>默认 Profile 根目录</label>
                <div className="input-with-button">
                  <input
                    value={settings.defaultProfileRoot}
                    onChange={(event) =>
                      setSettings((current) => ({
                        ...current,
                        defaultProfileRoot: event.target.value
                      }))
                    }
                  />
                  <button className="secondary-button" onClick={() => void browseDefaultRoot()}>
                    选择目录
                  </button>
                </div>
                <div className="helper-text">
                  修改此设置只影响之后新增的店铺，不会移动已有店铺的 Profile。
                </div>
              </div>
              <div className="settings-divider" />
              <div className="settings-section">
                <div className="settings-title">
                  <div className="settings-icon chrome-icon">◉</div>
                  <div>
                    <h2>Google Chrome</h2>
                    <p>启动店铺时使用系统安装的 Chrome，不使用内嵌浏览器。</p>
                  </div>
                </div>
                <label>Chrome 可执行文件</label>
                <div className="input-with-button">
                  <input
                    value={settings.chromeExecutablePath || chromeInfo.path || ''}
                    onChange={(event) =>
                      setSettings((current) => ({
                        ...current,
                        chromeExecutablePath: event.target.value
                      }))
                    }
                    placeholder="自动检测或选择 chrome.exe"
                  />
                  <button className="secondary-button" onClick={() => void browseChrome()}>
                    浏览文件
                  </button>
                </div>
                <div className="helper-text">
                  {chromeInfo.version
                    ? '检测版本：' + chromeInfo.version
                    : '未自动检测到 Chrome，请手动选择 chrome.exe。'}
                </div>
              </div>
              <div className="settings-footer">
                <span>CDP 调试服务仅绑定 127.0.0.1，不对局域网开放。</span>
                <button
                  className="primary-button"
                  disabled={busy}
                  onClick={() => void saveSettings()}
                >
                  保存设置
                </button>
              </div>
            </div>
          </section>
        )}
      </main>

      {showForm ? (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setShowForm(false)
          }}
        >
          <form className="store-modal" onSubmit={(event) => void submitStore(event)}>
            <div className="modal-heading">
              <div>
                <div className="eyebrow">{editing ? 'EDIT PROFILE' : 'NEW PROFILE'}</div>
                <h2>{editing ? '编辑店铺' : '新增店铺环境'}</h2>
                <p>
                  {editing
                    ? '修改店铺资料，不会更换或清空现有 Profile。'
                    : '保存后自动创建独立 Chrome Profile 文件夹。'}
                </p>
              </div>
              <button type="button" className="close-modal" onClick={() => setShowForm(false)}>
                ×
              </button>
            </div>
            <div className="form-grid">
              <div className="form-field">
                <label>
                  店铺名称 <em>*</em>
                </label>
                <input
                  required
                  autoFocus
                  value={storeName}
                  onChange={(event) => setStoreName(event.target.value)}
                  placeholder="例如：千牛主店"
                />
              </div>
              <div className="form-field">
                <label>店铺标识（选填）</label>
                <input
                  value={shopIdentifier}
                  onChange={(event) => setShopIdentifier(event.target.value)}
                  placeholder="店铺 ID 或备注标识"
                />
              </div>
              <div className="form-field full-width">
                <label>启动网址</label>
                <input
                  value={startUrl}
                  onChange={(event) => setStartUrl(event.target.value)}
                  placeholder={DEFAULT_START_URL}
                />
              </div>
              {!editing ? (
                <div className="form-field full-width">
                  <label>Profile 存储方式</label>
                  <div className="choice-row">
                    <button
                      type="button"
                      className={'choice-card ' + (pathMode === 'default' ? 'selected' : '')}
                      onClick={() => setPathMode('default')}
                    >
                      <strong>使用默认根目录</strong>
                      <span>按店铺名称创建独立文件夹</span>
                    </button>
                    <button
                      type="button"
                      className={'choice-card ' + (pathMode === 'custom' ? 'selected' : '')}
                      onClick={() => setPathMode('custom')}
                    >
                      <strong>自定义目录</strong>
                      <span>指定此店铺的数据位置</span>
                    </button>
                  </div>
                </div>
              ) : null}
              {!editing && pathMode === 'default' ? (
                <div className="form-field full-width">
                  <label>预计 Profile 目录</label>
                  <div className="readonly-path">
                    {settings.defaultProfileRoot
                      ? settings.defaultProfileRoot.replace(/[\\/]+$/, '') +
                        '\\' +
                        profileFolderName(storeName || '店铺名称')
                      : '正在读取默认目录...'}
                    <span>文件夹已存在或名称冲突时自动加后缀</span>
                  </div>
                </div>
              ) : null}
              {!editing && pathMode === 'custom' ? (
                <div className="form-field full-width">
                  <label>
                    自定义 Profile 目录 <em>*</em>
                  </label>
                  <div className="input-with-button">
                    <input
                      required
                      value={customPath}
                      onChange={(event) => setCustomPath(event.target.value)}
                      placeholder="输入绝对路径或选择文件夹"
                    />
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => void chooseCustomPath()}
                    >
                      选择目录
                    </button>
                  </div>
                  <div className="helper-text">
                    所选目录本身会作为 Chrome
                    user-data-dir。为避免覆盖数据，暂不允许复用非空文件夹。
                  </div>
                </div>
              ) : null}
              <div className="form-field full-width">
                <label>备注</label>
                <textarea
                  rows={2}
                  value={remark}
                  onChange={(event) => setRemark(event.target.value)}
                  placeholder="可填写店铺用途、负责人等信息"
                />
              </div>
            </div>
            <div className="modal-footer">
              <span>每个店铺的 Cookie 和登录态独立保存。</span>
              <button type="button" className="secondary-button" onClick={() => setShowForm(false)}>
                取消
              </button>
              <button type="submit" className="primary-button" disabled={busy}>
                {busy ? '处理中...' : editing ? '保存修改' : '创建店铺环境'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {notice ? (
        <div className={'toast ' + (noticeError ? 'error' : '')}>
          {noticeError ? '!' : '✓'} {notice}
        </div>
      ) : null}
    </div>
  )
}

export default App
