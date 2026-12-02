import { randomUUID } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export function safeStoreName(name) {
  return (
    String(name)
      .trim()
      .replace(/[<>:"/\\|?*\p{Cc}]/gu, '_')
      .replace(/[. ]+$/g, '')
      .slice(0, 100) || '店铺'
  )
}

export function reportStoreNames(shops) {
  const counts = new Map()
  for (const shop of shops) {
    const key = safeStoreName(shop.storeName).toLowerCase()
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  const names = new Map()
  const used = new Set()
  for (const shop of shops) {
    const base = safeStoreName(shop.storeName)
    let name = counts.get(base.toLowerCase()) > 1 ? base.slice(0, 60) + '_' + shop.storeId : base
    let suffix = 0
    while (used.has(name.toLowerCase()))
      name = base.slice(0, 55) + '_' + shop.storeId + '_' + ++suffix
    used.add(name.toLowerCase())
    names.set(shop.storeId, name)
  }
  return names
}

export function reportFileName(storeName, reportDate, reportType, endDate = reportDate) {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(reportDate) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(endDate) ||
    reportDate > endDate ||
    !['product', 'content', 'site_cost_ratio'].includes(reportType)
  )
    throw new Error('Invalid report file identity')
  return (
    safeStoreName(storeName) +
    '_' +
    reportDate +
    (endDate === reportDate ? '' : '_至_' + endDate) +
    '_' +
    { product: '商品报表', content: '内容报表', site_cost_ratio: '全站费比模式报表' }[reportType] +
    '.csv'
  )
}

export async function publishReportCsv(reportRoot, fileName, bytes) {
  if (path.basename(fileName) !== fileName || !fileName.endsWith('.csv'))
    throw new Error('Invalid CSV file name')
  await mkdir(reportRoot, { recursive: true })
  const temporary = path.join(reportRoot, '.' + randomUUID() + '.tmp')
  const destination = path.join(reportRoot, fileName)
  try {
    await writeFile(temporary, bytes, { flag: 'wx' })
    await rename(temporary, destination)
    return destination
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
}
