import type { ReportArtifact } from '../../../../shared/reports'
export interface ReportRunOptions {
  config: Record<string, unknown>
  confirmCreate: boolean
  taskListStartTime: string
  taskListEndTime: string
  outputDir: string
  fileStem: string
  taskId?: string
  signal?: AbortSignal
  onTaskCreated: (value: { taskId: string }) => Promise<void>
  onPlatformTaskCompleted?: () => Promise<void>
  onDownloadValidated: (value: { file: ReportArtifact }) => Promise<void>
}
export class AlimamaReportClient {
  constructor(options: { session: unknown; allowTaskCreation?: boolean })
  runReport(options: ReportRunOptions): Promise<unknown>
  resumeReport(options: ReportRunOptions): Promise<unknown>
}
