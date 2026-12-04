import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { readDesktopConfigStore } from '../src/main/services/desktop-config-store.mjs'
import { DEFAULT_SERVER_URL } from '../src/shared/client-config.mjs'

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'shop-config-'))
  const configDirectory = path.join(root, 'installation')
  mkdirSync(configDirectory)
  const options = { isPackaged: true, configDirectory, userDataDirectory: root, environment: {} }
  const savedFile = path.join(root, 'client-config.json')
  return { options, savedFile }
}

test('packaged clients migrate cached development endpoints to the production default', () => {
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    const { options, savedFile } = fixture()
    writeFileSync(
      savedFile,
      JSON.stringify({
        SERVER_URL: `http://${host}:8788`,
        UPDATE_URL: `http://${host}:8788/updates/`
      })
    )
    const config = readDesktopConfigStore(options)
    assert.equal(config.SERVER_URL, DEFAULT_SERVER_URL)
    assert.equal(config.UPDATE_URL, undefined)
    assert.deepEqual(JSON.parse(readFileSync(savedFile, 'utf8')), {
      SERVER_URL: DEFAULT_SERVER_URL
    })
  }
})

test('development runs cannot modify production endpoints even when user data is shared', () => {
  const { options, savedFile } = fixture()
  const production = {
    SERVER_URL: 'https://shops.example.com',
    UPDATE_URL: 'https://cdn.example.com/updates/'
  }
  writeFileSync(savedFile, JSON.stringify(production))
  writeFileSync(path.join(options.configDirectory, '.env'), 'SERVER_URL=http://127.0.0.1:8788\n')
  assert.equal(
    readDesktopConfigStore({ ...options, isPackaged: false }).SERVER_URL,
    'http://127.0.0.1:8788'
  )
  assert.deepEqual(JSON.parse(readFileSync(savedFile, 'utf8')), production)
  assert.equal(
    JSON.parse(
      readFileSync(path.join(options.userDataDirectory, 'client-config.development.json'), 'utf8')
    ).SERVER_URL,
    'http://127.0.0.1:8788'
  )
  assert.deepEqual(
    readDesktopConfigStore({ ...options, configDirectory: options.userDataDirectory }),
    production
  )
})

test('fresh installed clients ignore development caches and retain only public endpoint settings', () => {
  const { options, savedFile } = fixture()
  writeFileSync(
    path.join(options.userDataDirectory, 'client-config.development.json'),
    JSON.stringify({ SERVER_URL: 'http://127.0.0.1:8788' })
  )
  const config = readDesktopConfigStore({
    ...options,
    environment: { PRIVATE_TEST_VALUE: 'not-an-endpoint' }
  })
  assert.equal(config.SERVER_URL, DEFAULT_SERVER_URL)
  assert.deepEqual(JSON.parse(readFileSync(savedFile, 'utf8')), { SERVER_URL: DEFAULT_SERVER_URL })
})

test('explicit local overrides work for diagnostics and expire when the override is removed', () => {
  const { options, savedFile } = fixture()
  const explicit = {
    SERVER_URL: 'http://127.0.0.1:8788',
    UPDATE_URL: 'http://127.0.0.1:8788/updates/'
  }
  assert.deepEqual(readDesktopConfigStore({ ...options, environment: explicit }), explicit)
  assert.deepEqual(JSON.parse(readFileSync(savedFile, 'utf8')), explicit)
  assert.equal(readDesktopConfigStore(options).SERVER_URL, DEFAULT_SERVER_URL)
})
