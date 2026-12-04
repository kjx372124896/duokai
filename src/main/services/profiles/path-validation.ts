import { existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { getDatabase } from '../../database/database'

function normalized(value: string): string {
  const resolved = path.resolve(value)
  const root = path.parse(resolved).root
  return (resolved.length > root.length ? resolved.replace(/[\\/]+$/, '') : root).toLowerCase()
}

export function isPathInside(parentPath: string, childPath: string): boolean {
  const parent = normalized(parentPath)
  const child = normalized(childPath)
  if (parent === child) return true
  const relative = path.relative(parent, child)
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
  )
}

export function findProfilePathConflict(
  candidatePath: string,
  excludeStoreId?: string
): string | undefined {
  if (!path.isAbsolute(candidatePath)) throw new Error('Profile 目录必须是绝对路径。')
  const candidate = path.resolve(candidatePath)
  const rows = getDatabase()
    .prepare('SELECT id, store_name, profile_path FROM stores WHERE id != ?')
    .all(excludeStoreId ?? '') as Array<{ id: string; store_name: string; profile_path: string }>
  for (const row of rows) {
    const existing = path.resolve(row.profile_path)
    if (isPathInside(existing, candidate) || isPathInside(candidate, existing)) {
      return row.store_name
    }
  }
  return undefined
}

export function assertProfilePathAvailable(candidatePath: string, excludeStoreId?: string): void {
  const conflict = findProfilePathConflict(candidatePath, excludeStoreId)
  if (conflict !== undefined)
    throw new Error('该目录与店铺「' + conflict + '」的 Profile 目录重叠，请选择完全独立的目录。')
}

export function assertDirectoryEmptyOrMissing(directoryPath: string): boolean {
  if (!existsSync(directoryPath)) return false
  if (!statSync(directoryPath).isDirectory()) throw new Error('所选路径已存在，但不是文件夹。')
  if (readdirSync(directoryPath).length > 0) {
    throw new Error('自定义目录不是空文件夹。为避免覆盖现有数据，暂不自动复用；请选择空文件夹。')
  }
  return true
}
