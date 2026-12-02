export const BIZ_CODE = 'universalBP'

export const REPORT_DEFINITIONS = Object.freeze({
  product: Object.freeze({
    rptType: 'item_promotion',
    label: '商品报表',
    queryFieldIn: Object.freeze([
      'roi',
      'adPv',
      'click',
      'charge',
      'ctr',
      'ecpc',
      'ecpm',
      'alipayDirAmt',
      'alipayIndirAmt',
      'alipayInshopAmt',
      'alipayInshopNum',
      'alipayDirNum',
      'alipayIndirNum',
      'cvr',
      'alipayInshopCost',
      'cartInshopNum',
      'cartRate',
      'naturalPayAmt',
      'orgNaturalPv'
    ]),
    needCountAccelerate: true,
    hiddenFilters: Object.freeze({ subPromotionTypes: Object.freeze(['ITEM']) })
  }),
  content: Object.freeze({
    rptType: 'other_promotion',
    label: '内容报表',
    queryFieldIn: Object.freeze([
      'adPv',
      'click',
      'charge',
      'ctr',
      'ecpc',
      'alipayInshopAmt',
      'alipayInshopNum',
      'cvr',
      'cartInshopNum',
      'itemColInshopNum',
      'shopColDirNum',
      'colNum',
      'itemColInshopCost'
    ]),
    needCountAccelerate: false,
    hiddenFilters: Object.freeze({
      strategySubPromotionTypeNotIn: Object.freeze(['11'])
    })
  }),
  site_cost_ratio: Object.freeze({
    rptType: 'site_cost_ratio',
    label: '全站费比模式报表',
    queryFieldIn: Object.freeze([
      'adPv',
      'click',
      'ctr',
      'cartDirNum',
      'itemColDirNum',
      'itemDirColCart',
      'charge',
      'trPrepayCostRatioNet',
      'alipayPrepayDirAmtNet',
      'prepayInshopAmt'
    ])
  })
})

export const OBSERVED_PAGE_DEFAULTS = Object.freeze({
  splitType: 'day',
  unifyType: 'zhai',
  effectEqual: 15,
  queryDomains: Object.freeze(['promotion', 'campaign', 'date']),
  fieldType: 'all'
})

const SPLIT_TYPES = new Set(['sum', 'day', 'week', 'month', 'calendarmonth'])
const UNIFY_TYPES = new Set(['zhai', 'last_click_by_effect_time'])
const EFFECT_DAYS = new Set([1, 3, 7, 15, 30])
const OPTIONAL_FILTERS = [
  'bizCodeIn',
  'provinceIdIn',
  'itemIds',
  'shortVideoIds',
  'strategyOptimizeTargetIn',
  'strategyCampaignIdIn'
]

function assertDate(value, name) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TypeError(name + ' must use YYYY-MM-DD.')
  }
  const date = new Date(value + 'T00:00:00.000Z')
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new RangeError(name + ' is not a valid calendar date.')
  }
}

function defaultExcelName(reportType, endDate) {
  const definition = REPORT_DEFINITIONS[reportType]
  return definition.label + '_' + endDate.replaceAll('-', '')
}

function validateExcelName(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 32) {
    throw new RangeError('excelName must contain 1 to 32 characters.')
  }
  if (!/^[\p{Script=Han}A-Za-z0-9_]+$/u.test(value)) {
    throw new TypeError('excelName contains unsupported characters.')
  }
  return value
}

export function getTodayInTimeZone(timeZone = 'Asia/Shanghai', now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now)
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return [values.year, values.month, values.day].join('-')
}

export function getYesterdayInTimeZone(timeZone = 'Asia/Shanghai', now = new Date()) {
  const today = getTodayInTimeZone(timeZone, now)
  const date = new Date(today + 'T00:00:00.000Z')
  date.setUTCDate(date.getUTCDate() - 1)
  return date.toISOString().slice(0, 10)
}

