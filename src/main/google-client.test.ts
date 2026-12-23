import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { bundledClientFile, clientLoader, parseDesktopClient } from './google-client'
import { GoogleAccount } from './google-auth'

const bundled = { client_id: 'publisher.apps.googleusercontent.com', client_secret: 'desktop-field' }
const previous = { client_id: 'legacy.apps.googleusercontent.com', client_secret: 'previous-field' }
const json = (installed: typeof bundled) => JSON.stringify({ installed })
let folder: string, file: string, local: string

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'mercari-google-client-'))
  file = join(folder, bundledClientFile)
  local = join(folder, 'google-desktop.json')
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, json(bundled))
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(folder, { recursive: true, force: true })
})

it('only takes the two application fields, ignoring unrelated JSON and custom endpoints', () => {
  const doc = { installed: { ...bundled, redirect_uris: ['https://example.invalid'], token_uri: 'ignored',
    refresh_token: 'not-for-distribution' }, extra: 'private' }
  expect(parseDesktopClient('\uFEFF' + JSON.stringify(doc))).toEqual(bundled)
})

it.each([
  '{bad-json', JSON.stringify({ web: bundled }), JSON.stringify({ type: 'service_account', private_key: 'private' }),
  JSON.stringify({ installed: { client_id: bundled.client_id } }),
  JSON.stringify({ installed: { ...bundled, client_secret: 'private value' } }),
  JSON.stringify({ installed: { ...bundled, client_id: 'invalid.example' } }),
  JSON.stringify({ installed: bundled, web: previous })
])('rejects malformed or non-desktop credentials without logging their contents', raw => {
  expect(() => parseDesktopClient(raw)).toThrow(/^需要 Google Cloud 下载的桌面应用客户端 JSON/)
})

it('uses the packaged client with no per-user file and keeps the development path separate', async () => {
  await expect(clientLoader(folder, local)()).resolves.toEqual(bundled)
  await writeFile(local, json(previous))
  await expect(clientLoader(undefined, local)()).resolves.toEqual(previous)
  await expect(clientLoader(folder, local)()).resolves.toEqual(bundled)
  await expect(clientLoader(folder, local)(previous.client_id)).resolves.toEqual(previous)
})

it('never exchanges a refresh token with a different client or silently changes an existing session', async () => {
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  const store = { get: async () => JSON.stringify({ sub: 'user', email: 'test@example.test', refresh: 'stored',
    client: previous.client_id }), set: vi.fn(), delete: vi.fn() }
  const account = new GoogleAccount(store, vi.fn(), clientLoader(folder, local), fetcher)
  await expect(account.connect()).rejects.toThrow('请重新登录')
  expect(fetcher).not.toHaveBeenCalled()
  expect(store.set).not.toHaveBeenCalled()
  expect(store.delete).not.toHaveBeenCalled()
})

it('does not expose any publisher path or request a local JSON file if an installation is damaged', async () => {
  await writeFile(file, 'unexpected')
  const open = vi.fn()
  const account = new GoogleAccount({ get: async () => undefined, set: vi.fn(), delete: vi.fn() }, open,
    clientLoader(folder, local), vi.fn())
  await expect(account.status()).resolves.toEqual({ email: undefined })
  await expect(account.login()).rejects.toThrow('重新安装官方版本')
  expect(open).not.toHaveBeenCalled()
})
