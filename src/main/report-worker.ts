import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { WorkerInput } from '../shared/reports'
import { captureAlimamaSession } from './services/reports/engine/cdp-session.mjs'
import {
  AlimamaReportClient,
  type ReportRunOptions
} from './services/reports/engine/alimama-report-client.mjs'
import {
  checkpointDirectory,
  cleanupReportArtifact,
  publishReportCsv,
  readReportCsv,
  reportFileName
} from './services/reports/report-files.mjs'

const port = process.parentPort
const abort = new AbortController()
const acknowledgements = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>()
let sequence = 0

function rpc(type: string, value: Record<string, unknown>): Promise<unknown> {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    acknowledgements.set(id, { resolve, reject })
    port.postMessage({ type, sequence: id, ...value })
  })
}
async function checkpoint(value: Record<string, unknown>): Promise<void> {
  await rpc('checkpoint', value)
}

function checkCancellation(): void {
  if (abort.signal.aborted)
    throw Object.assign(new Error('Cancelled'), { code: 'COLLECTION_CANCELLED' })
}

function today(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date())
}

function failureCode(error: unknown): string {
  const code = (error as { code?: string })?.code
  return code && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'COLLECTION_FAILED'
}

async function run(input: WorkerInput): Promise<void> {
  let client: AlimamaReportClient | undefined
  {
    for (const task of input.shop.tasks) {
      if (task.status === 'imported') continue
      try {
        checkCancellation()
        if (
          task.errorCode === 'REPORT_CREATION_UNCERTAIN' &&
          !task.platformTaskId &&
          !task.artifact
        ) {
          throw Object.assign(new Error('Unknown creation outcome'), {
            code: 'REPORT_CREATION_UNCERTAIN'
          })
        }
        task.errorCode = undefined
        task.message = undefined
        const config = {
          reportType: task.reportType,
          startDate: input.startDate ?? input.reportDate,
          endDate: input.endDate ?? input.reportDate,
          splitType: 'day',
          unifyType: task.reportType === 'site_cost_ratio' ? 'real_whole_site' : 'zhai',
          effectEqual: 15,
          fieldType: 'all',
          queryDomains:
            task.reportType === 'site_cost_ratio'
              ? ['promotion', 'date']
              : ['promotion', 'campaign', 'date']
        }
        if (!task.artifact) {
          if (!client) {
            checkCancellation()
            if (!input.port) throw new Error('Missing browser port')
            await checkpoint({ stage: '检查万相台登录与账号' })
            const session = await captureAlimamaSession({ cdpPort: input.port, background: true })
            if (!session.platformMemberId)
              throw Object.assign(new Error('Identity unavailable'), {
                code: 'SESSION_IDENTITY_UNAVAILABLE'
              })
            if (input.expectedMemberId && input.expectedMemberId !== session.platformMemberId) {
              throw Object.assign(new Error('Identity mismatch'), {
                code: 'SESSION_IDENTITY_MISMATCH'
              })
            }
            await checkpoint({ memberId: session.platformMemberId })
            client = new AlimamaReportClient({ session, allowTaskCreation: true })
          }
          task.taskListDate ||= today()
          const outputDir = checkpointDirectory(input.outputDirectory)
          await mkdir(outputDir, { recursive: true })
          const options: ReportRunOptions = {
            config,
            confirmCreate: true,
            outputDir,
            fileStem: task.id + '-' + randomUUID().slice(0, 8),
            taskListStartTime: task.taskListDate,
            taskListEndTime: today(),
            signal: abort.signal,
            onTaskCreated: async ({ taskId }) => {
              task.platformTaskId = String(taskId)
              task.status = 'created'
              await checkpoint({ task, stage: '等待平台生成报表' })
            },
            onPlatformTaskCompleted: async () => {
              await checkpoint({ task, stage: '下载并校验报表文件' })
            },
            onDownloadValidated: async ({ file }) => {
              task.artifact = file
              task.status = 'downloaded'
              await checkpoint({ task, stage: '报表已下载' })
            }
          }
          if (task.platformTaskId)
            await client.resumeReport({ ...options, taskId: task.platformTaskId })
          else {
            task.status = 'creating'
            await checkpoint({ task, stage: '创建报表任务' })
            checkCancellation()
            await client.runReport(options)
          }
        }
        checkCancellation()
        if (!task.artifact) throw new Error('Missing report artifact')
        await checkpoint({ task, stage: '解析并覆盖导入 PostgreSQL' })
        const artifact = task.artifact
        const csvBuffer = await readReportCsv(artifact, input.outputDirectory)
        const fileName = reportFileName(
          input.fileStoreName ?? input.shop.storeName,
          input.startDate ?? input.reportDate,
          task.reportType,
          input.endDate ?? input.reportDate
        )
        const imported = (await rpc('upload', { task })) as { rowCount: number; current: boolean }
        let publishedPath = path.join(input.outputDirectory, fileName)
        if (imported.current)
          publishedPath = await publishReportCsv(input.outputDirectory, fileName, csvBuffer)
        task.artifact = { ...artifact, csvPath: publishedPath }
        delete task.artifact.zipPath
        delete task.artifact.sha256
        task.rowCount = imported.rowCount
        task.status = 'imported'
        await checkpoint({ task, stage: '报表入库完成' })
        await cleanupReportArtifact(artifact, input.outputDirectory, publishedPath).catch(
          () => undefined
        )
      } catch (error) {
        const code =
          task.status === 'creating' && !task.platformTaskId
            ? 'REPORT_CREATION_UNCERTAIN'
            : failureCode(error)
        task.errorCode = code
        task.status = code === 'COLLECTION_CANCELLED' ? 'cancelled' : 'failed'
        await checkpoint({ task, stage: '本店采集已停止' }).catch(() => undefined)
        break
      }
    }
  }
}

port.on('message', ({ data }) => {
  if (data.type === 'ack') {
    const acknowledgement = acknowledgements.get(data.sequence)
    if (data.errorCode)
      acknowledgement?.reject(
        Object.assign(new Error('Server checkpoint failed'), { code: data.errorCode })
      )
    else acknowledgement?.resolve(data.result)
    acknowledgements.delete(data.sequence)
  }
  if (data.type === 'cancel') abort.abort()
  if (data.type === 'run') {
    void run(data.input)
      .then(() => port.postMessage({ type: 'done' }))
      .catch((error) => {
        port.postMessage({ type: 'failure', errorCode: failureCode(error) })
      })
  }
})
