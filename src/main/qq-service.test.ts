import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { MercariItem, QQBotTarget } from '../shared/types'
import { MonitorEngine } from './monitor-engine'
import { QQConnection } from './qq-connection'
import { QQService } from './qq-service'
import { registerQQ } from './qq-ipc'
import type { QQEvent, QQRequest } from './qq-transport'
import { defaultState } from './store'
import { exportKeywords } from './keyword-config'
import { SecretStore } from './secret-store'

const handlers = vi.hoisted(() => new Map<string, (event: unknown) => unknown>())
vi.mock('electron', () => ({ ipcMain: { handle: handlers.set.bind(handlers) }, utilityProcess: {} }))
vi.mock('./qq-worker?modulePath', () => ({ default: 'unused' }))

class FakePort extends EventEmitter {
  sent: QQRequest[] = []
  kill = vi.fn(() => true)
  postMessage(request: QQRequest) { this.sent.push(request) }
  incoming(event: QQEvent) { this.emit('message', event) }
  seq = 0
  command(targetId: string, content: string, messageId?: string, type: QQBotTarget['type'] = 'group') {
    const start = this.sent.find(request => request.type === 'start')!
    const target = { id: 'temporary', botId: start.bot.id, targetId, type, label: '', keywords: [], enabled: true }
    const seq = ++this.seq
    this.incoming({ type: 'message', seq, target, content, messageId: messageId ?? String(seq) })
  }
  replies() { return this.sent.flatMap(m => m.type === 'reply' && m.text ? [m.text] : []) }
}

const stop: (() => void)[] = []
afterEach(() => {
  for (const fn of stop.splice(0)) fn()
  vi.useRealTimers()
})
const flush = () => new Promise(resolve => setImmediate(resolve))

async function fixture() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const state = structuredClone(defaultState)
  const store = {
    load: async () => structuredClone(state),
    save: async (next: typeof state) => { Object.assign(state, structuredClone(next)) }
  }
  const items: MercariItem[] = []
  const ports: FakePort[] = []
  const vault = new Map<string, string>()
  const secrets = {
    get: vi.fn(async (id = '') => vault.get(id)),
    has: vi.fn(async (id = '') => vault.has(id)),
    delete: async (id: string) => { vault.delete(id) },
    replaceWithRollback: async (id: string, secret: string, save: () => Promise<void>) => {
      await save()
      vault.set(id, secret)
    }
  }
  async function boot() {
    const engine = new MonitorEngine({ search: async () => structuredClone(items) }, store)
    await engine.start()
    const service = new QQService(engine, secrets, () => {
      const port = new FakePort()
      ports.push(port)
      queueMicrotask(() => {
        port.incoming({ type: 'loaded' })
        port.incoming({ type: 'status', status: '已连接' })
      })
      return port
    }, () => {})
    service.start()
    engine.on('delivery', (item, plan) => service.deliver(item, plan.bots))
    const close = () => { service.stop(); engine.stop() }
    stop.push(close)
    async function enable(appId = '101') {
      await service.edit({ kind: 'account', appId, appSecret: 'key-' + appId })
      const id = state.settings.qqBots.find(bot => bot.appId === appId)!.id
      await service.edit({ kind: 'enable', id, enabled: true })
      await flush()
      return { port: ports.at(-1)!, id }
    }
    return { engine, service, close, enable }
  }
  return { ...(await boot()), boot, state, items, ports, secrets, vault }
}

it('rejects every QQ IPC from a secondary window, a subframe or a closed window', async () => {
  const { engine } = await fixture()
  const webContents = { mainFrame: {} }
  let owner: BrowserWindow | null = { webContents } as BrowserWindow
  registerQQ(engine, new SecretStore('unused'), () => owner, () => {})
  expect(handlers.size).toBe(5)
  for (const handle of handlers.values()) {
    expect(() => handle({ sender: {}, senderFrame: webContents.mainFrame })).toThrow('主窗口')
    expect(() => handle({ sender: webContents, senderFrame: {} })).toThrow('主窗口')
  }
  owner = null
  for (const handle of handlers.values()) expect(() => handle({})).toThrow('主窗口')
})

