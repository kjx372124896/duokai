import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { AuthState } from '../../shared/auth'
import App from './App'
import shopLogo from './assets/shop-logo.png'
import UpdatePanel from './UpdatePanel'
import { useUpdates } from './updates-context'

export default function LoginGate(): React.JSX.Element {
  const { state: updateState, pageOpen, openPage, closePage } = useUpdates()
  const [state, setState] = useState<AuthState | null>(null)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const working = useRef(true)
  useEffect(() => {
    let disposed = false
    const unsubscribe = window.shopApi.onAuthChanged((value) => {
      if (!disposed && !working.current) setState(value)
    })
    void window.shopApi
      .restoreAuth()
      .then((value) => {
        if (!disposed) setState(value)
      })
      .catch((error) => {
        if (!disposed) {
          setError(String(error))
          void window.shopApi
            .getAuthState()
            .then(setState)
            .catch(() => undefined)
        }
      })
      .finally(() => {
        working.current = false
        if (!disposed) setBusy(false)
      })
    return () => {
      disposed = true
      unsubscribe()
    }
  }, [])
  async function action(run: () => Promise<AuthState>): Promise<void> {
    if (working.current) return
    working.current = true
    setBusy(true)
    setError('')
    try {
      setState(await run())
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
      setState(await window.shopApi.getAuthState())
    } finally {
      setPassword('')
      working.current = false
      setBusy(false)
    }
  }
  function submit(event: FormEvent): void {
    event.preventDefault()
    void action(() => window.shopApi.login(username, password))
  }
  if (state?.status === 'authenticated' && !busy)
    return <App user={state.user!} onLogout={() => void action(() => window.shopApi.logout())} />
  if (pageOpen)
    return (
      <main className="login-shell login-updates-shell">
        <div className="login-updates-card">
          <button className="secondary-button" onClick={closePage}>
            返回登录
          </button>
          <UpdatePanel />
        </div>
      </main>
    )
  return (
    <main className="login-shell">
      <section className="login-card">
        <img className="login-brand" src={shopLogo} alt="" />
        <div className="eyebrow">SHOP WORKSPACE</div>
        <h1>{state?.status === 'offline' ? '连接已暂停' : '登录店铺多开'}</h1>
        <p>
          {state?.status === 'offline'
            ? '需要联网验证后才能继续操作店铺和采集。'
            : '登录业务账号，使用此电脑的店铺工作台。'}
        </p>
        {state?.message ? (
          <div className="login-message" role="status">
            {state.message}
          </div>
        ) : null}
        {error ? (
          <div className="login-error" role="alert">
            {error}
          </div>
        ) : null}
        {state?.status === 'offline' ? (
          <button
            className="primary-button"
            disabled={busy}
            onClick={() => void action(() => window.shopApi.retryConnection())}
          >
            {busy ? '正在连接…' : '重新连接'}
          </button>
        ) : (
          <>
            <form onSubmit={submit} className="login-form">
              <label>
                账号
                <input
                  required
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  autoComplete="username"
                  disabled={busy}
                />
              </label>
              <label>
                密码
                <input
                  required
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  autoComplete="current-password"
                  disabled={busy}
                />
              </label>
              <button className="primary-button" disabled={busy}>
                {busy ? '验证及同步中…' : '登录'}
              </button>
            </form>
            {state?.status === 'deviceBound' ? (
              <form
                className="device-form"
                onSubmit={(event) => {
                  event.preventDefault()
                  void action(() => window.shopApi.applyDeviceChange(reason))
                }}
              >
                <label>
                  更换设备原因
                  <textarea
                    required
                    value={reason}
                    maxLength={500}
                    onChange={(event) => setReason(event.target.value)}
                    placeholder="例如：更换办公电脑"
                  />
                </label>
                <button className="secondary-button" disabled={busy}>
                  申请更换设备
                </button>
              </form>
            ) : null}
            {state?.status === 'pending' ? (
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() => void action(() => window.shopApi.pollDeviceChange())}
              >
                刷新审批结果
              </button>
            ) : null}
          </>
        )}
        <div className="login-meta">
          <span>当前设备：{state?.deviceLabel || '正在读取…'}</span>
          <span>服务地址：{state?.serverUrl || '正在读取…'}</span>
          <span>首次登录会绑定此电脑，换机需管理员审批。</span>
          <button className="login-update-link" aria-label="客户端更新" onClick={openPage}>
            客户端更新{updateState ? ' · v' + updateState.currentVersion : ''}
          </button>
        </div>
      </section>
    </main>
  )
}
