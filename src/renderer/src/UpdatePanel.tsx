import shopLogo from './assets/shop-logo.png'
import { useUpdates } from './updates-context'

function size(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1) + ' MB'
}

export default function UpdatePanel(): React.JSX.Element {
  const { state, error, pendingAction, promptsEnabled, setPromptsEnabled, runAction } = useUpdates()
  const running = state && ['checking', 'downloading', 'installing'].includes(state.status)
  const busy = pendingAction !== null
  return (
    <section className="page-content updates-page" aria-label="客户端更新">
      <div className="page-heading">
        <div>
          <h1>客户端更新</h1>
          <p>查看当前版本、下载更新并重启安装。</p>
        </div>
      </div>
      <div className={'updates-card update-' + (state?.status ?? 'loading')}>
        <div className="updates-product">
          <img src={shopLogo} alt="" width="64" height="64" />
          <div>
            <h2>店铺多开</h2>
            <span>{state ? '当前版本 v' + state.currentVersion : '正在读取版本信息…'}</span>
          </div>
          {state?.version && state.version !== state.currentVersion ? (
            <span className="updates-version">新版本 v{state.version}</span>
          ) : null}
        </div>
        <div className="update-copy" role="status">
          <strong>{state?.message ?? (error ? '更新状态暂不可用。' : '正在读取更新状态…')}</strong>
          {state?.status === 'downloading' && state.progress ? (
            <>
              <progress aria-label="更新下载进度" max={100} value={state.progress.percent} />
              <span>
                {state.progress.percent.toFixed(0)}% · {size(state.progress.transferred)} /{' '}
                {size(state.progress.total)} · {size(state.progress.bytesPerSecond)}/s
              </span>
            </>
          ) : null}
          {state?.source && ['available', 'downloading', 'downloaded'].includes(state.status) ? (
            <small>{state.source === 'accelerated' ? '加速线路' : 'GitHub 直连'}</small>
          ) : null}
        </div>
        {error ? (
          <p className="history-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="update-actions">
          {!running && state?.status !== 'disabled' && state?.status !== 'downloaded' ? (
            <button
              className="secondary-button"
              disabled={busy}
              onClick={() => void runAction('check')}
            >
              检查更新
            </button>
          ) : null}
          {state?.status === 'checking' ? (
            <button className="secondary-button" disabled>
              正在检查…
            </button>
          ) : null}
          {state?.status === 'available' ? (
            <button
              className="primary-button"
              disabled={busy}
              onClick={() => void runAction('download')}
            >
              下载更新
            </button>
          ) : null}
          {state?.status === 'downloading' ? (
            <button
              className="secondary-button"
              disabled={pendingAction === 'cancel'}
              onClick={() => void runAction('cancel')}
            >
              {pendingAction === 'cancel' ? '正在取消…' : '取消下载'}
            </button>
          ) : null}
          {state?.status === 'downloaded' ? (
            <button
              className="primary-button"
              disabled={busy}
              onClick={() => {
                if (window.confirm('将退出客户端并安装新版本。确认现在重启安装吗？'))
                  void runAction('install')
              }}
            >
              重启安装
            </button>
          ) : null}
        </div>
      </div>
      <div className="updates-card updates-preferences">
        <label className="updates-prompt-toggle">
          <input
            type="checkbox"
            checked={promptsEnabled}
            onChange={(event) => setPromptsEnabled(event.target.checked)}
          />
          <span>显示更新提示</span>
        </label>
        <p>关闭后不再弹出更新提示，仍可从左侧“客户端更新”查看和手动更新。</p>
      </div>
      <p className="updates-help">更新会在你确认后安装；正在采集或操作店铺时，请先等待任务结束。</p>
    </section>
  )
}