it('requires consent on legacy profiles and after every re-open, but resumes explicit opt-in on restart', async () => {
  const { boot, state, close, ports, secrets, vault } = await fixture()
  close()
  state.settings.qqBots = [{ id: 'legacy', appId: '101', enabled: true, commandPanelIds: {}, targets: [] }]
  vault.set('legacy', 'legacy-key')
  const first = await boot()
  expect(await first.service.config()).toEqual({ bots: [] })
  expect(first.engine.snapshot().settings.qqBots).toEqual([])
  expect(secrets.has).not.toHaveBeenCalled()
  expect(secrets.get).not.toHaveBeenCalled()
  await expect(first.service.edit({ kind: 'enable', id: 'legacy', enabled: true })).rejects.toThrow()
  await first.service.toggle(true)
  expect((await first.service.config()).bots[0].enabled).toBe(false)
  expect(ports).toHaveLength(0)
  await first.service.edit({ kind: 'enable', id: 'legacy', enabled: true })
  first.close()
  const second = await boot()
  await flush()
  expect(ports).toHaveLength(2)
  const active = ports[1]
  active.command('group', '/bind demo')
  active.command('group', '/add 私有词 exclude 例外')
  await flush()
  const pending = second.service.panels('legacy')
  const disabled = second.service.toggle(false)
  expect(active.kill).toHaveBeenCalledOnce()
  active.incoming({ type: 'result', seq: 1, result: { panelIds: { group: 'late' }, created: 1, updated: 0 } })
  await expect(pending).rejects.toThrow()
  await disabled
  second.close()
  const third = await boot()
  expect(third.engine.snapshot().settings.qqFeatureEnabled).toBe(false)
  expect(await third.service.config()).toEqual({ bots: [] })
  await third.service.toggle(true)
  active.command('group', '/clear confirm')
  active.command('late', '/bind stale')
  await flush()
  expect(ports).toHaveLength(2)
  expect((await third.service.config()).bots).toMatchObject([{ enabled: false, commandPanelIds: {},
    secretConfigured: true, targets: [{ label: 'demo', keywords: [{ keyword: '私有词', excludeKeywords: ['例外'] }] }] }])
  expect(third.engine.snapshot().subscriptions[0].keyword).toBe('私有词')
})

it('isolates accounts, groups and private chats even with concurrent commands, repeated IDs and matching names', async () => {
  const { service, state, enable, engine, vault } = await fixture()
  const snapshot = await engine.add({ keyword: '本地', excludeKeyword: '本地排除', minPrice: 900 })
  await engine.update(snapshot.subscriptions[0].id, { enabled: false })
  const original = engine.snapshot().subscriptions[0]
  await service.toggle(true)
  const { port: a, id } = await enable()
  const { port: b } = await enable('202')
  a.command('x', '/add 禁止')
  a.command('x', '<@!123> /bind A', 'bind')
  a.command('x', '/bind 覆盖', 'bind')
  a.command('y', '/bind B', 'bind')
  a.command('x', '/bind C', 'bind', 'c2c')
  b.command('x', '/bind D', 'bind')
  a.command('x', '/add 本地 exclude 旧')
  a.command('x', '本地 添加屏蔽词 坏、旧')
  a.command('x', '/list')
  a.command('y', '/add 本地 exclude 新')
  a.command('x', '/add 独立任务', 'add', 'c2c')
  b.command('x', '/add 本地')
  a.command('y', '/remove 独立任务')
  a.command('y', '/clear')
  await flush()
  expect(a.replies()[0]).toContain('/bind')
  expect(a.replies().filter(msg => msg.includes('已绑定'))).toHaveLength(3)
  expect(a.replies()).toContain('本地（屏蔽：旧、坏）')
  const [one, two] = (await service.config()).bots
  expect(one.targets).toMatchObject([
    { label: 'A', keywords: [{ keyword: '本地', excludeKeywords: ['旧', '坏'] }] },
    { label: 'B', keywords: [{ keyword: '本地', excludeKeywords: ['新'] }] },
    { label: 'C', keywords: [{ keyword: '独立任务' }] }
  ])
  expect(two.targets).toMatchObject([{ label: 'D', keywords: [{ keyword: '本地', excludeKeywords: [] }] }])
  a.command('y', '/clear confirm')
  a.command('x', '/remove 本地')
  await flush()
  expect(state.settings.qqBots[0].targets.map(t => t.keywords.length)).toEqual([0, 0, 1])
  expect(state.settings.qqBots[1].targets[0].keywords).toHaveLength(1)
  expect(state.subscriptions.map(task => task.keyword)).toEqual(['独立任务', '本地'])
  expect(state.subscriptions[1]).toEqual(original)
  expect(JSON.stringify(await service.config())).not.toContain('key-')
  expect(JSON.stringify(state)).not.toContain('key-')
  await service.edit({ kind: 'enable', id, enabled: false })
  await service.edit({ kind: 'account', id, appId: '101', appSecret: ' ' })
  expect(vault.get(id)).toBe('key-101')
  await service.edit({ kind: 'account', id, appId: '101', appSecret: 'replaced' })
  expect(vault.get(two.id)).toBe('key-202')
  await service.edit({ kind: 'delete', id })
  expect(vault.has(id)).toBe(false)
  expect(state.settings.qqBots.map(bot => bot.id)).toEqual([two.id])
})

