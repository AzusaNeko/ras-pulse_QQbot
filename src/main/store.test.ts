import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { JsonStore, defaultState } from './store'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('JsonStore', () => {
  it('首次使用、旧存档和无效模式默认双币，三种合法选择都能写入并重启读取', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mercari-price-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'state.json')
    const store = new JsonStore(path)
    expect((await store.load()).settings.priceDisplay).toBe('dual')
    for (const priceDisplay of [undefined, 'retired', 'constructor', null, 0, 'jpy', 'cny', 'dual']) {
      await writeFile(path, JSON.stringify({ settings: { priceDisplay, theme: 'rose' } }))
      const state = await store.load()
      const expected = priceDisplay === 'jpy' || priceDisplay === 'cny' ? priceDisplay : 'dual'
      expect(state.settings.priceDisplay).toBe(expected)
      await store.save(state)
      expect((await new JsonStore(path).load()).settings).toMatchObject({ priceDisplay: expected, theme: 'rose' })
    }
  })

  it('defaults to porcelain for new, missing or invalid themes and keeps saved choices', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mercari-pulse-store-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'state.json')
    const store = new JsonStore(path)
    expect((await store.load()).settings.theme).toBe('porcelain')
    for (const theme of [undefined, 'retired', 'constructor', 'emerald', 'obsidian', 'porcelain']) {
      await writeFile(path, JSON.stringify({ settings: { theme } }))
      const state = await store.load()
      const expected = theme === 'emerald' || theme === 'obsidian' ? theme : 'porcelain'
      expect(state.settings.theme).toBe(expected)
      await store.save(state)
      expect((await store.load()).settings.theme).toBe(expected)
    }
  })

  it('upgrades old files and retains valid per-recipient versions across disk saves', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mercari-pulse-store-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'state.json')
    const store = new JsonStore(path)
    await writeFile(path, '{}')
    expect((await store.load()).listingDeliveries).toEqual({})
    await writeFile(path, JSON.stringify({ listingDeliveries: {
      'item:m1': { activity: 0, desktop: 10, 'bark:phone': 11, broken: null }, 'item:m2': 'bad'
    } }))
    await store.save(await store.load())
    expect((await store.load()).listingDeliveries).toEqual({ 'item:m1': { activity: 0, desktop: 10, 'bark:phone': 11 } })
  })

  it('为旧状态补齐默认关闭的 Bark 配置', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mercari-pulse-store-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'state.json')
    await import('node:fs/promises').then(({ writeFile }) => writeFile(path, JSON.stringify({
      ...structuredClone(defaultState),
      settings: { notificationsEnabled: false }
    }), 'utf8'))

    const state = await new JsonStore(path).load()

    expect(state.settings.notificationsEnabled).toBe(false)
    expect(state.settings.bark).toEqual({
      enabled: false,
      serverUrl: 'https://api.day.app',
      level: 'active',
      includeImage: true,
      devices: []
    })
  })

  it('serializes simultaneous saves so every keyword check can persist safely', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mercari-pulse-store-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'state.json')
    const store = new JsonStore(path)

    await Promise.all(Array.from({ length: 20 }, (_, index) => store.save({
      ...structuredClone(defaultState),
      logs: [{ id: String(index), timestamp: index, level: 'info', message: `save-${index}` }]
    })))

    const persisted = JSON.parse(await readFile(path, 'utf8')) as typeof defaultState
    expect(persisted.logs[0]?.message).toBe('save-19')
  })
})

it('retains single-account QQ groups and subscriptions through migration and save', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mercari-pulse-store-'))
  temporaryDirectories.push(directory)
  const path = join(directory, 'state.json')
  const store = new JsonStore(path)
  const settings = { qqBotAppId: '100', qqBotEnabled: true, qqBotTargets: [{ id: 'group', keywords: ['相机'] }] }
  await import('node:fs/promises').then(({ writeFile }) => writeFile(path, JSON.stringify({ settings })))
  await store.save(await store.load())
  expect((await store.load()).settings.qqBots).toMatchObject([{
    id: 'legacy-default', enabled: true, appId: '100',
    targets: [{ botId: 'legacy-default', keywords: [{ keyword: '相机', excludeKeywords: [] }] }]
  }])
})

it('refuses to overwrite an unreadable state on startup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mercari-pulse-store-'))
  temporaryDirectories.push(dir)
  const path = join(dir, 'state.json')
  const { writeFile } = await import('node:fs/promises')
  for (const raw of ['{"subscriptions":[', 'null', '[]', '{"favorites":{}}']) {
    await writeFile(path, raw)
    await expect(new JsonStore(path).load()).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe(raw)
  }
})

it('quarantines malformed entries without losing good favorites or settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mercari-pulse-store-'))
  temporaryDirectories.push(dir)
  const path = join(dir, 'state.json')
  const { writeFile, readdir } = await import('node:fs/promises')
  const raw = JSON.stringify({
    settings: { notificationsEnabled: false },
    favorites: [null, { id: 'm123456', name: 'abc', price: 10, status: 'on_sale', thumbnail: '' }]
  })
  await writeFile(path, raw)
  const store = new JsonStore(path)
  const state = await store.load()
  expect(state.settings.notificationsEnabled).toBe(false)
  expect(state.favorites.map(f => f.id)).toEqual(['m123456'])
  await store.save(state)
  const backup = (await readdir(dir)).find(file => file.endsWith('.bak'))
  expect(await readFile(join(dir, backup!), 'utf8')).toBe(raw)
})

it('restores the matching Bark server and encrypted key reference after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mercari-pulse-store-'))
  temporaryDirectories.push(directory)
  const path = join(directory, 'state.json')
  const state = structuredClone(defaultState)
  state.settings.bark = { ...state.settings.bark, enabled: true, serverUrl: 'https://notify.example',
    devices: [{ id: 'phone', keyId: 'rotated', name: 'A', enabled: true }] }
  await new JsonStore(path).save(state)
  const restored = (await new JsonStore(path).load()).settings.bark
  const { BarkNotifier } = await import('./bark-notifier')
  const requests: string[] = []
  const notifier = new BarkNotifier({ get: async key => key === 'rotated' ? 'current-key' : undefined },
    async (url, options) => {
      requests.push(url + ' ' + JSON.parse(String(options?.body)).device_key)
      return Response.json({ code: 200 })
    })
  await notifier.sendTest(restored.devices[0], restored)
  expect(requests).toEqual(['https://notify.example/push current-key'])
  expect(await readFile(path, 'utf8')).not.toContain('current-key')
})

it('defaults legacy settings to the system connection and restores a saved network configuration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mercari-pulse-store-'))
  temporaryDirectories.push(dir)
  const path = join(dir, 'state.json')
  const { writeFile } = await import('node:fs/promises')
  await writeFile(path, JSON.stringify({ settings: { theme: 'rose' } }))
  const store = new JsonStore(path)
  const state = await store.load()
  expect(state.settings.network).toEqual({ mode: 'system', protocol: 'http', host: '127.0.0.1', port: 7897 })
  state.settings.network = { mode: 'auto', protocol: 'socks5', host: 'localhost', port: 1080 }
  await store.save(state)
  expect((await store.load()).settings).toMatchObject({ theme: 'rose', network: state.settings.network })
  await writeFile(path, JSON.stringify({ settings: { network: { mode: 'bad' }, theme: 'rose' } }))
  expect((await store.load()).settings).toMatchObject({ theme: 'rose', network: { mode: 'system' } })
})
