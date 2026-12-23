import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { MercariItem, Subscription } from '../shared/types'
import { GoogleSync } from './google-sync'
import { ConcurrentChange, GoogleDrive, syncName, type DriveFile } from './google-drive'
import { openBackup } from './google-backup'
import { MonitorEngine } from './monitor-engine'
import { defaultState, type PersistedState } from './store'

class FakeDrive {
  rows = new Map<string, DriveFile & { name: string; text: string }>()
  offline = false
  writes = 0
  async list(name: string) {
    if (this.offline) throw new Error('网络已断开')
    return [...this.rows.values()].filter(row => row.name === name)
      .map(({ id, version, createdTime }) => ({ id, version, createdTime }))
  }
  async create(name: string, text: string) {
    const id = 'file' + this.rows.size
    this.rows.set(id, { id, name, text, version: '1', createdTime: new Date().toISOString() })
    if (name === syncName) this.writes++
    return id
  }
  async download(id: string) { return this.rows.get(id)!.text }
  async undoCreate(file: DriveFile, text: string) {
    expect(this.rows.get(file.id)).toMatchObject({ name: syncName, version: file.version, text })
    this.rows.delete(file.id)
  }
  async replace(file: DriveFile, contents: string) {
    const row = this.rows.get(file.id)!
    if (row.version !== file.version) throw new ConcurrentChange()
    row.text = contents
    this.writes++
    return row.version = String(Number(row.version) + 1)
  }
  async contents() {
    const file = (await this.list(syncName))[0]
    return openBackup({ sub: 'A', email: 'a@example.test', drive: this }, await this.download(file.id))
  }
}

let drive: FakeDrive
const cleanup: (() => void)[] = []
beforeEach(() => { vi.useFakeTimers(); drive = new FakeDrive() })
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); vi.useRealTimers() })

function task(keyword: string, intervalMs = 1000): Subscription {
  return { keyword, excludeKeyword: '', enabled: false, searchMode: 'normal', intervalMs, initialDisplayCount: 2,
    consecutiveErrors: 0, id: keyword + '-local', createdAt: 1, status: 'paused', windowsNotificationsEnabled: true, monitorUpdates: true }
}
const favorite: MercariItem = { id: 'm1', keyword: 'x', name: 'item', price: 100, thumbnail: '', url: '',
  status: 'SOLD_OUT', subscriptionId: 'a', detectedAt: 1 }

async function computer(names: string[], saved?: PersistedState) {
  let disk = structuredClone(saved ?? { ...defaultState, subscriptions: names.map(name => task(name)) })
  const identity = { sub: 'A', email: 'a@example.test', drive }
  const save = vi.fn(async (s: PersistedState) => { disk = structuredClone(s) })
  const engine = new MonitorEngine({ search: async () => [] }, { load: async () => structuredClone(disk), save })
  await engine.start()
  const sync = new GoogleSync(engine, { connect: async () => ({ ...identity }), syncIdentity: async () => identity.sub })
  const close = () => { sync.stop(); engine.stop() }
  cleanup.push(close)
  const tasks = () => engine.snapshot().subscriptions
  const enable = async (include = false) => { await sync.configure(true, include); await sync.run() }
  return { engine, sync, enable, close, tasks, disk: () => disk, names: () => tasks().map(t => t.keyword), identity, save }
}