it('stops a pending credential read and ignores messages queued before disable or from replaced connections', async () => {
  const { service, enable, secrets, ports, state } = await fixture()
  await service.toggle(true)
  const { port, id } = await enable()
  port.command('x', '/bind Before')
  await service.edit({ kind: 'enable', id, enabled: false })
  expect(port.replies()).toHaveLength(0)
  let resolve!: (secret: string) => void
  secrets.get.mockImplementationOnce(() => new Promise(r => { resolve = r }))
  await service.edit({ kind: 'enable', id, enabled: true })
  await service.edit({ kind: 'enable', id, enabled: false })
  resolve('late')
  await flush()
  expect(ports).toHaveLength(1)
  await service.edit({ kind: 'enable', id, enabled: true })
  port.command('x', '/bind After')
  await flush()
  expect(state.settings.qqBots[0].targets).toHaveLength(0)
  ports[1].emit('exit')
  expect((await service.config()).bots[0].status).toMatch(/中断/)
})

it('does not overwrite an existing binding or re-enable a disabled target from the chat', async () => {
  const { service, enable, state } = await fixture()
  await service.toggle(true)
  const { port, id } = await enable()
  const create = { kind: 'target', id, type: 'group', targetId: 'room', label: 'first', enabled: true } as const
  await service.edit(create)
  const target = state.settings.qqBots[0].targets[0].id
  await service.edit({ kind: 'subscribe', id, target, keyword: '相机', excludeKeywords: ['坏'] })
  await service.edit({ kind: 'subscribe', id, target, keyword: '相机', excludeKeywords: ['新', '新'] })
  await expect(service.edit({ ...create, label: 'another' })).rejects.toThrow('已存在')
  await service.edit({ ...create, target, enabled: false })
  port.command('room', '/bind 覆盖')
  port.command('room', '/clear confirm')
  await flush()
  expect(port.replies()).toEqual([])
  expect(state.settings.qqBots[0].targets).toMatchObject([{ label: 'first', enabled: false,
    keywords: [{ keyword: '相机', excludeKeywords: ['新'] }] }])
  await service.edit({ kind: 'removeTarget', id, target })
  await expect(service.edit({ ...create, target })).rejects.toThrow('已变更')
})

