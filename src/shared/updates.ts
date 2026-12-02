export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'current'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error'
  | 'disabled'
export interface UpdateState {
  status: UpdateStatus
  currentVersion: string
  version?: string
  source?: 'accelerated' | 'github'
  message: string
  progress?: { percent: number; transferred: number; total: number; bytesPerSecond: number }
}
