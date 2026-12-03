const { app, BrowserWindow, ipcMain } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
app.disableHardwareAcceleration()
app.setPath('userData', process.env.SHOP_UPDATE_UI_DATA)
const root = process.env.SHOP_UPDATE_UI_ROOT
let window
let auth = {
  status: 'authenticated',
  user: { id: 'fixture', username: 'fixture', displayName: '预览账号', role: 'client' }
}
let state = {
  status: 'available',
  currentVersion: '0.3.3',
  version: '999.0.0',
  source: 'accelerated',
  message: '发现新版本，可下载更新。'
}
const calls = { check: 0, download: 0, cancel: 0, install: 0 }
let finishDownload
const emit = (value) => {
  state = { ...state, ...value }
  window.webContents.send('fixture:update', state)
}
ipcMain.handle('fixture:auth', () => auth)
ipcMain.handle('fixture:state', () => state)
ipcMain.handle('fixture:action', async (_event, action) => {
  calls[action]++
  if (action === 'check')
    emit({
      status: 'available',
      version: state.version || '999.0.2',
      progress: undefined,
      message: '发现新版本，可下载更新。'
    })
  if (action === 'download') {
    emit({
      status: 'downloading',
      message: '正在下载更新…',
      progress: { percent: 50, transferred: 50e6, total: 100e6, bytesPerSecond: 1e6 }
    })
    return new Promise((resolve) => {
      finishDownload = resolve
    })
  }
  if (action === 'cancel') {
    const stale = { ...state }
    emit({
      status: 'idle',
      version: undefined,
      progress: undefined,
      message: '已取消下载，可重新检查更新。'
    })
    finishDownload(state)
    finishDownload = null
    await new Promise((resolve) => setTimeout(resolve, 30))
    return stale
  }
  if (action === 'install') emit({ status: 'installing', message: '模拟安装，未运行安装程序。' })
  return state
})
const evaluate = (expression) => window.webContents.executeJavaScript(expression)
async function wait(expression, label) {
  for (let i = 0; i < 100; i++) {
    if (await evaluate(expression)) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('UI verification timed out: ' + label)
}
const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`)
const clickText = (text) =>
  evaluate(
    `[...document.querySelectorAll('button')].find(button=>button.textContent.trim()===${JSON.stringify(text)}).click()`
  )
async function screenshot(name) {
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>resolve(true)))')
  await evaluate(
    'Promise.all(document.getAnimations().map(animation=>animation.finished.catch(()=>{}))).then(()=>true)'
  )
  let image
  for (let index = 0; index < 8; index++) {
    const frame = new Promise((resolve) =>
      window.webContents.once('paint', (_event, _rect, value) => resolve(value.toPNG()))
    )
    window.webContents.invalidate()
    image = await frame
  }
  await fs.writeFile(path.join(root, 'verification', name + '.png'), image)
}
async function reload() {
  const loaded = new Promise((resolve) => window.webContents.once('did-finish-load', resolve))
  window.webContents.reload()
  await loaded
}
app
  .whenReady()
  .then(async () => {
    window = new BrowserWindow({
      show: false,
      width: 1180,
      height: 780,
      webPreferences: {
        preload: path.join(__dirname, 'update-ui-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        offscreen: true
      }
    })
    await window.loadFile(path.join(root, 'out/renderer/index.html'))
    await wait(
      `document.querySelector('.nav-update-badge')?.textContent==='新版本' && !!document.querySelector('.update-notification')`,
      'initial sidebar and prompt'
    )
    assert.equal(await evaluate(`!!document.querySelector('.update-panel')`), false)
    await click('button[aria-label="关闭更新提示"]')
    await wait(`!document.querySelector('.update-notification')`, 'dismiss')
    emit({ status: 'available' })
    await reload()
    await wait(`!!document.querySelector('.nav-update-badge')`, 'reload sidebar')
    assert.equal(await evaluate(`!!document.querySelector('.update-notification')`), false)
    emit({ version: '999.0.1' })
    await wait(`!!document.querySelector('.update-notification')`, 'new version prompts again')
    await clickText('查看更新')
    await wait(`!!document.querySelector('.updates-page')`, 'updates page')
    assert.equal(
      await evaluate(
        `document.querySelector('.nav-item[aria-label="客户端更新"]').getAttribute('aria-current')`
      ),
      'page'
    )
    await screenshot('updates-page')
    await click('.updates-prompt-toggle input')
    await click('.nav-item')
    emit({ version: '999.0.2' })
    await reload()
    await wait(`!!document.querySelector('.nav-update-badge')`, 'reload muted prompt')
    assert.equal(await evaluate(`!!document.querySelector('.update-notification')`), false)
    await click('button[aria-label="客户端更新"]')
    await wait(`!!document.querySelector('.updates-prompt-toggle input')`, 'preference')
    assert.equal(
      await evaluate(`document.querySelector('.updates-prompt-toggle input').checked`),
      false
    )
    await clickText('检查更新')
    await wait(`!document.querySelector('.update-actions button').disabled`, 'check complete')
    assert.equal(calls.check, 1)
    await clickText('下载更新')
    await wait(`document.querySelector('progress')?.value===50`, 'download progress')
    assert.equal(
      await evaluate(
        `[...document.querySelectorAll('button')].find(button=>button.textContent==='取消下载').disabled`
      ),
      false
    )
    await click('.nav-item')
    await wait(`!document.querySelector('.updates-page')`, 'navigate away while downloading')
    await click('button[aria-label="客户端更新"]')
    await wait(
      `document.querySelector('progress')?.value===50`,
      'download persists across navigation'
    )
    await clickText('取消下载')
    await wait(
      `!document.querySelector('progress') && !document.querySelector('.update-actions button').disabled`,
      'cancel completes despite stale IPC response'
    )
    assert.equal(calls.cancel, 1)
    await clickText('检查更新')
    await wait(`!document.querySelector('.update-actions button').disabled`, 'recheck complete')
    await clickText('下载更新')
    await wait(`document.querySelector('progress')?.value===50`, 'second download')
    emit({ status: 'downloaded', progress: undefined, message: '更新已下载并校验，可以重启安装。' })
    finishDownload(state)
    finishDownload = null
    await wait(
      `[...document.querySelectorAll('button')].some(button=>button.textContent==='重启安装' && !button.disabled)`,
      'downloaded'
    )
    await evaluate(`window.confirm=()=>false;undefined`)
    await clickText('重启安装')
    assert.equal(calls.install, 0)
    await evaluate(`window.confirm=()=>true;undefined`)
    await clickText('重启安装')
    await wait(
      `document.querySelector('.update-copy').textContent.includes('模拟安装')`,
      'confirmed installation'
    )
    assert.equal(calls.install, 1)
    emit({ status: 'available', version: '999.0.3' })
    await click('.updates-prompt-toggle input')
    await click('.nav-item')
    await wait(`!!document.querySelector('.update-notification')`, 'reenable prompts')
    await screenshot('updates-sidebar-notification')
    emit({ status: 'downloading', version: '999.0.4' })
    await click('button[aria-label="关闭更新提示"]')
    assert.equal(calls.cancel, 1)
    auth = { status: 'signedOut' }
    window.webContents.send('fixture:auth-changed', auth)
    await wait(`!!document.querySelector('.login-update-link')`, 'login update entry')
    await click('.login-update-link')
    await wait(`!!document.querySelector('.updates-page')`, 'update without authentication')
    assert.equal(
      await evaluate(
        `[...document.querySelectorAll('button')].some(button=>button.textContent==='返回登录')`
      ),
      true
    )
    await clickText('返回登录')
    await wait(`!!document.querySelector('.login-form')`, 'return to login')
    console.log(
      'PASS sidebar update page, per-version prompt dismissal, persistent mute, re-enable, navigation during download, cancel with stale IPC response, confirmed installation, and access before login.'
    )
    console.log('PASS closing a prompt does not cancel downloading; no installer was executed.')
    window.destroy()
    app.quit()
  })
  .catch((error) => {
    console.error(error)
    app.exit(1)
  })
