import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { UpdateState } from '../../shared/updates'
import { UpdatesContext, type UpdateAction } from './updates-context'

const promptKey = 'shop-multi-open:update-prompts'
const dismissedKey = 'shop-multi-open:dismissed-update-version'
function preference(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}
function savePreference(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* Keep the in-memory preference. */
  }
}
export default function UpdatesProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [state, setState] = useState<UpdateState | null>(null)
  const [error, setError] = useState('')
  const [pendingAction, setPendingAction] = useState<UpdateAction | null>(null)
  const pending = useRef(new Set<UpdateAction>())
  const stateRevision = useRef(0)
  const [pageOpen, setPageOpen] = useState(false)
  const [promptsEnabled, setEnabled] = useState(() => preference(promptKey) !== 'off')
  const [dismissedVersion, setDismissedVersion] = useState(() => preference(dismissedKey) ?? '')
  useEffect(() => {
    let disposed = false
    let changed = false
    const off = window.shopApi.onUpdateChanged((value) => {
      changed = true
      stateRevision.current++
      if (!disposed) setState(value)
    })
    void window.shopApi
      .getUpdateState()
      .then((value) => {
        if (!disposed && !changed) setState(value)
      })
      .catch(() => {
        if (!disposed && !changed) setError('暂时无法读取更新状态，请稍后重试。')
      })
    return () => {
      disposed = true
      off()
    }
  }, [])
  function dismissPrompt(): void {
    if (!state?.version) return
    setDismissedVersion(state.version)
    savePreference(dismissedKey, state.version)
  }
  function setPromptsEnabled(enabled: boolean): void {
    setEnabled(enabled)
    savePreference(promptKey, enabled ? 'on' : 'off')
    if (enabled) {
      setDismissedVersion('')
      savePreference(dismissedKey, '')
    }
  }
  async function runAction(action: UpdateAction): Promise<void> {
    if (pending.current.has(action) || (pending.current.size > 0 && action !== 'cancel')) return
    pending.current.add(action)
    setPendingAction(action)
    setError('')
    const actions = {
      check: () => window.shopApi.checkForUpdates(),
      download: () => window.shopApi.downloadUpdate(),
      cancel: () => window.shopApi.cancelUpdateDownload(),
      install: () => window.shopApi.installUpdate()
    }
    const revision = stateRevision.current
    try {
      const value = await actions[action]()
      if (stateRevision.current === revision) setState(value)
    } catch {
      setError('更新操作未完成，请重试。')
    } finally {
      pending.current.delete(action)
      setPendingAction(pending.current.values().next().value ?? null)
    }
  }
  return (
    <UpdatesContext.Provider
      value={{
        state,
        error,
        pendingAction,
        pageOpen,
        openPage: () => {
          dismissPrompt()
          setPageOpen(true)
        },
        closePage: () => setPageOpen(false),
        promptsEnabled,
        setPromptsEnabled,
        dismissedVersion,
        dismissPrompt,
        runAction
      }}
    >
      {children}
    </UpdatesContext.Provider>
  )
}
