import { createHash } from 'node:crypto'
import { access, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { cancellationPoint } from './collector/contracts.mjs'
import { BIZ_CODE, buildReportPayload } from './report-config.mjs'
import { validateZipCsv } from './zip-csv-validator.mjs'

export const ALIMAMA_ENDPOINTS = Object.freeze({
  createTask: 'https://one.alimama.com/report/createDownLoadTask.json',
  findPage: 'https://bpcommon.alimama.com/commonapi/report/async/findPage.json',
  getDownloadUrl: 'https://bpcommon.alimama.com/commonapi/report/async/getDownloadUrl.json'
})

export class AlimamaApiError extends Error {
  constructor(message, { code = 'ALIMAMA_API_ERROR', status = null } = {}) {
    super(message)
    this.name = 'AlimamaApiError'
    this.code = code
    this.status = status
  }
}

function assertSession(session) {
  if (!session?.cookieJar || typeof session.cookieJar.getCookieString !== 'function') {
    throw new TypeError('A live CookieJar session is required.')
  }
  if (
    typeof session.csrfId !== 'string' ||
    !session.csrfId ||
    typeof session.loginPointId !== 'string' ||
    !session.loginPointId
  ) {
    throw new TypeError('Both runtime credential fields are required.')
  }
}

function assertDateRange(startTime, endTime) {
  for (const [key, value] of [
    ['startTime', startTime],
    ['endTime', endTime]
  ]) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new TypeError(key + ' must use YYYY-MM-DD.')
    }
  }
  if (startTime > endTime) throw new RangeError('startTime must not be after endTime.')
}

function isPrivateIp(hostname) {
  const version = isIP(hostname)
  if (version === 4) {
    const octets = hostname.split('.').map(Number)
    return (
      octets[0] === 0 ||
      octets[0] === 10 ||
      octets[0] === 127 ||
      (octets[0] === 169 && octets[1] === 254) ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168) ||
      (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) ||
      (octets[0] === 198 && (octets[1] === 18 || octets[1] === 19)) ||
      octets[0] >= 224
    )
  }
  if (version === 6) {
    const normalized = hostname.toLowerCase()
    return (
      normalized === '::' ||
      normalized === '::1' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb')
    )
  }
  return false
}

export function assertSafeDownloadUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new TypeError('Download URL is invalid.')
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Download URL must use HTTPS and must not contain user information.')
  }
  if (
    !host ||
    isPrivateIp(host) ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.test') ||
    host.endsWith('.invalid')
  ) {
    throw new Error('Download URL host is not allowed.')
  }
  return url
}

function safeFileStem(value) {
  if (typeof value !== 'string' || !/^[\p{Script=Han}A-Za-z0-9_-]{1,80}$/u.test(value)) {
    throw new TypeError('fileStem contains unsupported characters.')
  }
  return value
}

