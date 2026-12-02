import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

function requestCdp<T>(url: string, method: string, params: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { handshakeTimeout: 4000 })
    const timer = setTimeout(() => {
      socket.terminate()
      reject(new Error('Chrome 会话设置请求超时。'))
    }, 6000)
    socket.once('open', () => socket.send(JSON.stringify({ id: 1, method, params })))
    socket.on('message', (data) => {
      const response = JSON.parse(data.toString()) as {
        id?: number
        result: T
        error?: { message: string }
      }
      if (response.id !== 1) return
      clearTimeout(timer)
      socket.close()
      if (response.error) reject(new Error(response.error.message))
      else resolve(response.result)
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.once('close', () => {
      clearTimeout(timer)
      reject(new Error('Chrome 会话设置连接已关闭。'))
    })
  })
}

// Chrome signs startup preferences on Windows. Use its settings API to persist a valid preference.
export async function configureSessionRestore(
  port: number,
  browserWebSocketUrl: string
): Promise<void> {
  const { targetId } = await requestCdp<{ targetId: string }>(
    browserWebSocketUrl,
    'Target.createTarget',
    {
      url: 'chrome://settings/onStartup',
      background: true
    }
  )
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await fetch('http://127.0.0.1:' + port + '/json/list', {
        signal: AbortSignal.timeout(1500),
        redirect: 'error'
      })
      if (!response.ok) throw new Error('无法连接 Chrome 会话设置页面。')
      const targets = (await response.json()) as {
        id: string
        url: string
        webSocketDebuggerUrl?: string
      }[]
      const target = targets.find(
        ({ id, url }) => id === targetId && url.startsWith('chrome://settings/')
      )
      const socketUrl = target?.webSocketDebuggerUrl
      if (socketUrl && new URL(socketUrl).origin === 'ws://127.0.0.1:' + port) {
        const result = await requestCdp<{
          result?: { value?: string }
          exceptionDetails?: unknown
        }>(socketUrl, 'Runtime.evaluate', {
          expression: `new Promise((resolve) => {
            const settings = globalThis.chrome?.settingsPrivate
            if (!settings) { resolve('loading'); return }
            settings.getPref('session.restore_on_startup', (pref) => {
              if (pref.value === 1) { resolve('ready'); return }
              if (pref.enforcement === 'ENFORCED') { resolve('managed'); return }
              settings.setPref('session.restore_on_startup', 1, '', (success) => {
                if (!success) { resolve('failed'); return }
                settings.getPref('session.restore_on_startup', (updated) => resolve(updated.value === 1 ? 'ready' : 'failed'))
              })
            })
          })`,
          awaitPromise: true,
          returnByValue: true
        })
        if (result.result?.value === 'ready') return
        if (result.result?.value === 'managed')
          throw new Error('Chrome 启动设置受组织策略控制，无法启用会话恢复。')
        if (result.exceptionDetails || result.result?.value === 'failed')
          throw new Error('Chrome 未能保存会话恢复设置。')
      }
      await delay(250)
    }
    throw new Error('Chrome 会话恢复设置未就绪。')
  } finally {
    await requestCdp(browserWebSocketUrl, 'Target.closeTarget', { targetId }).catch(() => undefined)
  }
}
