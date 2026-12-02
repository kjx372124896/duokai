import type { ReportArtifact, ReportType } from '../../../shared/reports'
export function safeStoreName(name: string): string
export function reportStoreNames(
  shops: { storeId: string; storeName: string }[]
): Map<string, string>
export function reportFileName(
  storeName: string,
  reportDate: string,
  reportType: ReportType,
  endDate?: string
): string
export function checkpointDirectory(reportRoot: string): string
export function readReportCsv(artifact: ReportArtifact, reportRoot: string): Promise<Buffer>
export function publishReportCsv(
  reportRoot: string,
  fileName: string,
  bytes: Buffer
): Promise<string>
export function cleanupReportArtifact(
  artifact: ReportArtifact,
  reportRoot: string,
  publishedPath: string
): Promise<void>