export function buildReportPayload({
  reportType,
  startDate,
  endDate = startDate,
  excelName,
  splitType = OBSERVED_PAGE_DEFAULTS.splitType,
  unifyType = reportType === 'site_cost_ratio'
    ? 'real_whole_site'
    : OBSERVED_PAGE_DEFAULTS.unifyType,
  effectEqual = OBSERVED_PAGE_DEFAULTS.effectEqual,
  queryDomains = reportType === 'site_cost_ratio'
    ? ['promotion', 'date']
    : OBSERVED_PAGE_DEFAULTS.queryDomains,
  fieldType = OBSERVED_PAGE_DEFAULTS.fieldType,
  selectedFields,
  filters = {}
} = {}) {
  const definition = REPORT_DEFINITIONS[reportType]
  if (!Object.hasOwn(REPORT_DEFINITIONS, reportType)) throw new TypeError('Unsupported reportType.')
  const isSiteCostRatio = reportType === 'site_cost_ratio'
  assertDate(startDate, 'startDate')
  assertDate(endDate, 'endDate')
  if (startDate > endDate) throw new RangeError('startDate must not be after endDate.')
  if (!SPLIT_TYPES.has(splitType)) throw new TypeError('Unsupported splitType.')
  if (isSiteCostRatio ? unifyType !== 'real_whole_site' : !UNIFY_TYPES.has(unifyType))
    throw new TypeError('Unsupported unifyType.')
  if (!EFFECT_DAYS.has(Number(effectEqual))) throw new TypeError('Unsupported effectEqual.')
  if (!['all', 'selected'].includes(fieldType))
    throw new TypeError('fieldType must be all or selected.')

  if (!Array.isArray(queryDomains) || queryDomains.length === 0) {
    throw new TypeError('queryDomains must be a non-empty array.')
  }
  const domains = [...new Set(queryDomains)]
  for (const required of isSiteCostRatio
    ? ['promotion', 'date']
    : ['promotion', 'campaign', 'date']) {
    if (!domains.includes(required)) domains.push(required)
  }
  if (domains.some((value) => !['promotion', 'campaign', 'date', 'material'].includes(value))) {
    throw new TypeError('queryDomains contains an unsupported value.')
  }

  const metrics = fieldType === 'selected' ? selectedFields : definition.queryFieldIn
  if (
    !Array.isArray(metrics) ||
    metrics.length === 0 ||
    metrics.some((field) => typeof field !== 'string' || !field)
  ) {
    throw new TypeError('selectedFields must be provided when fieldType is selected.')
  }

  const common = {
    excelName: validateExcelName(excelName ?? defaultExcelName(reportType, endDate)),
    pageSize: 20,
    offset: 0,
    havingList: [],
    endTime: endDate,
    effectEqual: Number(effectEqual),
    startTime: startDate,
    splitType,
    unifyType,
    queryFieldIn: [...metrics],
    queryDomains: domains,
    fieldType,
    rptType: definition.rptType,
    byPage: false,
    fromRealTime: false,
    source: 'async_dowdload'
  }
  const payload = isSiteCostRatio
    ? {
        ...common,
        activityType: 'customActivity',
        dataFlowId: '10786',
        vsType: 'week',
        vsTime: endDate,
        searchValue: '',
        searchKey: 'strategyCampaignIdOrName',
        bizCode: 'onebpSite',
        parentAdcName: 'report_frame_site_cost_ratio'
      }
    : {
        ...common,
        bizCode: BIZ_CODE,
        totalTag: true,
        needCountAccelerate: definition.needCountAccelerate,
        byPageWithoutCount: false,
        from: 'pcBaseReport',
        ...structuredClone(definition.hiddenFilters)
      }

  for (const key of OPTIONAL_FILTERS) {
    if (filters[key] === undefined || filters[key] === null) continue
    if (!Array.isArray(filters[key])) throw new TypeError(key + ' must be an array when provided.')
    if (filters[key].length > 0) payload[key] = [...filters[key]]
  }

  return payload
}

export function summarizeReportPayload(payload) {
  return {
    rptType: payload.rptType,
    startTime: payload.startTime,
    endTime: payload.endTime,
    splitType: payload.splitType,
    unifyType: payload.unifyType,
    effectEqual: payload.effectEqual,
    queryDomains: [...payload.queryDomains],
    fieldType: payload.fieldType,
    metricCount: payload.queryFieldIn.length,
    excelName: payload.excelName,
    hasProductFilter: Array.isArray(payload.subPromotionTypes),
    hasContentFilter: Array.isArray(payload.strategySubPromotionTypeNotIn),
    hasBizCodeFilter: Array.isArray(payload.bizCodeIn)
  }
}
