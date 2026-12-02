import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parse, stringify } from 'yaml'

const repository = 'kjx372124896/duokai'
const stableTag = /^v\d+\.\d+\.\d+$/
const maxInstallerBytes = 512 * 1024 * 1024
const failure = (code, status = 503) => Object.assign(new Error(code), { code, status })

function assetUrl(tag, name) {
  return `https://github.com/${repository}/releases/download/${tag}/${encodeURIComponent(name)}`
}
async function limitedText(response, limit) {
  let bytes = 0
  const chunks = []
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > limit) throw failure('UPDATE_METADATA_TOO_LARGE')
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function createReleaseMirror({
  storageRoot,
  fetchImpl = fetch,
  now = Date.now,
  ttlMs = 10 * 60 * 1000,
  token = ''
}) {
  const directory = path.join(storageRoot, 'update-cache')
  const releases = new Map()
  const pending = new Map()
  const verified = new Map()
  let latest
  let retryAfter = 0
  let diskLoaded = false

  async function once(key, action) {
    if (pending.has(key)) return pending.get(key)
    const promise = action()
    pending.set(key, promise)
    try {
      return await promise
    } finally {
      pending.delete(key)
    }
  }
  async function upstream(url, api = false) {
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(api ? 15000 : 10 * 60 * 1000),
      headers: {
        'user-agent': 'shop-multi-open-release-mirror',
        accept: api ? 'application/vnd.github+json' : 'application/octet-stream',
        ...(api && token ? { authorization: 'Bearer ' + token } : {})
      }
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw failure('UPDATE_UPSTREAM_UNAVAILABLE', response.status === 404 ? 404 : 503)
    }
    return response
  }
  function validDescriptor(value) {
    if (!value || !stableTag.test(value.tag) || value.info?.version !== value.tag.slice(1))
      return false
    const name = `shop-multi-open-${value.info.version}-setup.exe`
    const file = value.info.files?.[0]
    return (
      value.name === name &&
      value.info.files.length === 1 &&
      file.url === `${value.tag}/${name}` &&
      /^[A-Za-z0-9+/]{86}==$/.test(file.sha512 || '') &&
      Number.isSafeInteger(file.size) &&
      file.size > 0 &&
      file.size <= maxInstallerBytes
    )
  }
  async function saveJson(name, value) {
    await mkdir(directory, { recursive: true })
    const temporary = path.join(directory, randomUUID() + '.part')
    try {
      await writeFile(temporary, JSON.stringify(value), { flag: 'wx' })
      await rename(temporary, path.join(directory, name))
    } finally {
      await unlink(temporary).catch(() => {})
    }
  }
  async function readDescriptor(name) {
    try {
      const value = JSON.parse(await readFile(path.join(directory, name), 'utf8'))
      return validDescriptor(value) ? value : null
    } catch {
      return null
    }
  }
  async function fetchDescriptor(tag) {
    const apiUrl =
      `https://api.github.com/repos/${repository}/releases/` + (tag ? `tags/${tag}` : 'latest')
    const release = JSON.parse(await limitedText(await upstream(apiUrl, true), 1024 * 1024))
    if (
      release.draft ||
      release.prerelease ||
      !stableTag.test(release.tag_name || '') ||
      (tag && release.tag_name !== tag)
    )
      throw failure('UPDATE_RELEASE_INVALID')
    const assets = release.assets
    if (!Array.isArray(assets)) throw failure('UPDATE_RELEASE_INVALID')
    const currentTag = release.tag_name
    const version = currentTag.slice(1)
    const name = `shop-multi-open-${version}-setup.exe`
    const installer = assets.find((asset) => asset.name === name)
    if (
      !installer ||
      !Number.isSafeInteger(installer.size) ||
      installer.size <= 0 ||
      installer.size > maxInstallerBytes ||
      !assets.some((asset) => asset.name === 'latest.yml')
    )
      throw failure('UPDATE_RELEASE_INCOMPLETE')
    const manifest = parse(
      await limitedText(await upstream(assetUrl(currentTag, 'latest.yml')), 256 * 1024),
      { maxAliasCount: 0, uniqueKeys: true }
    )
    if (
      manifest?.version !== version ||
      manifest.packages ||
      manifest.files?.length !== 1 ||
      manifest.files[0].url !== name ||
      manifest.files[0].size !== installer.size ||
      (manifest.path && manifest.path !== name)
    )
      throw failure('UPDATE_MANIFEST_INVALID')
    const info = {
      ...manifest,
      path: `${currentTag}/${name}`,
      files: [{ ...manifest.files[0], url: `${currentTag}/${name}` }]
    }
    const descriptor = {
      tag: currentTag,
      name,
      info,
      fetchedAt: now(),
      blockmap: assets.some((asset) => asset.name === name + '.blockmap')
    }
    if (!validDescriptor(descriptor)) throw failure('UPDATE_MANIFEST_INVALID')
    // Tags are immutable for the mirror, so in-flight clients keep the same checksum.
    const existing = releases.get(currentTag) || (await readDescriptor(currentTag + '.json'))
    if (existing && JSON.stringify(existing.info) !== JSON.stringify(descriptor.info))
      throw failure('UPDATE_RELEASE_CHANGED')
    releases.set(currentTag, descriptor)
    await saveJson(currentTag + '.json', descriptor)
    return descriptor
  }
  async function getLatest() {
    if (!diskLoaded) {
      latest = await readDescriptor('latest.json')
      diskLoaded = true
    }
    if (latest && now() - latest.fetchedAt < ttlMs) return latest
    if (now() < retryAfter) {
      if (latest && now() - latest.fetchedAt < 24 * 60 * 60 * 1000) return latest
      throw failure('UPDATE_UPSTREAM_UNAVAILABLE')
    }
    return once('latest', async () => {
      try {
        latest = await fetchDescriptor()
        await saveJson('latest.json', latest)
        return latest
      } catch (error) {
        retryAfter = now() + 60000
        if (latest && now() - latest.fetchedAt < 24 * 60 * 60 * 1000) return latest
        throw error
      }
    })
  }
  async function getRelease(tag) {
    if (releases.has(tag)) return releases.get(tag)
    return once('release:' + tag, async () => {
      const value = (await readDescriptor(tag + '.json')) || (await fetchDescriptor(tag))
      releases.set(tag, value)
      return value
    })
  }
  async function digest(file) {
    const hash = createHash('sha512')
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    return hash.digest('base64')
  }
  async function cacheValid(file, descriptor) {
    try {
      const info = await stat(file)
      if (info.size !== descriptor.info.files[0].size) return false
      const fingerprint = `${info.size}:${info.mtimeMs}`
      if (verified.get(file) !== fingerprint) {
        if ((await digest(file)) !== descriptor.info.files[0].sha512) return false
        verified.set(file, fingerprint)
      }
      return true
    } catch {
      return false
    }
  }
  async function cleanCache(keepTag) {
    const names = await readdir(directory)
    const installers = (
      await Promise.all(
        names
          .filter((name) => /^v\d+\.\d+\.\d+--shop-multi-open-\d+\.\d+\.\d+-setup\.exe$/.test(name))
          .map(async (name) => ({
            name,
            modified: (await stat(path.join(directory, name))).mtimeMs
          }))
      )
    ).sort((a, b) => b.modified - a.modified)
    for (const item of installers.slice(3)) {
      if (item.name.startsWith(keepTag + '--')) continue
      const file = path.join(directory, item.name)
      if (pending.has('file:' + file)) continue
      await unlink(file).catch(() => {})
      verified.delete(file)
    }
  }
  async function ensureAsset(descriptor, blockmap = false) {
    const name = descriptor.name + (blockmap ? '.blockmap' : '')
    if (blockmap && !descriptor.blockmap) throw failure('UPDATE_ASSET_NOT_FOUND', 404)
    const file = path.join(directory, descriptor.tag + '--' + name)
    return once('file:' + file, async () => {
      if (!blockmap && (await cacheValid(file, descriptor))) return file
      if (blockmap) {
        try {
          const info = await stat(file)
          if (info.size > 0 && info.size < 8 * 1024 * 1024) return file
        } catch {
          /* A missing blockmap is fetched below. */
        }
      }
      await mkdir(directory, { recursive: true })
      const temporary = path.join(directory, randomUUID() + '.part')
      try {
        const response = await upstream(assetUrl(descriptor.tag, name))
        const hash = createHash('sha512')
        let bytes = 0
        const maximum = blockmap ? 8 * 1024 * 1024 : descriptor.info.files[0].size
        const meter = new Transform({
          transform(chunk, _encoding, callback) {
            bytes += chunk.length
            if (bytes > maximum) return callback(failure('UPDATE_ASSET_TOO_LARGE'))
            hash.update(chunk)
            callback(null, chunk)
          }
        })
        const { createWriteStream } = await import('node:fs')
        await pipeline(
          Readable.fromWeb(response.body),
          meter,
          createWriteStream(temporary, { flags: 'wx' })
        )
        if (
          !bytes ||
          (!blockmap &&
            (bytes !== maximum || hash.digest('base64') !== descriptor.info.files[0].sha512))
        )
          throw failure('UPDATE_CHECKSUM_MISMATCH')
        await rename(temporary, file)
        if (!blockmap) {
          verified.delete(file)
          await cleanCache(descriptor.tag).catch(() => {})
        }
        return file
      } finally {
        await unlink(temporary).catch(() => {})
      }
    })
  }
  async function warm() {
    try {
      await ensureAsset(await getLatest())
    } catch {
      /* Direct GitHub remains available to clients. */
    }
  }
  async function handle(request, response, pathname) {
    if (!pathname.startsWith('/updates/')) return false
    if (!['GET', 'HEAD'].includes(request.method)) throw failure('METHOD_NOT_ALLOWED', 405)
    if (pathname === '/updates/latest.yml') {
      const descriptor = await getLatest()
      const body = Buffer.from(stringify(descriptor.info))
      response.writeHead(200, {
        'content-type': 'text/yaml; charset=utf-8',
        'cache-control': 'no-cache',
        'content-length': body.length
      })
      response.end(request.method === 'HEAD' ? undefined : body)
      void ensureAsset(descriptor).catch(() => {})
      return true
    }
    const match =
      /^\/updates\/(v\d+\.\d+\.\d+)\/(shop-multi-open-(\d+\.\d+\.\d+)-setup\.exe(?:\.blockmap)?)$/.exec(
        pathname
      )
    if (!match || match[1] !== 'v' + match[3]) throw failure('UPDATE_ASSET_NOT_FOUND', 404)
    const descriptor = await getRelease(match[1])
    const file = await ensureAsset(descriptor, match[2].endsWith('.blockmap'))
    if (response.destroyed) return true
    const { size } = await stat(file)
    let start = 0,
      end = size - 1,
      partial = false
    if (request.headers.range) {
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range)
      if (!range || (!range[1] && !range[2])) {
        response.writeHead(416, { 'content-range': `bytes */${size}` })
        response.end()
        return true
      }
      if (!range[1]) start = Math.max(0, size - Number(range[2]))
      else {
        start = Number(range[1])
        if (range[2]) end = Math.min(Number(range[2]), size - 1)
      }
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start > end ||
        start >= size
      ) {
        response.writeHead(416, { 'content-range': `bytes */${size}` })
        response.end()
        return true
      }
      partial = true
    }
    response.writeHead(partial ? 206 : 200, {
      'content-type': 'application/octet-stream',
      'content-length': end - start + 1,
      'accept-ranges': 'bytes',
      'cache-control': 'public, max-age=31536000, immutable',
      ...(partial ? { 'content-range': `bytes ${start}-${end}/${size}` } : {})
    })
    if (request.method === 'HEAD') response.end()
    else await pipeline(createReadStream(file, { start, end }), response)
    return true
  }
  return { handle, warm }
}