it('首次合并、按期拉取、配置变化合并为一次上传，默认不同步收藏和代理', async () => {
  const a = await computer(['A']), b = await computer(['B'])
  await a.engine.addFavorite(favorite, true)
  expect(drive.rows.size).toBe(0)
  await a.enable()
  await b.enable()
  expect(b.names()).toEqual(['A', 'B'])
  await vi.advanceTimersByTimeAsync(30_001)
  expect(a.names()).toEqual(['A', 'B'])
  expect(a.tasks()[0].id).toBe('A-local')
  expect(b.engine.snapshot().favorites).toHaveLength(0)
  await a.engine.update('A-local', { minPrice: 25 })
  await a.engine.update('A-local', { minPrice: 32 })
  await vi.advanceTimersByTimeAsync(1499)
  expect(drive.writes).toBe(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(drive.writes).toBe(3)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(b.tasks()[0].minPrice).toBe(32)
  expect((await drive.list(syncName)).length).toBe(1)
  const data = await drive.contents()
  expect(data.keywords).not.toMatch(/network|proxy|bark|secret|lastChecked|consecutiveErrors|QQ/i)
  expect(data.favorites).toBeUndefined()
  expect(drive.writes).toBe(3)
})

it('同步顺序、删除、离线编辑和重启恢复，不让旧电脑复活删除项', async () => {
  const a = await computer(['one', 'two', 'three']), b = await computer([])
  await a.enable(); await b.enable()
  await a.engine.reorder(['three-local', 'two-local', 'one-local'])
  await a.sync.run(); await b.sync.run()
  expect(b.names()).toEqual(['three', 'two', 'one'])
  drive.offline = true
  await b.engine.update(b.tasks()[0].id, { maxPrice: 800 })
  await b.sync.run()
  expect(b.sync.status().phase).toBe('error')
  b.close()
  drive.offline = false
  await a.engine.remove('two-local')
  await a.sync.run()
  const restarted = await computer([], b.disk())
  await vi.advanceTimersByTimeAsync(1001)
  await a.sync.run()
  for (const c of [a, restarted]) {
    expect(c.names()).toEqual(['three', 'one'])
    expect(c.tasks()[0].maxPrice).toBe(800)
  }
})

it('两台同时修改同一任务以云端为准，独立修改不丢失，版本冲突重试', async () => {
  const a = await computer(['x', 'y']), b = await computer([])
  await a.enable(); await b.enable()
  await a.engine.update('x-local', { minPrice: 100 })
  await b.engine.update(b.tasks()[0].id, { minPrice: 90 })
  await b.engine.update(b.tasks()[1].id, { maxPrice: 200 })
  await a.sync.run()
  vi.spyOn(drive, 'replace').mockRejectedValueOnce(new ConcurrentChange())
  await b.sync.run()
  expect(b.sync.status().phase).toBe('error')
  await vi.advanceTimersByTimeAsync(5001)
  expect(b.sync.status().conflicts).toBe(1)
  await a.sync.run()
  expect(b.tasks()[0].minPrice).toBe(100)
  expect(a.tasks()[1].maxPrice).toBe(200)
})

it('启用收藏的电脑双向同步增删，关闭收藏的电脑保留本机收藏且不能清空云端收藏', async () => {
  const a = await computer(['x']), b = await computer([]), c = await computer([])
  await a.enable(true); await b.enable(true); await c.enable(false)
  await a.engine.addFavorite(favorite, true)
  await a.sync.run(); await b.sync.run(); await c.sync.run()
  expect(b.engine.snapshot().favorites.map(f => f.id)).toEqual(['m1'])
  expect(c.engine.snapshot().favorites).toEqual([])
  await c.engine.update(c.tasks()[0].id, { minPrice: 77 })
  await c.sync.run()
  expect((await drive.contents()).favorites).toHaveLength(1)
  await b.engine.removeFavorite('m1')
  await b.sync.run(); await a.sync.run()
  expect(a.engine.snapshot().favorites).toEqual([])
  expect(a.tasks()[0].minPrice).toBe(77)
})

it('写入进行中再次编辑，本机最新值继续上传，账号变更后不上传', async () => {
  const a = await computer(['x'])
  await a.enable()
  await a.engine.update('x-local', { minPrice: 3 })
  const replace = drive.replace.bind(drive)
  vi.spyOn(drive, 'replace').mockImplementationOnce(async (f, text) => {
    await a.engine.update('x-local', { minPrice: 8 })
    return replace(f, text)
  })
  await a.sync.run()
  await a.sync.run()
  expect(JSON.parse((await drive.contents()).keywords).tasks[0].minPrice).toBe(8)
  const before = drive.writes
  a.identity.sub = 'another'
  await a.engine.remove('x-local')
  await a.sync.run()
  expect(a.sync.status().phase).toBe('error')
  await a.sync.configure(false, false)
  await vi.advanceTimersByTimeAsync(60000)
  expect(drive.writes).toBe(before)
})

it('云端数据损坏或被移除时保留本机，不自动重建或覆盖', async () => {
  const a = await computer(['x'])
  await a.enable()
  const file = drive.rows.get((await drive.list(syncName))[0].id)!
  file.text = '{}'; file.version = '2'
  await a.sync.run()
  expect(a.sync.status().phase).toBe('error')
  drive.rows.delete(file.id)
  await a.sync.run()
  expect(a.names()).toEqual(['x'])
  expect(a.sync.status().phase).toBe('error')
  expect(drive.writes).toBe(1)
})

it('Drive 仅原位替换应用私有同步文件，携带版本条件，不创建修订', async () => {
  const meta = { title: syncName, version: '12', appDataContents: true, etag: '"old"' }
  const send = vi.fn().mockResolvedValueOnce(Response.json(meta)).mockResolvedValueOnce(Response.json({ id: 'x', version: '13' }))
  const d = new GoogleDrive('access', send)
  const file = { id: 'x', createdTime: '', version: '12' }
  expect(await d.replace(file, 'encrypted')).toBe('13')
  const [url, init] = send.mock.calls[1]
  expect(url).toContain('newRevision=false')
  expect(init).toMatchObject({ method: 'PUT', headers: { 'If-Match': '"old"' }, body: 'encrypted' })
  send.mockResolvedValueOnce(Response.json({ ...meta, version: '14' }))
  await expect(d.replace(file, 'old')).rejects.toBeInstanceOf(ConcurrentChange)
  expect(send).toHaveBeenCalledTimes(3)
})

it('同时首次开启时两边收敛到一份配置，清理的只是本轮未采用的重复文件', async () => {
  const a = await computer(['camera']), b = await computer(['album'])
  await Promise.all([a.enable(), b.enable()])
  await vi.advanceTimersByTimeAsync(5001)
  await a.sync.run(); await b.sync.run()
  expect(a.names().sort()).toEqual(['album', 'camera'])
  expect(a.names()).toEqual(b.names())
  expect(await drive.list(syncName)).toHaveLength(1)
})

it('本机超出高速配额只在本机暂停，不反向暂停另一台电脑的任务', async () => {
  const a = await computer(['fast']), b = await computer([])
  await a.engine.update('fast-local', { enabled: true, intervalMs: 100 })
  await b.engine.updateSettings({ maxUltraFastSubscriptions: 0 })
  await a.enable(); await b.enable()
  expect(b.tasks()[0].enabled).toBe(false)
  expect(b.sync.status().paused).toBe(1)
  await b.engine.add({ keyword: 'extra', intervalMs: 1000 })
  await b.sync.run(); await a.sync.run()
  expect(a.tasks().find(row => row.keyword === 'fast')?.enabled).toBe(true)
  expect(a.names()).toEqual(['extra', 'fast'])
})

it('云端删除所有任务时可以同步为空，原机历史不被移除，存盘失败后可重试', async () => {
  const a = await computer(['one']), b = await computer([], { ...defaultState, recentItems: [favorite] })
  await a.enable(); await b.enable()
  await a.engine.remove('one-local')
  await a.sync.run()
  b.save.mockRejectedValueOnce(new Error('模拟存档失败'))
  await b.sync.run()
  expect(b.tasks()).toHaveLength(1)
  expect(b.sync.status().phase).toBe('error')
  await b.sync.run()
  expect(b.names()).toEqual([])
  expect(b.disk().subscriptions).toEqual([])
  expect(b.disk().recentItems.map(row => row.id)).toEqual(['m1'])
})

it('同名不同大小写不重复上传，保留本机任务身份，之后修改也能同步', async () => {
  const a = await computer(['Camera']), b = await computer(['camera'])
  await a.enable(); await b.enable()
  await b.engine.update('camera-local', { maxPrice: 500 })
  await b.sync.run(); await a.sync.run()
  expect(a.tasks()[0]).toMatchObject({ keyword: 'Camera', maxPrice: 500, id: 'Camera-local' })
  expect(b.tasks()[0]).toMatchObject({ keyword: 'camera', maxPrice: 500, id: 'camera-local' })
  await vi.advanceTimersByTimeAsync(60000)
  expect(drive.writes).toBe(2)
})

it('并发写入返回 412 后重新读取最新版本，不能回滚其他文件或已修改的副本', async () => {
  const meta = { title: syncName, appDataContents: true, version: '1', etag: '"tag"' }
  const send = vi.fn().mockResolvedValueOnce(Response.json(meta)).mockResolvedValueOnce(new Response('', { status: 412 }))
    .mockResolvedValueOnce(Response.json({ ...meta, title: 'mercari-backup-v2.json' }))
    .mockResolvedValueOnce(Response.json(meta)).mockResolvedValueOnce(new Response('changed'))
  const d = new GoogleDrive('access', send)
  const file = { id: 'x', createdTime: '', version: '1' }
  await expect(d.replace(file, 'encrypted')).rejects.toBeInstanceOf(ConcurrentChange)
  await expect(d.undoCreate(file, 'encrypted')).rejects.toThrow('无效')
  await expect(d.undoCreate(file, 'encrypted')).rejects.toBeInstanceOf(ConcurrentChange)
  expect(send.mock.calls.some(([, init]) => init.method === 'DELETE')).toBe(false)
})