it('orders listings behind worker initialization, drops late results and hides credential errors', async () => {
  const port = new FakePort()
  const bot = { id: '1', appId: '101', enabled: true, targets: [], commandPanelIds: {} }
  const connection = new QQConnection(() => {}, async () => undefined)
  const starting = connection.start(bot, async () => 'secret', () => port)
  connection.deliver({ id: 'm' } as MercariItem, bot)
  await starting
  expect(port.sent).toEqual([])
  port.incoming({ type: 'loaded' })
  port.incoming({ type: 'loaded' })
  expect(port.sent.map(request => request.type)).toEqual(['start', 'item'])
  connection.stop()
  port.incoming({ type: 'status', status: 'late' })
  expect(connection.status).not.toBe('late')
  const failed = new QQConnection(() => {}, async () => undefined)
  await failed.start(bot, async () => { throw new Error('private-secret') }, () => port)
  expect(failed.status).toContain('连接失败')
  expect(failed.status).not.toContain('private-secret')
})

it('routes live and updated items once per recipient across keywords, respecting exclusions and the master switch', async () => {
  const { engine, service, enable, items } = await fixture()
  await service.toggle(true)
  const { port } = await enable()
  for (const name of ['x', 'y', 'z']) port.command(name, '/bind ' + name)
  port.command('x', '/add 第一')
  port.command('x', '/add 第二')
  port.command('y', '/add 第一 exclude 坏')
  port.command('y', '/add 第二')
  port.command('z', '/add 第一 exclude 坏')
  await flush()
  const [second, first] = engine.snapshot().subscriptions
  async function poll() {
    await engine.checkNow(first.id)
    await engine.checkNow(second.id)
  }
  items.push({ id: 'initial', keyword: '', subscriptionId: '', name: '旧', price: 100, url: '', thumbnail: '',
    isAuction: false, status: 'ITEM_STATUS_ON_SALE', detectedAt: Date.now() })
  await poll()
  const deliveries = () => port.sent.flatMap(m => m.type === 'item'
    ? m.bot.targets.map(t => [t.targetId, m.item.discoveryType]) : [])
  expect(deliveries()).toEqual([])
  items.unshift({ ...items[0], id: 'new', name: '坏', updatedAt: 10 })
  await poll()
  expect(deliveries()).toEqual([['x', 'new'], ['y', 'new']])
  items[0].price = 90
  items[0].updatedAt = 11
  await poll()
  await poll()
  expect(deliveries().slice(2)).toEqual([['x', 'updated'], ['y', 'updated']])
  await service.toggle(false)
  items.unshift({ ...items[0], id: 'latest' })
  await poll()
  expect(deliveries()).toHaveLength(4)
  expect(engine.snapshot().recentItems[0].id).toBe('latest')
  expect(JSON.stringify(engine.snapshot().logs)).not.toMatch(/第一|第二|key-101/)
})

it('retires local and Drive deletions without resurrecting subscriptions on recreation or stale writes', async () => {
  const { engine, service, enable, state } = await fixture()
  await service.toggle(true)
  const { port, id } = await enable()
  const other = await enable('202')
  for (const keyword of ['管理员删除', '云端删除', '保留']) await engine.add({ keyword })
  for (const group of ['active', 'disabled']) {
    port.command(group, '/bind ' + group)
    for (const keyword of ['管理员删除', '云端删除', '保留']) port.command(group, '/add ' + keyword)
  }
  other.port.command('active', '/bind 同名群')
  other.port.command('active', '/add 管理员删除')
  await flush()
  const disabled = state.settings.qqBots[0].targets[1]
  await service.edit({ kind: 'target', id, target: disabled.id, type: 'group', targetId: disabled.targetId,
    label: disabled.label, enabled: false })
  await service.edit({ kind: 'enable', id: other.id, enabled: false })
  const stale = engine.settings().qqBots[0]
  const find = (keyword: string) => state.subscriptions.find(task => task.keyword === keyword)!
  await engine.remove(find('管理员删除').id)
  await engine.add({ keyword: '管理员删除' })
  expect(port.sent.filter(m => m.type === 'removed')).toMatchObject([
    { keyword: '管理员删除', bot: { targets: [{ targetId: 'active' }] } }
  ])
  expect(other.port.sent.some(m => m.type === 'removed')).toBe(false)
  expect(state.settings.qqBots[1].targets[0].keywords).toEqual([])
  const cp = { owner: 'test', include: false }
  await engine.configureSync(cp)
  const keywords = exportKeywords([find('保留'), find('管理员删除')])
  expect(await engine.applySync(JSON.stringify(engine.syncFingerprint(false)), { keywords }, cp)).toBe(true)
  await engine.add({ keyword: '云端删除' })
  await engine.saveQQBot(stale, () => true)
  expect(port.sent.filter(m => m.type === 'removed')).toHaveLength(1)
  for (const target of state.settings.qqBots[0].targets) {
    expect(target.keywords.map(entry => entry.keyword)).toEqual(['保留'])
  }
  await service.toggle(false)
  expect(state.settings.qqBots[0].targets[0].keywords).toHaveLength(1)
  await engine.remove(find('保留').id)
  expect(state.settings.qqBots[0].targets[0].keywords).toEqual([])
  expect(port.sent.filter(m => m.type === 'removed')).toHaveLength(1)
})

