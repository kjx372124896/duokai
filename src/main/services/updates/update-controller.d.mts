import { EventEmitter } from 'node:events'
import type { NsisUpdater } from 'electron-updater'
import type { UpdateState } from '../../../shared/updates'
export function updateSources(
  config: Record<string, string>
): { name: string; options: ConstructorParameters<typeof NsisUpdater>[0] }[]
export class UpdateController extends EventEmitter {
  constructor(options: {
    currentVersion: string
    sources: ReturnType<typeof updateSources>
    createUpdater: (options: ConstructorParameters<typeof NsisUpdater>[0]) => NsisUpdater
    enabled?: boolean
    disabledMessage?: string
    canInstall?: () => boolean
  })
  snapshot(): UpdateState
  check(): Promise<UpdateState>
  download(): Promise<UpdateState>
  cancel(): UpdateState
  install(): UpdateState
}
