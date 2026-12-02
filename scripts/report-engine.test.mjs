import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildReportPayload } from '../src/main/services/reports/engine/report-config.mjs'
import { AlimamaReportClient } from '../src/main/services/reports/engine/alimama-report-client.mjs'
import { reportFileName } from '../src/main/services/reports/report-files.mjs'
import { reportFileName as serverReportFileName } from '../server/src/files.mjs'
import {
  buildReportSchemaDefinition,
  mapReportRow
} from '../server/src/report-core/report-data.mjs'
import {
  buildReportSchemaDefinition as clientSchema,
  mapReportRow as clientRow
} from '../src/main/services/reports/engine/report-data.mjs'

// Captured from the all-metrics export dialog on 2026-12-02, without credentials.
const observed = {
  excelName: '全站费比接口验证_20261202',
  pageSize: 20,
  offset: 0,
  havingList: [],
  endTime: '2026-12-01',
  activityType: 'customActivity',
  effectEqual: 15,
  startTime: '2026-11-25',
  splitType: 'day',
  unifyType: 'real_whole_site',
  dataFlowId: '10786',
  queryFieldIn: [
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
  ],
  vsType: 'week',
  vsTime: '2026-12-01',
  searchValue: '',
  searchKey: 'strategyCampaignIdOrName',
  queryDomains: ['promotion', 'date'],
  bizCode: 'onebpSite',
  fieldType: 'all',
  rptType: 'site_cost_ratio',
  parentAdcName: 'report_frame_site_cost_ratio',
  byPage: false,
  fromRealTime: false,
  source: 'async_dowdload'
}
const config = {
  reportType: 'site_cost_ratio',
  startDate: '2026-11-25',
  endDate: '2026-12-01',
  excelName: observed.excelName
}

test('report values use Chinese headers and preserve duplicate, blank and special header values', () => {
  const headers = ['日期', '花费', '花费', '', '花费（2）', '__proto__', '名称"含引号']
  const schema = buildReportSchemaDefinition('product', headers)
  const values = ['2026-12-01', '12.30', '0', '空表头值', '重复表头值', '特殊键值', '原始值']
  const expected = {
    日期: '2026-12-01',
    花费: '12.30',
    '花费（2）': '0',
    未命名列4: '空表头值',
    '花费（2）（2）': '重复表头值',
    ['__proto__']: '特殊键值',
    '名称"含引号': '原始值'
  }
  assert.deepEqual(mapReportRow(schema, values), expected)
  assert.deepEqual(clientRow(clientSchema('product', headers), values), expected)
})

test('site cost ratio payload matches the actual all-metrics export request', () => {
  assert.deepEqual(buildReportPayload(config), observed)
  assert.throws(() => buildReportPayload({ ...config, unifyType: 'zhai' }), /unifyType/)
  assert.throws(() => buildReportPayload({ ...config, reportType: 'toString' }), /reportType/)
  for (const type of ['product', 'content']) {
    const payload = buildReportPayload({ ...config, reportType: type })
    assert.equal(payload.bizCode, 'universalBP')
    assert.equal(payload.unifyType, 'zhai')
    assert.deepEqual(payload.queryDomains, ['promotion', 'campaign', 'date'])
    assert.equal(payload.from, 'pcBaseReport')
    assert.equal(payload.needCountAccelerate, type === 'product')
    assert.equal(payload.dataFlowId, undefined)
  }
})

test('site export uses onebpSite when creating and universalBP for shared task APIs', async () => {
  const calls = []
  const client = new AlimamaReportClient({
    session: {
      csrfId: 'test-csrf',
      loginPointId: 'test-point',
      cookieJar: { getCookieString: async () => 'test=session' }
    },
    allowTaskCreation: true,
    fetchImpl: async (url, options) => {
      calls.push({ url: new URL(url), ...options })
      const data = String(url).includes('createDownLoadTask')
        ? { taskId: 123 }
        : String(url).includes('findPage')
          ? { list: [{ id: 123, status: 'SUCCESS' }], count: 1 }
          : { result: { downloadUrl: 'https://download.alicdn.com/report.zip' } }
      return Response.json({ info: { ok: true }, data })
    }
  })
  const created = await client.createReportTask({ config, confirmCreate: true })
  assert.equal(created.taskId, '123')
  assert.equal(calls[0].url.searchParams.get('bizCode'), 'onebpSite')
  const body = JSON.parse(calls[0].body)
  delete body.csrfId
  delete body.loginPointId
  assert.deepEqual(body, observed)
  assert.match(calls[0].headers.referer, /site-cost-ratio/)
  await client.pollTask({
    taskId: 123,
    taskListStartTime: '2026-12-02',
    taskListEndTime: '2026-12-02'
  })
  await client.getDownloadUrl({ taskId: 123 })
  for (const call of calls.slice(1))
    assert.equal(call.url.searchParams.get('bizCode'), 'universalBP')
})

test('client and server give the new report a distinct filename', () => {
  const names = ['product', 'content', 'site_cost_ratio'].map((type) => {
    const name = reportFileName('测试店铺', '2026-11-26', type)
    assert.equal(serverReportFileName('测试店铺', '2026-11-26', type), name)
    return name
  })
  assert.equal(new Set(names).size, 3)
  assert.equal(names[2], '测试店铺_2026-11-26_全站费比模式报表.csv')
})

test('range filenames include both dates and remain identical on client and server', () => {
  for (const type of ['product', 'content', 'site_cost_ratio']) {
    const name = reportFileName('测试店铺', '2026-11-25', type, '2026-12-01')
    assert.match(name, /2026-11-25_至_2026-12-01/)
    assert.equal(serverReportFileName('测试店铺', '2026-11-25', type, '2026-12-01'), name)
    assert.throws(() => reportFileName('测试店铺', '2026-12-01', type, '2026-11-25'))
  }
})