it('retains local searches through Drive sync and promotes only independently shared or adopted tasks', async () => {
  const { engine, service, enable, state } = await fixture()
  const dir = await mkdtemp(join(process.cwd(), 'node_modules/qq-merge-'))
  try {
    await engine.add({ keyword: '普通', minPrice: 500 })
    await engine.add({ keyword: '另一项', excludeKeyword: '排除' })
    const ordinary = engine.snapshot().subscriptions
    const backup = engine.backupData(false)
    const cp = { owner: 'test', include: false }
    await engine.configureSync(cp)
    await service.toggle(true)
    const { port } = await enable()
    port.command('private-id', '/bind 私人群')
    for (const word of ['普通', '本地专用', '手动合并', '云端同名']) port.command('private-id', '/add ' + word + ' exclude 私有屏蔽')
    await flush()
    expect(engine.backupData(false)).toEqual(backup)
    expect(engine.exportKeywordConfig().count).toBe(2)
    const apply = (keywords: string) => engine.applySync(JSON.stringify(engine.syncFingerprint(false)), { keywords }, cp)
    const ids = state.subscriptions.map(t => t.id)
    const order = [ids[3], ids[0], ids[1], ids[4], ids[2]]
    await engine.reorder(order)
    expect(await apply(backup.keywords)).toBe(true)
    expect(state.subscriptions.map(t => t.id)).toEqual(order)
    expect(state.subscriptions).toHaveLength(5)
    const incoming = { ...ordinary[0], keyword: '云端同名', minPrice: 300 }
    expect(await apply(exportKeywords([...ordinary, incoming]))).toBe(true)
    const shared = state.subscriptions.filter(t => !t.qqLocal)
    expect(shared.map(t => t.keyword)).toEqual(['另一项', '普通', '云端同名'])
    expect(shared.slice(0, 2)).toEqual(ordinary)
    expect(shared[2].minPrice).toBe(300)
    expect(engine.syncCheckpoint?.base).toEqual(engine.syncFingerprint(false))
    const path = join(dir, 'backup.json')
    const preview = await engine.previewKeywordConfig(exportKeywords([{ ...incoming, keyword: '手动合并' }]), 'import.json', path)
    expect(preview.rows[0].kind).toBe('conflict')
    await engine.mergeKeywordConfig(preview.token, [0], { seal: data => data.keywords })
    expect(await readFile(path, 'utf8')).not.toMatch(/手动合并|本地专用|私有屏蔽|private-id|私人群/)
    expect(engine.backupData(false).keywords).toContain('手动合并')
    expect(engine.backupData(false).keywords).not.toMatch(/本地专用|私有屏蔽|private-id|私人群|qqLocal|qqFeatureEnabled|key-101/)
    expect(state.settings.qqBots[0].targets[0].keywords).toHaveLength(4)
    expect(state.settings.qqFeatureEnabled).toBe(true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
