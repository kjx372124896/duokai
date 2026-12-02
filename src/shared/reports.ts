export type ReportType = 'product' | 'content' | 'site_cost_ratio'
export interface ReportDateRange {
  startDate: string
  endDate: string
}
export type ReportTaskStatus =
  'pending' | 'creating' | 'created' | 'downloaded' | 'imported' | 'failed' | 'cancelled'
export interface ReportArtifact {
  zipPath?: string
  csvPath: string
  sha256?: string
  csvSha256: string
  encoding: string
  rows: number
  columns: number
}
export interface ReportTask {
  id: string
  reportType: ReportType
  status: ReportTaskStatus
  attempt: number
  platformTaskId?: string
  taskListDate?: string
  artifact?: ReportArtifact
  rowCount?: number
  errorCode?: string
  message?: string
}
export interface CollectionShop {
  storeId: string
  storeName: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  stage: string
  message?: string
  tasks: ReportTask[]
}
export interface CollectionBatch {
  id: string
  reportDate: string
  startDate?: string
  endDate?: string
  createdAt: string
  updatedAt: string
  status: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'interrupted'
  stopRequested: boolean
  shops: CollectionShop[]
}
export interface CollectionState {
  active: boolean
  batches: CollectionBatch[]
}
export interface ReportDatabaseStatus {
  connected: boolean
  message: string
}
export interface WorkerInput {
  batchId: string
  requestedAt: string
  reportDate: string
  startDate?: string
  endDate?: string
  shop: CollectionShop
  port?: number
  expectedMemberId?: string
  outputDirectory: string
  fileStoreName?: string
}
export interface WorkerMessage {
  type: 'checkpoint' | 'upload' | 'done' | 'failure' | 'browser'
  sequence?: number
  task?: ReportTask
  memberId?: string
  stage?: string
  errorCode?: string
}
