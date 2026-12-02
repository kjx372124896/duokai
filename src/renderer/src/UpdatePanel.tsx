import { useEffect, useState } from 'react'
import type { UpdateState } from '../../shared/updates'

function size(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1) + ' MB'
}
export default function UpdatePanel(): React.JSX.Element | null {
  const [state, setState] = useState<UpdateState | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let disposed = false
    const off = window.shopApi.onUpdateChanged((value) => {
      if (!disposed) setState(value)
    })
    void window.shopApi
      .getUpdateState()
      .then((value) => {
        if (!disposed) setState(value)
      })
      .catch(() => {})
    return () => {
      disposed = true
      off()
    }
  }, [])
  async function act(action: () => Promise<UpdateState>): Promise<void> {
    setError('')
    try {
      setState(await action())
    } catch {
      setError('更新操作未完成，请重试。')
    }
  }
  if (!state) return null
  const running = ['checking', 'downloading', 'installing'].includes(state.status)
  return (
    <aside className={'update-panel update-' + state.status} aria-label="客户端更新">
      <div className="update-copy" role="status">
        <strong>
          客户端 v{state.currentVersion}
          {state.version && state.version !== state.currentVersion && state.status !== 'current'
            ? ' → v' + state.version
            : ''}
        </strong>
        <span>{error || state.message}</span>
        {state.status === 'downloading' && state.progress ? (
          <>
            <progress aria-label="更新下载进度" max={100} value={state.progress.percent} />
            <span>
              {state.progress.percent.toFixed(0)}% · {size(state.progress.transferred)} /{' '}
              {size(state.progress.total)} · {size(state.progress.bytesPerSecond)}/s
            </span>
          </>
        ) : null}
        {state.source && ['available', 'downloading', 'downloaded'].includes(state.status) ? (
          <small>{state.source === 'accelerated' ? '加速线路' : 'GitHub 直连'}</small>
        ) : null}
      </div>
      <div className="update-actions">
        {!running && state.status !== 'disabled' && state.status !== 'downloaded' ? (
          <button
            className="secondary-button"
            onClick={() => void act(() => window.shopApi.checkForUpdates())}
          >
            检查更新
          </button>
        ) : null}
        {state.status === 'available' ? (
          <button
            className="primary-button"
            onClick={() => void act(() => window.shopApi.downloadUpdate())}
          >
            下载更新
          </button>
        ) : null}
        {state.status === 'downloading' ? (
          <button
            className="secondary-button"
            onClick={() => void act(() => window.shopApi.cancelUpdateDownload())}
          >
            取消下载
          </button>
        ) : null}
        {state.status === 'downloaded' ? (
          <button
            className="primary-button"
            onClick={() => {
              if (window.confirm('将退出客户端并安装新版本。确认现在重启安装吗？'))
                void act(() => window.shopApi.installUpdate())
            }}
          >
            重启安装
          </button>
        ) : null}
      </div>
    </aside>
  )
}
