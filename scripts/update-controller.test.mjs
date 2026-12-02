import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { UpdateController, updateSources } from '../src/main/services/updates/update-controller.mjs'

const hash = Buffer.alloc(64, 1).toString('base64')
const info = {
  version: '0.4.0',
  files: [{ url: 'shop-multi-open-0.4.0-setup.exe', sha512: hash, size: 1024 }]
}
function setup(plans, options = {}) {
  const updaters = []
  let checks = 0,
    downloads = 0,
    installs = 0
  const sources = updateSources({ SERVER_URL: 'https://shops.example.com' })
  const controller = new UpdateController({
    currentVersion: '0.3.0',
    sources,
    createUpdater: () => {
      const plan = plans[updaters.length] || {}
      const updater = new EventEmitter()
      updater.token = {
        cancelled: false,
        cancel() {
          this.cancelled = true
          updater.emit('cancelled')
        }
      }
      updater.checkForUpdates = async () => {
        checks++
        if (plan.check) return plan.check(updater)
        if (plan.checkError) throw new Error('Network error')
        return {
          isUpdateAvailable: plan.available !== false,
          updateInfo: plan.info || info,
          cancellationToken: updater.token
        }
      }
      updater.downloadUpdate = async () => {
        downloads++
        if (plan.download) return plan.download(updater)
        if (plan.downloadError) throw new Error('Download failed')
        updater.emit('download-progress', {
          percent: 50,
          transferred: 512,
          total: 1024,
          bytesPerSecond: 256
        })
        return ['installer.exe']
      }
      updater.quitAndInstall = () => {
        installs++
        if (plan.installError) updater.emit('error', new Error('Install failed'))
      }
      updaters.push(updater)
      return updater
    },
    ...options
  })
  return { controller, updaters, counts: () => ({ checks, downloads, installs }) }
}
test('prefers the Hong Kong server, supports custom HTTPS CDN and rejects insecure feeds', () => {
  assert.equal(updateSources()[0].options.url, 'https://duokai.kejinxi.top/updates/')
  assert.equal(
    updateSources({ SERVER_URL: 'https://shops.example.com' })[0].options.url,
    'https://shops.example.com/updates/'
  )
  assert.equal(
    updateSources({ UPDATE_URL: 'https://cdn.example.com/updates' })[0].options.url,
    'https://cdn.example.com/updates/'
  )
  for (const url of [
    'http://cdn.example.com/',
    'https://user:pass@cdn.example.com/',
    'https://cdn.example.com/?secret=x',
    'file:///updates'
  ])
    assert.throws(() => updateSources({ UPDATE_URL: url }))
})
test('checks without auto-download, falls back on timeout, and coalesces concurrent checks', async () => {
  const { controller, updaters, counts } = setup([{ check: () => new Promise(() => {}) }, {}], {
    checkTimeoutMs: 15
  })
  await Promise.all([controller.check(), controller.check()])
  assert.equal(controller.snapshot().source, 'github')
  assert.equal(controller.snapshot().status, 'available')
  assert.deepEqual(counts(), { checks: 2, downloads: 0, installs: 0 })
  for (const updater of updaters) {
    assert.equal(updater.autoDownload, false)
    assert.equal(updater.autoInstallOnAppQuit, false)
    assert.equal(updater.allowDowngrade, false)
  }
})
test('falls back after download errors only for the exact same version and SHA-512', async () => {
  const { controller, counts } = setup([{ downloadError: true }, {}])
  await controller.check()
  await Promise.all([controller.download(), controller.download()])
  assert.equal(controller.snapshot().status, 'downloaded')
  assert.equal(controller.snapshot().source, 'github')
  assert.deepEqual(counts(), { checks: 2, downloads: 2, installs: 0 })
  for (const alternate of [
    { ...info, version: '0.5.0' },
    { ...info, files: [{ ...info.files[0], sha512: Buffer.alloc(64, 2).toString('base64') }] }
  ]) {
    const run = setup([{ downloadError: true }, { info: alternate }])
    await run.controller.check()
    await run.controller.download()
    assert.equal(run.controller.snapshot().status, 'error')
    assert.equal(run.counts().downloads, 1)
    assert.match(run.controller.snapshot().message, /版本已变化/)
  }
})
test('rejects missing integrity data before allowing download', async () => {
  const { controller, counts } = setup([
    { info: { version: '0.4.0', files: [] } },
    { checkError: true }
  ])
  await controller.check()
  await controller.download()
  assert.equal(controller.snapshot().status, 'error')
  assert.equal(counts().downloads, 0)
})
test('stalled downloads cancel and fall back; explicit cancellation does not fall back', async () => {
  const stalled = (updater) =>
    new Promise((_, reject) => updater.once('cancelled', () => reject(new Error('Cancelled'))))
  const run = setup([{ download: stalled }, {}], { stallTimeoutMs: 15 })
  await run.controller.check()
  await run.controller.download()
  assert.equal(run.controller.snapshot().status, 'downloaded')
  const cancelled = setup([{ download: stalled }, {}])
  await cancelled.controller.check()
  const promise = cancelled.controller.download()
  cancelled.controller.cancel()
  await promise
  assert.equal(cancelled.controller.snapshot().status, 'idle')
  assert.equal(cancelled.counts().checks, 1)
})
test('keeps downloaded update intact while collecting; installs once only after idle', async () => {
  let busy = true
  const { controller, counts } = setup([{}], { canInstall: () => !busy })
  controller.install()
  await controller.check()
  await controller.download()
  controller.install()
  assert.equal(counts().installs, 0)
  assert.equal(controller.snapshot().status, 'downloaded')
  busy = false
  controller.install()
  controller.install()
  assert.equal(counts().installs, 1)
  assert.equal(controller.snapshot().status, 'installing')
})
test('asynchronous installer errors keep the client available for a retry', async () => {
  const { controller } = setup([{ installError: true }])
  await controller.check()
  await controller.download()
  controller.install()
  assert.equal(controller.snapshot().status, 'downloaded')
})
test('development mode and already-downloaded updates never start background checks', async () => {
  const dev = setup([{}], { enabled: false })
  await dev.controller.check()
  await dev.controller.download()
  dev.controller.install()
  assert.equal(dev.counts().checks, 0)
  const run = setup([{}])
  await run.controller.check()
  await run.controller.download()
  await run.controller.check()
  assert.equal(run.counts().checks, 1)
})
