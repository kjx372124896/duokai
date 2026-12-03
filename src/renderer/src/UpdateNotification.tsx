import { useUpdates } from './updates-context'

export default function UpdateNotification(): React.JSX.Element | null {
  const { state, pageOpen, promptsEnabled, dismissedVersion, dismissPrompt, openPage } =
    useUpdates()
  if (
    !state?.version ||
    pageOpen ||
    !promptsEnabled ||
    dismissedVersion === state.version ||
    !['available', 'downloading', 'downloaded'].includes(state.status)
  )
    return null
  return (
    <aside className="update-notification" aria-label="更新提示">
      <button
        className="update-notification-close"
        aria-label="关闭更新提示"
        title="本版本不再提示"
        onClick={dismissPrompt}
      >
        ×
      </button>
      <div className="update-notification-copy" role="status">
        <strong>
          {state.status === 'downloaded'
            ? '更新已准备就绪'
            : state.status === 'downloading'
              ? '正在下载更新'
              : '发现新版本'}{' '}
          · v{state.version}
        </strong>
        <span>
          {state.status === 'downloaded'
            ? '可前往客户端更新页面重启安装。'
            : state.status === 'downloading'
              ? '关闭此提示后，下载会继续。'
              : '可前往客户端更新页面查看。'}
        </span>
      </div>
      <button className="secondary-button" onClick={openPage}>
        查看更新
      </button>
    </aside>
  )
}
