import { EventEmitter } from 'node:events'
import { DEFAULT_SERVER_URL } from '../../../shared/client-config.mjs'

export function updateSources(config = {}) {
  const value =
    config.UPDATE_URL || new URL('/updates/', config.SERVER_URL || DEFAULT_SERVER_URL).href
  const url = new URL(value)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  )
    throw new Error('更新地址须为 HTTPS；仅本机测试可使用 HTTP。')
  url.pathname = url.pathname.replace(/\/*$/, '/')
  return [
    {
      name: 'accelerated',
      options: { provider: 'generic', url: url.href, useMultipleRangeRequest: false }
    },
    {
      name: 'github',
      options: { provider: 'github', owner: 'kjx372124896', repo: 'duokai', releaseType: 'release' }
    }
  ]
}

function identity(info) {
  const file = info?.files?.find((file) => /\.exe$/i.test(file.url))
  if (
    !file ||
    !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512 || '') ||
    !Number.isSafeInteger(file.size) ||
    file.size <= 0
  )
    throw new Error('更新文件缺少完整校验信息。')
  return JSON.stringify([info.version, file.sha512, file.size])
}

export class UpdateController extends EventEmitter {
  constructor({
    currentVersion,
    sources,
    createUpdater,
    canInstall = () => true,
    enabled = true,
    disabledMessage = '开发模式不安装更新。',
    checkTimeoutMs = 15000,
    stallTimeoutMs = 180000
  }) {
    super()
    Object.assign(this, { sources, createUpdater, canInstall, checkTimeoutMs, stallTimeoutMs })
    this.state = {
      status: enabled ? 'idle' : 'disabled',
      currentVersion,
      message: enabled ? '可检查客户端新版本。' : disabledMessage
    }
    this.operation = null
    this.selected = null
    this.cancelled = false
  }
  snapshot() {
    return structuredClone(this.state)
  }
  patch(value) {
    this.state = { ...this.state, ...value }
    this.emit('changed', this.snapshot())
  }
  async probe(index) {
    const updater = this.createUpdater(this.sources[index].options)
    updater.autoDownload = false
    updater.autoInstallOnAppQuit = false
    updater.allowDowngrade = false
    updater.allowPrerelease = false
    updater.on('error', () => {
      if (this.state.status === 'installing' && this.selected?.updater === updater)
        this.patch({ status: 'downloaded', message: '启动安装失败，请重试或手动安装。' })
    })
    let timer
    try {
      const result = await Promise.race([
        updater.checkForUpdates(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('检查更新超时。')), this.checkTimeoutMs)
        })
      ])
      if (!result) throw new Error('更新检查未返回结果。')
      if (result.isUpdateAvailable) identity(result.updateInfo)
      return { updater, result, index }
    } finally {
      clearTimeout(timer)
    }
  }
  async check() {
    if (this.operation || ['disabled', 'downloaded', 'installing'].includes(this.state.status))
      return this.snapshot()
    const run = async () => {
      this.patch({
        status: 'checking',
        message: '正在检查新版本…',
        progress: undefined,
        version: undefined
      })
      this.selected = null
      for (let index = 0; index < this.sources.length; index++) {
        this.patch({
          source: this.sources[index].name,
          message: index ? '加速线路暂不可用，正在检查 GitHub…' : '正在通过加速线路检查…'
        })
        try {
          const selected = await this.probe(index)
          this.selected = selected
          this.patch({
            status: selected.result.isUpdateAvailable ? 'available' : 'current',
            version: selected.result.updateInfo.version,
            message: selected.result.isUpdateAvailable
              ? '发现新版本，可下载更新。'
              : '当前已是最新版本。'
          })
          return this.snapshot()
        } catch {
          /* Try the next configured source. */
        }
      }
      this.patch({ status: 'error', message: '暂时无法检查更新，请稍后重试。' })
      return this.snapshot()
    }
    this.operation = run()
    try {
      return await this.operation
    } finally {
      this.operation = null
    }
  }
  async download() {
    if (this.operation || !this.selected || !['available', 'error'].includes(this.state.status))
      return this.snapshot()
    const expected = identity(this.selected.result.updateInfo)
    this.cancelled = false
    const run = async () => {
      this.patch({ status: 'downloading', message: '正在下载更新…', progress: undefined })
      let selected = this.selected
      for (let index = selected.index; index < this.sources.length; index++) {
        let timer
        let progress
        try {
          if (index !== selected.index) {
            this.patch({
              source: this.sources[index].name,
              progress: undefined,
              message: '加速下载失败，正在切换 GitHub…'
            })
            selected = await this.probe(index)
            if (
              !selected.result.isUpdateAvailable ||
              identity(selected.result.updateInfo) !== expected
            )
              throw Object.assign(new Error('更新版本已变化，请重新检查后下载。'), {
                changedRelease: true
              })
            this.selected = selected
          }
          if (this.cancelled) break
          const token = selected.result.cancellationToken
          const arm = () => {
            clearTimeout(timer)
            timer = setTimeout(() => token.cancel(), this.stallTimeoutMs)
          }
          progress = (value) => {
            arm()
            this.patch({
              progress: {
                percent: Math.max(0, Math.min(100, value.percent)),
                transferred: value.transferred,
                total: value.total,
                bytesPerSecond: value.bytesPerSecond
              }
            })
          }
          selected.updater.on('download-progress', progress)
          arm()
          const files = await selected.updater.downloadUpdate(token)
          if (this.cancelled) break
          if (!files?.length) throw new Error('下载未完成。')
          this.selected = selected
          this.patch({
            status: 'downloaded',
            message: '更新已下载并校验，可以重启安装。',
            progress: undefined
          })
          return this.snapshot()
        } catch (error) {
          if (this.cancelled) break
          if (error.changedRelease) {
            this.selected = null
            this.patch({ status: 'error', message: error.message, progress: undefined })
            return this.snapshot()
          }
        } finally {
          clearTimeout(timer)
          if (progress) selected.updater.removeListener('download-progress', progress)
        }
      }
      // Cancelled tokens are not reused on the next attempt.
      this.selected = null
      this.patch({
        status: this.cancelled ? 'idle' : 'error',
        progress: undefined,
        message: this.cancelled
          ? '已取消下载，可重新检查更新。'
          : '下载失败，请检查网络后重新检查更新。'
      })
      return this.snapshot()
    }
    this.operation = run()
    try {
      return await this.operation
    } finally {
      this.operation = null
    }
  }
  cancel() {
    if (this.state.status === 'downloading') {
      this.cancelled = true
      this.selected?.result.cancellationToken.cancel()
    }
    return this.snapshot()
  }
  install() {
    if (this.operation || this.state.status !== 'downloaded') return this.snapshot()
    if (!this.canInstall()) {
      this.patch({ message: '采集或店铺操作正在运行，请结束后再安装更新。' })
      return this.snapshot()
    }
    this.patch({ status: 'installing', message: '正在退出并安装更新…' })
    try {
      this.selected.updater.quitAndInstall(false, true)
    } catch {
      this.patch({ status: 'downloaded', message: '启动安装失败，请重试或手动安装。' })
    }
    return this.snapshot()
  }
}
