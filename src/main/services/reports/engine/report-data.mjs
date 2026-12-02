import { createHash } from 'node:crypto'
import { parseCsvBuffer } from './csv-parser.mjs'

function assertReportType(reportType) {
  if (!['product', 'content', 'site_cost_ratio'].includes(reportType))
    throw new TypeError('Unsupported reportType.')
}

export function buildReportSchemaDefinition(reportType, headers) {
  assertReportType(reportType)
  if (!Array.isArray(headers) || headers.length < 2) {
    throw new TypeError('A report schema requires at least two CSV headers.')
  }
  const normalizedHeaders = headers.map((header) => String(header ?? '').trim())
  if (!normalizedHeaders[0]?.includes('日期')) {
    throw new TypeError('The first report column must be a date field.')
  }
  const schemaHash = createHash('sha256').update(JSON.stringify(normalizedHeaders)).digest('hex')
  const usedKeys = new Set()
  const columns = normalizedHeaders.map((sourceHeader, index) => {
    const base = sourceHeader || '未命名列' + (index + 1)
    let columnKey = base
    let suffix = 1
    while (usedKeys.has(columnKey)) columnKey = base + '（' + ++suffix + '）'
    usedKeys.add(columnKey)
    return {
      ordinal: index + 1,
      columnKey,
      sourceHeader,
      dataType: index === 0 ? 'date' : 'text',
      isDate: index === 0
    }
  })
  return {
    reportType,
    schemaHash,
    headerCount: normalizedHeaders.length,
    headers: normalizedHeaders,
    columns
  }
}

export function parseReportDate(value) {
  const text = String(value ?? '').trim()
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(text)
  if (!match) throw new Error('Report row has an invalid date in its first column.')
  const [, year, month, day] = match
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)))
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() + 1 !== Number(month) ||
    date.getUTCDate() !== Number(day)
  ) {
    throw new Error('Report row contains an impossible calendar date.')
  }
  return date.toISOString().slice(0, 10)
}

export function mapReportRow(schema, values) {
  if (values.length !== schema.columns.length) {
    throw new Error('Report row width does not match the registered schema.')
  }
  return Object.fromEntries(
    schema.columns.map((column, index) => [column.columnKey, values[index]])
  )
}

export function analyzeReportCsv(reportType, csvBuffer) {
  const parsed = parseCsvBuffer(csvBuffer)
  const schema = buildReportSchemaDefinition(reportType, parsed.headers)
  const dates = parsed.rows.map((row) => parseReportDate(row[0])).sort()
  return {
    schemaHash: schema.schemaHash,
    columnCount: schema.headerCount,
    rowCount: parsed.rows.length,
    encoding: parsed.encoding,
    dateMin: dates[0] ?? null,
    dateMax: dates.at(-1) ?? null,
    rows: parsed.rows.map((row) => mapReportRow(schema, row))
  }
}
