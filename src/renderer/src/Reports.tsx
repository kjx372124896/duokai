import { useCallback, useEffect, useState } from 'react'
import DateRangePicker from './components/DateRangePicker'
import type {
  CollectionState,
  CollectionBatch,
  ReportDatabaseStatus,
  ReportTaskStatus,
  ReportType
} from '../../shared/reports'

const reportColumns: { type: ReportType; label: string }[] = [
  { type: 'product', label: '商品报表' },
  { type: 'content', label: '内容报表' },
  { type: 'site_cost_ratio', label: '全站费比模式报表' }
]
const batchLabels: Record<CollectionBatch['status'], string> = {
  running: '采集中',
  completed: '全部完成',
  partial: '部分完成',
  failed: '采集失败',
  cancelled: '已停止',
  interrupted: '运行中断'
}
const taskLabels: Record<ReportTaskStatus, string> = {
  pending: '等待执行',
  creating: '创建任务',
  created: '等待生成 / 下载',
  downloaded: '已下载，待入库',
  imported: '已入库',
  failed: '失败',
  cancelled: '已停止'
}
function yesterday(): string {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date())
  const date = new Date(today + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() - 1)
  return date.toISOString().slice(0, 10)
}

export default function Reports(): React.JSX.Element {
  const [state, setState] = useState<CollectionState>({ active: false, batches: [] })
  const [database, setDatabase] = useState<ReportDatabaseStatus | null>(null)
  const [dateRange, setDateRange] = useState(() => ({
    startDate: yesterday(),
    endDate: yesterday()
  }))
  const [selectedId, setSelectedId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const selected = state.batches.find(({ id }) => id === selectedId) ?? state.batches[0]

  const load = useCallback(() => window.shopApi.getCollectionState().then(setState), [])
  useEffect(() => {
    let disposed = false
    let loading = false
    const poll = async (): Promise<void> => {
      if (loading) return
      loading = true
      try {
        const value = await window.shopApi.getCollectionState()
        if (!disposed) setState(value)
      } catch (error) {
        if (!disposed) setError(error instanceof Error ? error.message : String(error))
      } finally {
        loading = false
      }
    }
    void poll()
    void window.shopApi
      .checkReportDatabase()
      .then((value) => {
        if (!disposed) setDatabase(value)
      })
      .catch(() => {
        if (!disposed) setDatabase({ connected: false, message: '服务连接检查失败，请检查网络。' })
      })
    const timer = window.setInterval(() => void poll(), 1500)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [])

  async function operate(action: () => Promise<unknown>): Promise<void> {
    setBusy(true)
    setError('')
    try {
      await action()
      await load()
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  function retry(recreate: boolean): void {
    if (!selected) return
    if (
      recreate &&
      !window.confirm(
        '请先在万相台下载列表核对创建结果。继续后会为结果不明的报表重新创建任务，可能产生重复的平台下载任务。确定重建吗？'
      )
    )
      return
    void operate(async () => {
      await window.shopApi.retryCollection(selected.id, recreate)
    })
  }

  return (
    <section className="page-content reports-page">
      <div className="page-heading">
        <div>
          <h1>报表采集</h1>
          <p>全部店铺依次在后台采集万相台商品、内容、全站费比模式报表，并覆盖导入 PostgreSQL。</p>
        </div>
        <button
          className="secondary-button"
          onClick={() => void operate(() => window.shopApi.openReportDirectory())}
          disabled={busy}
        >
          打开报表目录
        </button>
      </div>
      <div className="collection-card">
        <div className="collection-controls">
          <DateRangePicker
            value={dateRange}
            max={yesterday()}
            disabled={state.active || busy}
            onChange={setDateRange}
          />
          <button
            className="primary-button"
            disabled={
              state.active ||
              busy ||
              !dateRange.startDate ||
              !dateRange.endDate ||
              !database?.connected
            }
            onClick={() =>
              void operate(async () => {
                const batch = await window.shopApi.startCollection(dateRange)
                setSelectedId(batch.id)
              })
            }
          >
            {busy ? '处理中…' : '全部店铺后台采集'}
          </button>
          {state.active ? (
            <button
              className="secondary-button"
              disabled={busy || state.batches[0]?.stopRequested}
              onClick={() => void operate(() => window.shopApi.stopCollection())}
            >
              {state.batches[0]?.stopRequested ? '正在停止…' : '停止采集'}
            </button>
          ) : null}
        </div>
        <p className="collection-config">
          商品＋内容＋全站费比模式 · 分天 · 15 天累计 · 全部指标
          <br />
          商品、内容：末次点击归因，主体、计划、时间维度；全站费比模式：全站口径，主体、时间维度
        </p>
        <p className="collection-help">
          执行到某家店铺时，将正常关闭它的可视 Chrome
          窗口，再复用登录环境进行无窗口采集。同店铺、同报表、同日期的数据在导入成功后覆盖。
        </p>
        <div className="collection-database">
          <span className={database?.connected ? 'database-ready' : 'database-error'} role="status">
            {database?.message ?? '正在检查 PostgreSQL…'}
          </span>
          <button
            className="secondary-button"
            disabled={busy || state.active}
            onClick={() =>
              void operate(async () => setDatabase(await window.shopApi.checkReportDatabase()))
            }
          >
            检测数据库
          </button>
        </div>
      </div>
      {error ? (
        <p className="history-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="section-toolbar collection-history-toolbar">
        <div>
          <h2>执行记录</h2>
          <span>最近 30 个批次</span>
        </div>
        {state.batches.length ? (
          <select
            aria-label="查看采集批次"
            value={selected?.id ?? ''}
            onChange={(event) => setSelectedId(event.target.value)}
          >
            {state.batches.map((batch) => (
              <option key={batch.id} value={batch.id}>
                {batch.startDate ?? batch.reportDate} 至 {batch.endDate ?? batch.reportDate} ·{' '}
                {new Date(batch.createdAt).toLocaleString('zh-CN')} · {batchLabels[batch.status]}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      {selected ? (
        <>
          <div className="collection-summary" role="status">
            <strong>{batchLabels[selected.status]}</strong>
            <span>
              {selected.shops.filter(({ status }) => status === 'completed').length} /{' '}
              {selected.shops.length} 家完成
            </span>
            <span>
              {
                selected.shops
                  .flatMap(({ tasks }) => tasks)
                  .filter(({ status }) => status === 'imported').length
              }{' '}
              份报表已入库
            </span>
            {!state.active && selected.status !== 'completed' ? (
              <button className="secondary-button" disabled={busy} onClick={() => retry(false)}>
                继续 / 重试未完成项
              </button>
            ) : null}
            {!state.active &&
            selected.shops.some(({ tasks }) =>
              tasks.some(({ errorCode }) => errorCode === 'REPORT_CREATION_UNCERTAIN')
            ) ? (
              <button className="secondary-button" disabled={busy} onClick={() => retry(true)}>
                核对后重建结果不明任务
              </button>
            ) : null}
          </div>
          <div className="store-table-wrap">
            <table className="store-table collection-table">
              <thead>
                <tr>
                  <th scope="col">执行顺序 / 店铺</th>
                  <th scope="col">当前阶段</th>
                  {reportColumns.map(({ type, label }) => (
                    <th key={type} scope="col">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {selected.shops.map((shop, index) => (
                  <tr key={shop.storeId}>
                    <td>
                      <strong>
                        {index + 1}. {shop.storeName}
                      </strong>
                    </td>
                    <td>
                      <span
                        className={
                          'status-pill ' +
                          (shop.status === 'completed'
                            ? 'running'
                            : shop.status === 'failed'
                              ? 'failed'
                              : shop.status === 'running'
                                ? 'pending'
                                : 'stopped')
                        }
                      >
                        <i />
                        {shop.stage}
                      </span>
                      {shop.message ? (
                        <small className="collection-task-error">{shop.message}</small>
                      ) : null}
                    </td>
                    {reportColumns.map(({ type }) => {
                      const task = shop.tasks.find((value) => value.reportType === type)
                      if (!task)
                        return (
                          <td key={type}>
                            <small className="collection-task-note">本批次未包含</small>
                          </td>
                        )
                      return (
                        <td key={task.id}>
                          <strong className={task.status === 'failed' ? 'database-error' : ''}>
                            {taskLabels[task.status]}
                          </strong>
                          {task.rowCount !== undefined ? (
                            <small className="collection-task-note">{task.rowCount} 行</small>
                          ) : null}
                          {task.platformTaskId ? (
                            <small className="collection-task-note">
                              任务 {task.platformTaskId}
                            </small>
                          ) : null}
                          {task.message ? (
                            <small className="collection-task-error">
                              {task.message} ({task.errorCode})
                            </small>
                          ) : null}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <div className="collection-card empty-state">
          <strong>还没有采集记录</strong>
          <span>选择起止日期后，点击“全部店铺后台采集”开始。</span>
        </div>
      )}
    </section>
  )
}
