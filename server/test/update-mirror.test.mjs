import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse, stringify } from 'yaml'
import { createReleaseMirror } from '../src/update-mirror.mjs'

async function fixture(t, options = {}) {
  const storageRoot =
    options.storageRoot || (await mkdtemp(path.join(os.tmpdir(), 'shop-update-test-')))
  const installer = Buffer.from('MZ fixture installer payload, not executable')
  const name = 'shop-multi-open-0.4.0-setup.exe'
  const sha512 = createHash('sha512').update(installer).digest('base64')
  const info = {
    version: '0.4.0',
    files: [{ url: name, size: installer.length, sha512 }],
    path: name,
    sha512
  }
  const calls = []
  const fetchImpl = async (url, request) => {
    calls.push({ url: String(url), headers: request.headers })
    if (options.offline) throw new Error('Offline')
    if (String(url).startsWith('https://api.github.com/')) {
      if (options.noRelease) return new Response('', { status: 404 })
      return Response.json({
        tag_name: 'v0.4.0',
        draft: !!options.draft,
        prerelease: false,
        assets: [
          { name, size: installer.length },
          { name: 'latest.yml' },
          { name: name + '.blockmap' }
        ]
      })
    }
    if (String(url).endsWith('/latest.yml')) return new Response(stringify(options.info || info))
    if (String(url).endsWith('.blockmap')) return new Response(Buffer.from('blockmap'))
    if (String(url).endsWith('/' + name))
      return new Response(options.corrupt ? Buffer.alloc(installer.length) : installer)
    throw new Error('Unexpected URL')
  }
  const mirror = createReleaseMirror({
    storageRoot,
    fetchImpl,
    token: 'server-only-secret',
    ...options.mirror
  })
  const server = createServer(async (request, response) => {
    try {
      if (
        !(await mirror.handle(request, response, new URL(request.url, 'http://local').pathname))
      ) {
        response.writeHead(404)
        response.end()
      }
    } catch (error) {
      if (!response.headersSent) {
        response.writeHead(error.status || 500)
        response.end(error.code)
      } else response.destroy()
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  return {
    base: 'http://127.0.0.1:' + server.address().port,
    mirror,
    installer,
    name,
    sha512,
    calls,
    storageRoot
  }
}
test('rewrites only the owned release URLs and serves one shared verified cache', async (t) => {
  const f = await fixture(t)
  const manifests = await Promise.all(
    Array.from({ length: 5 }, () => fetch(f.base + '/updates/latest.yml').then((r) => r.text()))
  )
  const manifest = parse(manifests[0])
  assert.equal(manifest.files[0].url, 'v0.4.0/' + f.name)
  assert.equal(manifest.path, manifest.files[0].url)
  assert.equal(manifest.files[0].sha512, f.sha512)
  const files = await Promise.all(
    Array.from({ length: 4 }, () =>
      fetch(f.base + '/updates/' + manifest.path).then((r) => r.arrayBuffer())
    )
  )
  files.forEach((bytes) => assert.deepEqual(Buffer.from(bytes), f.installer))
  assert.equal(f.calls.filter((c) => c.url.startsWith('https://api.github.com/')).length, 1)
  assert.equal(f.calls.filter((c) => c.url.endsWith('/' + f.name)).length, 1)
  assert.ok(
    f.calls
      .filter((c) => !c.url.startsWith('https://api.github.com/'))
      .every((c) => !c.headers.authorization)
  )
})
test('supports range requests, suffix ranges, HEAD and blockmaps for differential downloads', async (t) => {
  const f = await fixture(t)
  await fetch(f.base + '/updates/latest.yml').then((r) => r.text())
  const url = f.base + '/updates/v0.4.0/' + f.name
  const range = await fetch(url, { headers: { range: 'bytes=3-9' } })
  assert.equal(range.status, 206)
  assert.equal(range.headers.get('content-range'), `bytes 3-9/${f.installer.length}`)
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), f.installer.subarray(3, 10))
  const suffix = await fetch(url, { headers: { range: 'bytes=-4' } })
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), f.installer.subarray(-4))
  const head = await fetch(url, { method: 'HEAD' })
  assert.equal(head.headers.get('content-length'), String(f.installer.length))
  assert.equal((await head.arrayBuffer()).byteLength, 0)
  for (const value of ['bytes=9999-', 'bytes=-0', 'bytes=9-3', 'bytes=1-2,4-5']) {
    const response = await fetch(url, { headers: { range: value } })
    assert.equal(response.status, 416)
    await response.text()
  }
  assert.equal(await fetch(url + '.blockmap').then((r) => r.text()), 'blockmap')
})
test('survives a restart without GitHub and detects cache corruption on disk', async (t) => {
  const first = await fixture(t)
  await first.mirror.warm()
  const offline = await fixture(t, { storageRoot: first.storageRoot, offline: true })
  assert.equal((await fetch(offline.base + '/updates/latest.yml')).status, 200)
  const url = '/updates/v0.4.0/' + first.name
  assert.deepEqual(
    Buffer.from(await fetch(offline.base + url).then((r) => r.arrayBuffer())),
    first.installer
  )
  assert.equal(offline.calls.length, 0)
  const file = path.join(first.storageRoot, 'update-cache', 'v0.4.0--' + first.name)
  await writeFile(file, Buffer.alloc(first.installer.length))
  const restarted = await fixture(t, { storageRoot: first.storageRoot })
  assert.deepEqual(
    Buffer.from(await fetch(restarted.base + url).then((r) => r.arrayBuffer())),
    first.installer
  )
  assert.deepEqual(await readFile(file), first.installer)
})
test('refuses corrupted packages and never caches or serves them as an installer', async (t) => {
  const f = await fixture(t, { corrupt: true })
  const response = await fetch(f.base + '/updates/v0.4.0/' + f.name)
  assert.equal(response.status, 503)
  assert.equal(await response.text(), 'UPDATE_CHECKSUM_MISMATCH')
})
test('rejects untrusted manifest URLs, drafts, traversal and arbitrary proxy targets', async (t) => {
  for (const options of [
    { draft: true },
    {
      info: {
        version: '0.4.0',
        files: [{ url: 'https://evil.invalid/installer.exe', size: 42, sha512: '' }]
      }
    }
  ]) {
    const f = await fixture(t, options)
    const response = await fetch(f.base + '/updates/latest.yml')
    assert.equal(response.status, 503)
    await response.text()
    assert.ok(
      f.calls.every(
        (c) =>
          c.url.startsWith('https://api.github.com/repos/kjx372124896/duokai/') ||
          c.url.startsWith('https://github.com/kjx372124896/duokai/releases/download/')
      )
    )
  }
  const f = await fixture(t)
  for (const route of [
    '/updates/v0.4.0/other.exe',
    '/updates/https://evil.invalid/file',
    '/updates/v0.4.0/shop-multi-open-0.3.0-setup.exe'
  ]) {
    const response = await fetch(f.base + route)
    assert.equal(response.status, 404)
    await response.text()
  }
  assert.equal(f.calls.length, 0)
})
test('keeps metadata failures bounded and serves cached metadata during a short outage', async (t) => {
  const missing = await fixture(t, { noRelease: true })
  for (let i = 0; i < 4; i++)
    await fetch(missing.base + '/updates/latest.yml').then((r) => r.text())
  assert.equal(missing.calls.length, 1)
  let clock = Date.now()
  const f = await fixture(t, { mirror: { now: () => clock } })
  await f.mirror.warm()
  clock += 11 * 60 * 1000
  const offline = await fixture(t, {
    storageRoot: f.storageRoot,
    offline: true,
    mirror: { now: () => clock }
  })
  const response = await fetch(offline.base + '/updates/latest.yml')
  assert.equal(response.status, 200)
  assert.equal(parse(await response.text()).version, '0.4.0')
})
