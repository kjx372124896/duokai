import { useCallback, useEffect, useState } from 'react'
import type { LaunchHistoryEntry } from '../../shared/types'

const actionLabels: Record<string, string> = {
  launch: '启动 Chrome',
  close: '关闭 Chrome',
  exit: '检测到 Chrome 退出'
}
const statusLabels: Record<string, string> = { running: '已启动', closed: '已退出', error: '失败' }
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })

export default function LaunchHistory(): React.JSX.Element {
  const [entries, setEntries] = useState<LaunchHistoryEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(() => {
    return window.shopApi
      .listLaunchHistory()
      .then((rows) => {
        setEntries(rows)
        setError('')
      })
      .catch((error) => {
        setError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        setLoading(false)
      })
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <section className="page-content">
      <div className="page-heading">
        <div>
          <h1>运行日志</h1>
          <p>最近 100 条 Chrome 运行记录。</p>
        </div>
        <button
          className="secondary-button"
          disabled={loading}
          onClick={() => {
            setLoading(true)
            void load()
          }}
        >
          刷新
        </button>
      </div>
      {error ? (
        <p className="history-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="store-table-wrap">
        <table className="store-table history-table" aria-busy={loading}>
          <thead>
            <tr>
              <th scope="col">时间</th>
              <th scope="col">店铺</th>
              <th scope="col">操作</th>
              <th scope="col">结果</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.id}>
                <td>
                  <time dateTime={entry.createdAt}>
                    {timeFormat.format(new Date(entry.createdAt))}
                  </time>
                </td>
                <td>{entry.storeName ?? '已删除店铺 · ' + entry.storeId.slice(0, 8)}</td>
                <td>{actionLabels[entry.action] ?? entry.action}</td>
                <td>
                  <span
                    className={'status-pill ' + (entry.status === 'error' ? 'failed' : 'running')}
                  >
                    <i />
                    {statusLabels[entry.status] ?? entry.status}
                  </span>
                </td>
              </tr>
            ))}
            {!entries.length ? (
              <tr>
                <td colSpan={4}>
                  <div className="empty-state">
                    <strong>
                      {loading ? '正在读取运行日志…' : error ? '运行日志读取失败' : '暂无运行日志'}
                    </strong>
                  </div>
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </section>
  )
}