async function ensurePathDoesNotExist(filePath) {
  try {
    await access(filePath)
    throw new Error('Refusing to overwrite an existing report file.')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

function timeoutSignal(timeoutMs) {
  return AbortSignal.timeout(timeoutMs)
}

export class AlimamaReportClient {
  constructor({
    session,
    fetchImpl = fetch,
    allowTaskCreation = false,
    timeoutMs = 20_000,
    maxDownloadBytes = 250 * 1024 * 1024,
    endpoints = ALIMAMA_ENDPOINTS
  } = {}) {
    assertSession(session)
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function.')
    this.session = session
    this.fetchImpl = fetchImpl
    this.allowTaskCreation = allowTaskCreation === true
    this.timeoutMs = timeoutMs
    this.maxDownloadBytes = maxDownloadBytes
    this.endpoints = endpoints
  }

  async #requestJson(endpoint, { method = 'GET', query = {}, body = null, referer } = {}) {
    const url = new URL(endpoint)
    if (!Object.values(ALIMAMA_ENDPOINTS).includes(url.href)) {
      throw new AlimamaApiError(
        'Refusing to send platform cookies to an unrecognized API endpoint.',
        {
          code: 'API_ENDPOINT_NOT_ALLOWED'
        }
      )
    }
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value))
    }
    if (method === 'GET') {
      url.searchParams.set('csrfId', this.session.csrfId)
      url.searchParams.set('loginPointId', this.session.loginPointId)
    }

    const cookie = await this.session.cookieJar.getCookieString(url.href)
    if (!cookie)
      throw new AlimamaApiError('No matching browser session cookie for the API origin.', {
        code: 'SESSION_COOKIE_MISSING'
      })

    const headers = {
      accept: 'application/json, text/javascript, */*; q=0.01',
      'x-requested-with': 'XMLHttpRequest',
      referer: referer ?? 'https://one.alimama.com/index.html#!/report/download-list',
      origin: 'https://one.alimama.com',
      cookie
    }
    const options = {
      method,
      headers,
      redirect: 'manual',
      signal: timeoutSignal(this.timeoutMs)
    }
    if (method !== 'GET') {
      headers['content-type'] = 'application/json'
      options.body = JSON.stringify({
        ...body,
        csrfId: this.session.csrfId,
        loginPointId: this.session.loginPointId
      })
    }

    let response
    try {
      response = await this.fetchImpl(url, options)
    } catch {
      throw new AlimamaApiError('The Alimama API request failed before a response was received.', {
        code: 'NETWORK_ERROR'
      })
    }
    if (response.status >= 300 && response.status < 400) {
      throw new AlimamaApiError(
        'The API redirected the request; the session may require re-authentication.',
        {
          code: 'AUTH_REDIRECT',
          status: response.status
        }
      )
    }
    if (!response.ok) {
      throw new AlimamaApiError('The Alimama API returned an unsuccessful HTTP status.', {
        code: 'HTTP_ERROR',
        status: response.status
      })
    }

    let json
    try {
      json = await response.json()
    } catch {
      throw new AlimamaApiError('The Alimama API response was not valid JSON.', {
        code: 'INVALID_JSON',
        status: response.status
      })
    }
    if (json?.info?.ok !== true) {
      throw new AlimamaApiError('The Alimama API business response did not report success.', {
        code: json?.info?.errorCode ? 'BUSINESS_ERROR' : 'BUSINESS_STATUS_UNKNOWN',
        status: response.status
      })
    }
    return json
  }

  async createReportTask({ config, confirmCreate = false } = {}) {
    if (!this.allowTaskCreation || confirmCreate !== true) {
      throw new AlimamaApiError(
        'Real report task creation is disabled. It requires both allowTaskCreation=true and confirmCreate=true.',
        { code: 'TASK_CREATION_GUARD' }
      )
    }
    const payload = buildReportPayload(config)
    const json = await this.#requestJson(this.endpoints.createTask, {
      method: 'POST',
      body: payload,
      query: payload.rptType === 'site_cost_ratio' ? { bizCode: payload.bizCode } : {},
      referer:
        payload.rptType === 'site_cost_ratio'
          ? 'https://one.alimama.com/index.html#!/report/site-cost-ratio?rptType=site_cost_ratio&bizCode=onebpSite'
          : 'https://one.alimama.com/index.html#!/report/' +
            payload.rptType +
            '?rptType=' +
            payload.rptType
    })
    const taskId = json?.data?.taskId
    if (taskId === undefined || taskId === null || String(taskId) === '') {
      throw new AlimamaApiError('The create-task response did not include data.taskId.', {
        code: 'TASK_ID_MISSING'
      })
    }
    return { taskId: String(taskId), rptType: payload.rptType, excelName: payload.excelName }
  }

  async findTasks({ startTime, endTime, pageSize = 50, offset = 0 } = {}) {
    assertDateRange(startTime, endTime)
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new RangeError('pageSize must be an integer from 1 to 100.')
    }
    if (!Number.isInteger(offset) || offset < 0)
      throw new RangeError('offset must be a non-negative integer.')

    const json = await this.#requestJson(this.endpoints.findPage, {
      method: 'GET',
      query: {
        relationType: 1,
        bizCode: BIZ_CODE,
        startTime,
        endTime,
        pageSize,
        offset
      }
    })
    const list = json?.data?.list
    if (!Array.isArray(list))
      throw new AlimamaApiError('Task-list response did not contain data.list.', {
        code: 'TASK_LIST_MISSING'
      })
    return {
      count: Number.isFinite(json.data.count) ? json.data.count : list.length,
      list
    }
  }

  async pollTask({
    taskId,
    taskListStartTime,
    taskListEndTime,
    intervalMs = 15_000,
    timeoutMs = 30 * 60_000,
    signal,
    sleepImpl = (ms) => sleep(ms, undefined, { signal })
  } = {}) {
    if (taskId === undefined || taskId === null || String(taskId) === '') {
      throw new TypeError('taskId is required.')
    }
    assertDateRange(taskListStartTime, taskListEndTime)
    const deadline = Date.now() + timeoutMs
    let lastStatus = 'NOT_FOUND'

    while (Date.now() < deadline) {
      cancellationPoint(signal)
      const page = await this.findTasks({
        startTime: taskListStartTime,
        endTime: taskListEndTime,
        pageSize: 100,
        offset: 0
      })
      const task = page.list.find((row) => String(row?.id) === String(taskId))
      if (task) {
        lastStatus = String(task.status ?? 'UNKNOWN').toUpperCase()
        if (lastStatus === 'SUCCESS') return task
        if (lastStatus === 'FAIL') {
          throw new AlimamaApiError('The platform marked the report task as failed.', {
            code: 'PLATFORM_TASK_FAILED'
          })
        }
        if (lastStatus !== 'RUNNING' && lastStatus !== 'PENDING' && lastStatus !== 'WAITING') {
          throw new AlimamaApiError('The report task returned an unrecognized platform status.', {
            code: 'UNKNOWN_TASK_STATUS'
          })
        }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      try {
        await sleepImpl(Math.min(intervalMs, remaining))
      } catch (error) {
        cancellationPoint(signal)
        throw error
      }
    }
    throw new AlimamaApiError('Timed out while waiting for the platform report task.', {
      code: lastStatus === 'NOT_FOUND' ? 'TASK_NOT_FOUND_TIMEOUT' : 'TASK_POLL_TIMEOUT'
    })
  }

  async getDownloadUrl({ taskId } = {}) {
    if (taskId === undefined || taskId === null || String(taskId) === '') {
      throw new TypeError('taskId is required.')
    }
    const json = await this.#requestJson(this.endpoints.getDownloadUrl, {
      method: 'GET',
      query: { taskId: String(taskId), bizCode: BIZ_CODE }
    })
    const downloadUrl = json?.data?.result?.downloadUrl
    if (typeof downloadUrl !== 'string' || !downloadUrl) {
      throw new AlimamaApiError(
        'The download-url response did not include data.result.downloadUrl.',
        {
          code: 'DOWNLOAD_URL_MISSING'
        }
      )
    }
    assertSafeDownloadUrl(downloadUrl)
    return downloadUrl
  }

  async runReport({
    config,
    confirmCreate = false,
    taskListStartTime,
    taskListEndTime,
    outputDir,
    fileStem,
    pollIntervalMs = 15_000,
    pollTimeoutMs = 30 * 60_000,
    onTaskCreated,
    onPlatformTaskCompleted,
    onDownloadValidated,
    signal
  } = {}) {
    buildReportPayload(config)
    if (onTaskCreated !== undefined && typeof onTaskCreated !== 'function') {
      throw new TypeError('onTaskCreated must be a function when provided.')
    }
    if (onPlatformTaskCompleted !== undefined && typeof onPlatformTaskCompleted !== 'function') {
      throw new TypeError('onPlatformTaskCompleted must be a function when provided.')
    }
    if (onDownloadValidated !== undefined && typeof onDownloadValidated !== 'function') {
      throw new TypeError('onDownloadValidated must be a function when provided.')
    }
    cancellationPoint(signal)
    const created = await this.createReportTask({ config, confirmCreate })
    return this.resumeReport({
      config,
      taskId: created.taskId,
      taskListStartTime,
      taskListEndTime,
      outputDir,
      fileStem,
      pollIntervalMs,
      pollTimeoutMs,
      onTaskCreated,
      onPlatformTaskCompleted,
      onDownloadValidated,
      signal
    })
  }

  async resumeReport({
    config,
    taskId,
    taskListStartTime,
    taskListEndTime,
    outputDir,
    fileStem,
    pollIntervalMs = 15_000,
    pollTimeoutMs = 30 * 60_000,
    onTaskCreated,
    onPlatformTaskCompleted,
    onDownloadValidated,
    signal
  } = {}) {
    const reportConfig = buildReportPayload(config)
    if (taskId === undefined || taskId === null || String(taskId) === '')
      throw new TypeError('taskId is required for resume.')
    for (const callback of [onTaskCreated, onPlatformTaskCompleted, onDownloadValidated]) {
      if (callback !== undefined && typeof callback !== 'function')
        throw new TypeError('Invalid report lifecycle callback.')
    }
    const created = {
      taskId: String(taskId),
      rptType: reportConfig.rptType,
      excelName: reportConfig.excelName
    }
    try {
      await onTaskCreated?.({
        taskId: created.taskId,
        rptType: created.rptType,
        excelName: created.excelName
      })
      cancellationPoint(signal)
      const platformTask = await this.pollTask({
        taskId: created.taskId,
        taskListStartTime,
        taskListEndTime,
        intervalMs: pollIntervalMs,
        timeoutMs: pollTimeoutMs,
        signal
      })
      await onPlatformTaskCompleted?.({
        taskId: created.taskId,
        platformTask
      })
      cancellationPoint(signal)
      const downloadUrl = await this.getDownloadUrl({ taskId: created.taskId })
      cancellationPoint(signal)
      const file = await this.downloadAndValidate({
        downloadUrl,
        outputDir,
        fileStem: fileStem ?? reportConfig.excelName + '-' + created.taskId,
        expectedStartDate: reportConfig.startTime,
        expectedEndDate: reportConfig.endTime
      })
      await onDownloadValidated?.({
        taskId: created.taskId,
        platformTask,
        file
      })
      return {
        taskId: created.taskId,
        rptType: created.rptType,
        platformStatus: String(platformTask.status ?? 'UNKNOWN').toUpperCase(),
        excelName: created.excelName,
        file
      }
    } catch (error) {
      if (error && typeof error === 'object') error.taskId = created.taskId
      throw error
    }
  }

  async #fetchDownload(downloadUrl, maxRedirects = 5) {
    let current = assertSafeDownloadUrl(downloadUrl)
    for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
      let response
      try {
        response = await this.fetchImpl(current, {
          method: 'GET',
          redirect: 'manual',
          signal: timeoutSignal(this.timeoutMs),
          headers: { accept: 'application/zip, application/octet-stream, */*' }
        })
      } catch {
        throw new AlimamaApiError('The signed report download request failed.', {
          code: 'DOWNLOAD_NETWORK_ERROR'
        })
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        if (!location || redirectCount === maxRedirects) {
          throw new AlimamaApiError('The signed report download returned an invalid redirect.', {
            code: 'DOWNLOAD_REDIRECT_ERROR',
            status: response.status
          })
        }
        await response.body?.cancel().catch(() => {})
        current = assertSafeDownloadUrl(new URL(location, current).href)
        continue
      }
      if (!response.ok || !response.body) {
        throw new AlimamaApiError('The signed report download returned an unsuccessful response.', {
          code: 'DOWNLOAD_HTTP_ERROR',
          status: response.status
        })
      }
      return response
    }
    throw new AlimamaApiError('The signed report download exceeded the redirect limit.', {
      code: 'DOWNLOAD_REDIRECT_LIMIT'
    })
  }

  async downloadAndValidate({
    downloadUrl,
    outputDir,
    fileStem,
    expectedStartDate,
    expectedEndDate
  } = {}) {
    const safeStem = safeFileStem(fileStem)
    if (typeof outputDir !== 'string' || !outputDir) throw new TypeError('outputDir is required.')
    const safeUrl = assertSafeDownloadUrl(downloadUrl)
    await mkdir(outputDir, { recursive: true })
    const csvPath = path.resolve(outputDir, safeStem + '.csv')
    const csvPart = csvPath + '.part'
    await Promise.all([ensurePathDoesNotExist(csvPath), ensurePathDoesNotExist(csvPart)])

    let bytes = 0
    let csvCommitted = false

    try {
      const response = await this.#fetchDownload(safeUrl.href)
      const chunks = []
      for await (const chunk of response.body) {
        bytes += chunk.length
        if (bytes > this.maxDownloadBytes)
          throw new Error('Downloaded report exceeds the configured size limit.')
        chunks.push(Buffer.from(chunk))
      }
      if (bytes < 22) throw new Error('Downloaded ZIP file is empty or truncated.')
      const zipBuffer = Buffer.concat(chunks, bytes)
      const validation = validateZipCsv(zipBuffer, {
        maxEntryBytes: this.maxDownloadBytes
      })
      if (expectedStartDate !== undefined || expectedEndDate !== undefined) {
        assertDateRange(expectedStartDate, expectedEndDate)
        if (
          validation.dateMin !== null &&
          (validation.dateMin < expectedStartDate || validation.dateMax > expectedEndDate)
        ) {
          throw new Error('CSV dates fall outside the requested report date range.')
        }
      }
      await writeFile(csvPart, validation.csvBuffer, { flag: 'wx' })
      await rename(csvPart, csvPath)
      csvCommitted = true

      return {
        csvPath,
        csvBytes: validation.csvBytes,
        csvSha256: createHash('sha256').update(validation.csvBuffer).digest('hex'),
        csvName: validation.csvName,
        encoding: validation.encoding,
        rows: validation.dataRows,
        columns: validation.columns,
        dateMin: validation.dateMin,
        dateMax: validation.dateMax,
        archiveEntryCount: validation.archiveEntries.length
      }
    } catch (error) {
      await Promise.all([
        rm(csvPart, { force: true }).catch(() => {}),
        ...(csvCommitted ? [rm(csvPath, { force: true }).catch(() => {})] : [])
      ])
      if (error instanceof AlimamaApiError) throw error
      throw new AlimamaApiError('The report download or ZIP/CSV validation failed.', {
        code: 'FILE_VALIDATION_FAILED'
      })
    }
  }
}
