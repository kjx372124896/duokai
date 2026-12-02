import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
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

export function checkpointDirectory(reportRoot) {
  return path.join(path.dirname(reportRoot), 'report-checkpoints')
}

function inside(root, filePath) {
  const relative = path.relative(root, filePath)
  return (
    relative !== '' &&
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep)
  )
}

export async function readReportCsv(artifact, reportRoot) {
  const filePath = await realpath(artifact.csvPath)
  const root = await realpath(reportRoot)
  const pendingRoot = path.resolve(checkpointDirectory(root))
  if (!inside(root, filePath) && !inside(pendingRoot, filePath))
    throw new Error('Invalid artifact path')
  const bytes = await readFile(filePath)
  const hash = createHash('sha256').update(bytes).digest('hex')
  if (hash !== artifact.csvSha256)
    throw Object.assign(new Error('CSV file hash mismatch'), { code: 'ARTIFACT_HASH_MISMATCH' })
  return bytes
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

export async function cleanupReportArtifact(artifact, reportRoot, publishedPath) {
  const root = await realpath(reportRoot)
  const pendingRoot = path.resolve(checkpointDirectory(root))
  for (const [candidate, expectedHash] of [
    [artifact.csvPath, artifact.csvSha256],
    [artifact.zipPath, artifact.sha256]
  ]) {
    if (!candidate || !expectedHash) continue
    let filePath
    try {
      filePath = await realpath(candidate)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    if (path.resolve(filePath) === path.resolve(publishedPath)) continue
    if (!inside(root, filePath) && !inside(pendingRoot, filePath))
      throw new Error('Invalid artifact cleanup path')
    const bytes = await readFile(filePath)
    if (createHash('sha256').update(bytes).digest('hex') !== expectedHash) continue
    await unlink(filePath)
    let directory = path.dirname(filePath)
    while (inside(root, directory) || inside(pendingRoot, directory)) {
      try {
        await rmdir(directory)
      } catch (error) {
        if (['ENOTEMPTY', 'ENOENT', 'EEXIST'].includes(error.code)) break
        throw error
      }
      directory = path.dirname(directory)
    }
  }
}
