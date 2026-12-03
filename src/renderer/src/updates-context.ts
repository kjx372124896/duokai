import { createContext, useContext } from 'react'
import type { UpdateState } from '../../shared/updates'

export type UpdateAction = 'check' | 'download' | 'cancel' | 'install'
export interface UpdatesContextValue {
  state: UpdateState | null
  error: string
  pendingAction: UpdateAction | null
  pageOpen: boolean
  openPage: () => void
  closePage: () => void
  promptsEnabled: boolean
  setPromptsEnabled: (enabled: boolean) => void
  dismissedVersion: string
  dismissPrompt: () => void
  runAction: (action: UpdateAction) => Promise<void>
}
export const UpdatesContext = createContext<UpdatesContextValue | null>(null)
export function useUpdates(): UpdatesContextValue {
  const context = useContext(UpdatesContext)
  if (!context) throw new Error('UpdatesProvider is required')
  return context
}
export function updateBadge(state: UpdateState | null): string {
  if (!state) return ''
  const labels: Partial<Record<UpdateState['status'], string>> = {
    available: '新版本',
    downloading: '下载中',
    downloaded: '待安装',
    checking: '检查中',
    installing: '安装中',
    error: '重试'
  }
  return labels[state.status] ?? 'v' + state.currentVersion
}
