import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { MercariItem, Subscription } from '../shared/types'
import { planKeywords } from '../shared/keyword-config'
import { exportKeywords, maxConfigBytes, previewKeywords } from './keyword-config'
import { maxEnvelopeBytes, keyName, backupName, type PrivateDrive } from './google-drive'
import { encryptBackup, openBackup } from './google-backup'
import type { KeywordPreview } from '../shared/keyword-config'
import { keywordBackupPath, keywordFileName, readKeywordFile, saveKeywordFile } from './keyword-files'
import { MonitorEngine } from './monitor-engine'
import { registerKeywordIpc } from './keyword-ipc'
import { defaultState, JsonStore, type PersistedState } from './store'

const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  open: vi.fn(), save: vi.fn(), getPath: vi.fn()
}))
vi.mock('electron', () => ({
  app: { getPath: ipc.getPath },
  ipcMain: { handle: ipc.handlers.set.bind(ipc.handlers) },
  dialog: { showOpenDialog: ipc.open, showSaveDialog: ipc.save }
}))

function task(keyword: string, overrides: Partial<Subscription> = {}): Subscription {
  return {
    keyword, id: 'local-' + keyword, excludeKeyword: '', intervalMs: 1000, enabled: true,
    searchMode: 'normal', wholeCategory: false, initialDisplayCount: 2, monitorUpdates: true,
    windowsNotificationsEnabled: true, consecutiveErrors: 0, createdAt: 111, status: 'watching', ...overrides
  }
}

function file(...tasks: unknown[]) {
  return JSON.stringify({ format: 'mercari-pulse-keywords', version: 1, tasks })
}

const base = JSON.parse(exportKeywords([task('相机')])).tasks[0]
const item: MercariItem = {
  id: 'm123', keyword: 'Camera', name: 'Camera 商品', price: 100, status: 'ITEM_STATUS_ON_SALE',
  thumbnail: '', url: '', detectedAt: 1, subscriptionId: 'local-Camera'
}

let folder: string
let store: JsonStore
let engine: MonitorEngine

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'mercria-keywords-'))
  await mkdir(join(folder, 'transfer'))
  store = new JsonStore(join(folder, 'state.json'))
})

afterEach(async () => {
  engine?.stop()
  await rm(folder, { recursive: true, force: true })
})

async function start(tasks: Subscription[] = [], setup?: (state: PersistedState) => void) {
  const state = structuredClone(defaultState)
  state.subscriptions = tasks
  setup?.(state)
  await store.save(state)
  engine = new MonitorEngine({ search: async () => [structuredClone(item)] }, store)
  await engine.start()
  engine.stop() // exercise checks manually without background polling
}

// Keep the engine tests focused on the projected contents. The IPC and
// cross-device tests use the real authenticated cipher, including auto-backups.
function merge(token: string, choices: number[]) {
  return engine.mergeKeywordConfig(token, choices, { seal: data => data.keywords })
}

function preview(text: string, backupPath = keywordBackupPath(folder)) {
  return engine.previewKeywordConfig(text, 'config.json', backupPath)
}

describe('关键词配置文件', () => {
  it('opens a legacy store without migration and keeps task defaults, identities and pause state', async () => {
    const old = task('已有任务', { enabled: false, status: 'paused' })
    await writeFile(join(folder, 'state.json'), JSON.stringify({ subscriptions: [
      { ...old, searchMode: undefined, wholeCategory: undefined, monitorUpdates: undefined, windowsNotificationsEnabled: undefined },
      task('分类 #17', { searchMode: 'category', categoryId: 17, wholeCategory: true })
    ] }))
    engine = new MonitorEngine({ search: async () => [] }, store)
    await engine.start()
    engine.stop()
    const before = engine.exportKeywordConfig().contents
    expect(JSON.parse(before).tasks[0]).toMatchObject({ enabled: false, searchMode: 'normal', wholeCategory: false,
      monitorUpdates: true, windowsNotificationsEnabled: true })
    const p = await preview(file(base))
    await merge(p.token, [])
    expect(await readKeywordFile(p.backupPath)).toBe(before)
    expect((await store.load()).subscriptions.slice(0, 2).map(t => t.id)).toEqual([old.id, 'local-分类 #17'])
  })

  it('uses native JSON dialogs, rejects secondary frames and honors cancellation on an empty machine', async () => {
    await start()
    const sender = { mainFrame: {} }
    const event = { sender, senderFrame: sender.mainFrame }
    ipc.getPath.mockReturnValue(folder)
    registerKeywordIpc(engine, () => ({ webContents: sender }) as BrowserWindow, { connect: vi.fn(), status: vi.fn(), login: vi.fn(), logout: vi.fn(), cancel: vi.fn() })
    const save = ipc.handlers.get('monitor:export-keywords')!
    const open = ipc.handlers.get('monitor:preview-keywords')!
    await expect(save({ sender, senderFrame: {} })).rejects.toThrow('主窗口')
    expect(ipc.save).not.toHaveBeenCalled()
    ipc.save.mockResolvedValueOnce({ canceled: true })
    ipc.open.mockResolvedValueOnce({ canceled: true })
    expect(await save(event)).toBeUndefined()
    expect(await open(event)).toBeUndefined()
    expect(ipc.save.mock.calls[0][1]).toMatchObject({ defaultPath: keywordFileName(), filters: [{ extensions: ['json'] }] })
    expect(ipc.open.mock.calls[0][1]).toMatchObject({ properties: ['openFile'], filters: [{ extensions: ['json'] }] })
    expect(engine.snapshot().subscriptions).toEqual([])
  })

  it('round trips all options and order through disk without identifiers, runtime or account data', async () => {
    const tasks = [
      task('分类 #123', { searchMode: 'category', categoryId: 123, wholeCategory: true, enabled: false }),
      task('Camera', { minPrice: 10, maxPrice: 200, excludeKeyword: 'a、b\nc', initialDisplayCount: 5,
        searchMode: 'web', monitorUpdates: false, windowsNotificationsEnabled: false, error: 'private-error', cooldownUntil: 123 }),
      task('限定', { searchMode: 'category', categoryId: 321 })
    ]
    await start(tasks, state => {
      state.settings.qqBotAppId = 'private-qq'
      state.settings.bark.devices = [{ id: 'private-id', keyId: 'private-key', name: 'phone', enabled: true }]
      state.seenBySubscription['local-Camera'] = ['private-seen']
      state.recentItems = [{ ...item, name: 'private-history' }]
    })
    const name = keywordFileName(new Date(2026, 1, 3))
    expect(name).toBe('Mercari-关键词配置-2026-02-03.json')
    const { contents, count } = engine.exportKeywordConfig()
    expect(count).toBe(3)
    expect(contents).not.toMatch(/local-|private-|settings|createdAt|error|status|cooldownUntil|favorites|recentItems/)
    expect(Object.keys(JSON.parse(contents))).toEqual(['format', 'version', 'tasks'])
    const path = join(folder, name)
    await saveKeywordFile(path, contents, tmpdir())
    await expect(saveKeywordFile(join(folder, 'state.json'), contents, folder)).rejects.toThrow('存档')
    const text = await readKeywordFile(path)
    await start()
    const first = await preview(text)
    expect(first.rows.map(row => row.kind)).toEqual(['new', 'new', 'new'])
    expect(engine.snapshot().subscriptions).toHaveLength(0)
    await expect(readFile(first.backupPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await merge(first.token, [])).toMatchObject({ added: 3, updated: 0, backupPath: first.backupPath })
    expect(engine.exportKeywordConfig().contents).toBe(contents)
    expect(exportKeywords((await store.load()).subscriptions)).toBe(contents)
    expect(JSON.parse(await readKeywordFile(first.backupPath)).tasks).toEqual([])
    const again = await preview(text)
    expect(again.rows.every(row => row.kind === 'same')).toBe(true)
    expect(await merge(again.token, [])).toEqual({ added: 0, updated: 0, skipped: 3, paused: [] })
    await expect(readFile(again.backupPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects malformed, oversized and incompatible files', async () => {
    const parse = (text: string) => previewKeywords(text, defaultState, '', '')
    for (const text of ['broken', 'null', '[]', '{}', file().replace('"version":1', '"version":2'),
      file().replace('"tasks"', '"extra":[], "tasks"'), file(...Array(5001).fill(null)), ' '.repeat(maxConfigBytes + 1)]) {
      expect(() => parse(text)).toThrow()
    }
    const path = join(folder, 'test.json')
    await writeFile(path, Buffer.from([0xff]))
    await expect(readKeywordFile(path)).rejects.toThrow('UTF-8')
    await writeFile(path, Buffer.alloc(maxEnvelopeBytes + 1))
    await expect(readKeywordFile(path)).rejects.toThrow('5 MB')
  })

  it('isolates invalid rows and rejects injection, hidden controls and invalid field combinations', () => {
    const invalid = [
      { keyword: ' ' }, { keyword: 'a\u202ebe' }, { keyword: 'a'.repeat(513) }, { keyword: null }, { keyword: {} },
      { id: 'fake' }, { enabled: 1 }, { monitorUpdates: null }, { windowsNotificationsEnabled: 'false' },
      { excludeKeyword: [] }, { intervalMs: 200 }, { initialDisplayCount: 0 }, { initialDisplayCount: 1.1 },
      { initialDisplayCount: 6 }, { minPrice: -1 }, { minPrice: 30, maxPrice: 20 }, { maxPrice: '80' },
      { searchMode: '__proto__' }, { searchMode: 'category', categoryId: 0 }, { categoryId: 10 },
      { wholeCategory: true }, { searchMode: 'category', categoryId: 10, wholeCategory: true },
      { settings: { qqBots: [] } }, { ['__proto__']: { injected: true } }
    ]
    const input = file(null, [], ...invalid.map(patch => ({ ...base, ...patch })), base)
    const { rows } = previewKeywords(input, defaultState, '', '').preview
    expect(rows.slice(0, -1).every(row => row.kind === 'invalid' && !!row.reason)).toBe(true)
    expect(rows.at(-1)?.kind).toBe('new')
    expect({}).not.toHaveProperty('injected')
  })
})

describe('账号和配置 IPC', () => {
  function harness() {
    const sender = { mainFrame: {} }
    const event = { sender, senderFrame: sender.mainFrame }
    const path = join(folder, 'transfer', 'import.json')
    ipc.getPath.mockReturnValue(folder)
    ipc.open.mockResolvedValue({ filePaths: [path] })
    ipc.save.mockResolvedValue({ filePath: path })
    const files = new Map<string, { data: string; name: string }>()
    const drive: PrivateDrive = {
      list: async name => [...files].filter(([, file]) => file.name === name)
        .map(([id]) => ({ id, createdTime: new Date().toISOString() })),
      create: async (name, data) => {
        const id = 'file-' + files.size
        files.set(id, { name, data })
        return id
      },
      download: async id => files.get(id)!.data
    }
    const current = { drive, email: 'a@example.test', sub: 'A' }
    const connect = vi.fn(async () => ({ ...current }))
    const login = async () => ({ email: current.email })
    registerKeywordIpc(engine, () => ({ webContents: sender }) as BrowserWindow, {
      status: login, login, logout: vi.fn(), cancel: vi.fn(), connect
    })
    const call = (key: string, ...args: unknown[]) => ipc.handlers.get(key)!(event, ...args)
    const select = () => call('monitor:preview-keywords') as Promise<KeywordPreview>
    const commit = (p: KeywordPreview) => call('monitor:merge-keywords', p.token, [])
    return { path, call, select, commit, files, drive, current, connect }
  }

  it('导出仅写文件和私有密钥，换机导入时合并前备份也加密，旧明文和伪装文件拒绝导入', async () => {
    await start([task('私人关键词')])
    const { call, files, path, current } = harness()
    await call('monitor:export-keywords')
    expect([...files.values()].map(file => file.name)).toEqual([keyName])
    const text = await readFile(path, 'utf8')
    expect(text).not.toContain('私人关键词')
    await start([task('本机')])
    const second = harness()
    for (const [id, file] of files) second.files.set(id, file)
    const p = await second.select()
    expect(p.rows[0].kind).toBe('new')
    await second.commit(p)
    expect(engine.snapshot().subscriptions.map(t => t.keyword)).toEqual(['本机', '私人关键词'])
    const backup = await readFile(p.backupPath, 'utf8')
    expect(backup).not.toContain('本机')
    expect((await openBackup(current, backup)).keywords).toContain('本机')
    await expect(second.commit(p)).rejects.toThrow('过期')
    await writeFile(path, file(base))
    await expect(second.select()).rejects.toThrow('旧明文')
    await writeFile(path, JSON.stringify({ ...JSON.parse(text), tasks: [base] }))
    await expect(second.select()).rejects.toThrow('修改')
  })

  it('换号、重新登录、退出、授权失效、离线、密钥丢失后均不能沿用旧预览，禁止过期上传', async () => {
    await start()
    const { current, call, path, select, commit, files, connect } = harness()
    await writeFile(path, await encryptBackup(current, { keywords: file(base) }))
    let p = await select()
    current.sub = 'B'
    await expect(commit(p)).rejects.toThrow('账号已切换')
    current.sub = 'A'
    for (const action of ['google:login', 'google:logout']) {
      p = await select()
      await call(action)
      await expect(commit(p)).rejects.toThrow('过期')
    }
    await expect(call('google:configure-sync', 0, true, true)).rejects.toThrow('账号已切换')
    for (const error of ['授权失效', '离线']) {
      p = await select()
      connect.mockRejectedValueOnce(new Error(error))
      await expect(commit(p)).rejects.toThrow(error)
      await expect(commit(p)).rejects.toThrow('过期')
    }
    p = await select()
    expect(files.size).toBe(1)
    files.clear()
    await expect(commit(p)).rejects.toThrow('密钥')
    expect(files.size).toBe(0)
    expect((await store.load()).subscriptions).toEqual([])
    await expect(readFile(p.backupPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('恢复仅添加缺少的收藏，预览后本机收藏变化需重试，出错不会覆盖原数据', async () => {
    const first = { ...item, addedAt: 1, price: 10 }
    await start([], state => { state.favorites = [first] })
    const { current, call, drive, commit } = harness()
    const data = { keywords: file(), favorites: [{ ...first, price: 99 }, { ...first, id: 'm456' }] }
    const id = await drive.create(backupName, await encryptBackup(current, data))
    const restore = () => call('google:preview', 0, id) as Promise<KeywordPreview>
    const stale = await restore()
    expect(stale.favorites).toEqual({ added: 1, skipped: 1 })
    await engine.removeFavorite(first.id)
    await expect(commit(stale)).rejects.toThrow('收藏已改变')
    await start([], state => { state.favorites = [first] })
    const next = harness()
    const nextId = await next.drive.create(backupName, await encryptBackup(next.current, data))
    const p = await next.call('google:preview', 0, nextId) as KeywordPreview
    vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk full'))
    await expect(next.commit(p)).rejects.toThrow('存档写入失败')
    expect(engine.snapshot().favorites).toHaveLength(1)
    const retry = await next.call('google:preview', 0, nextId) as KeywordPreview
    await next.commit(retry)
    expect((await store.load()).favorites.map(row => [row.id, row.price])).toEqual([[first.id, 10], ['m456', 10]])
    const before = await openBackup(next.current, await readFile(retry.backupPath, 'utf8'))
    expect(before.favorites?.map(row => row.id)).toEqual([first.id])
  })
})

describe('预览与合并', () => {
  it('matches case-insensitively, defaults to local, rejects duplicate entries and keeps order', async () => {
    await start([task('Local'), task('Camera'), task('Other')])
    const config = file({ ...base, keyword: ' camera ', maxPrice: 999 }, { ...base, keyword: 'Foo' },
      { ...base, keyword: 'fOO' }, { ...base, keyword: 'Other', minPrice: 42 }, base)
    const p = await preview(config)
    expect(p.rows.map(row => row.kind)).toEqual(['conflict', 'new', 'invalid', 'conflict', 'new'])
    expect(p.rows[2]).toMatchObject({ reason: expect.stringContaining('第 2 项') })
    expect(planKeywords(p, new Set()).updated).toBe(0)
    // The renderer can send choices only. It cannot inject a replacement task.
    if (p.rows[1].kind === 'new') p.rows[1].incoming.keyword = 'forged'
    await expect(merge(p.token, [1])).rejects.toThrow('选择')
    await expect(merge(p.token, [0, 0])).rejects.toThrow('选择')
    expect(await merge(p.token, [3])).toMatchObject({ added: 2, updated: 1, skipped: 2 })
    const saved = (await store.load()).subscriptions
    expect(saved.map(t => t.keyword)).toEqual(['Local', 'Camera', 'Other', 'Foo', '相机'])
    expect(saved[1].maxPrice).toBeUndefined()
    expect(saved[2]).toMatchObject({ id: 'local-Other', minPrice: 42 })
    await expect(merge(p.token, [0])).rejects.toThrow('过期')
  })

  it('preserves QQ, history, cooldown, seen IDs and observations while resetting only changed search baselines', async () => {
    const until = Date.now() + 300000
    const id = item.subscriptionId
    await start([task('Camera', { cooldownUntil: until, minPrice: 10 }), task('Other')], state => {
      state.settings.qqBots = [{ id: 'bot', appId: '1', commandPanelIds: {}, enabled: true, targets: [
        { botId: 'bot', id: 'a', type: 'group', targetId: '123', label: '群', enabled: true,
          keywords: [{ keyword: 'Camera', excludeKeywords: ['private'] }] }
      ] }]
      state.recentItems = [item]
      state.baselineReadyBySubscription = { [id]: true, 'local-Other': true }
      state.pendingBaselineImages[id] = ['m1']
      state.seenBySubscription[id] = ['m0']
      state.listingDeliveries['item:m0'] = { activity: 1, desktop: 1 }
      state.observedUpdatesBySubscription[id] = { m0: { ...item, updatedAt: 1 } }
    })
    const before = await store.load()
    const p = await preview(file({ ...base, keyword: 'CAMERA', searchMode: 'web', excludeKeyword: '商品' },
      { ...base, keyword: 'Other', intervalMs: 2000 }))
    await merge(p.token, [0, 1])
    const state = await store.load()
    expect(state.subscriptions[0]).toMatchObject({ id, createdAt: 111, cooldownUntil: until, status: 'backoff', keyword: 'Camera', searchMode: 'web' })
    expect(state.subscriptions[0].minPrice).toBeUndefined()
    expect(state.settings.qqBots).toEqual(before.settings.qqBots)
    expect(state.recentItems).toEqual(before.recentItems)
    expect(state.seenBySubscription).toEqual(before.seenBySubscription)
    expect(state.listingDeliveries).toEqual({ 'item:m0': { activity: 1, desktop: 1 } })
    expect(state.observedUpdatesBySubscription).toEqual(before.observedUpdatesBySubscription)
    expect(state.baselineReadyBySubscription).toEqual({ [id]: false, 'local-Other': true })
    expect(state.pendingBaselineImages).toEqual({})
    const backup = await readKeywordFile(p.backupPath)
    expect(backup).toBe(exportKeywords(before.subscriptions))
    const restore = await preview(backup)
    await merge(restore.token, [0, 1])
    expect(engine.exportKeywordConfig().contents).toBe(backup)
  })

  it('silently baselines a new whole category and a changed mode', async () => {
    await start([task('Camera')], state => {
      state.baselineReadyBySubscription[item.subscriptionId] = true
      state.seenBySubscription[item.subscriptionId] = ['mOld']
    })
    const notify = vi.fn()
    engine.on('newItem', notify)
    const p = await preview(file({ ...base, keyword: '分类 #10', searchMode: 'category', wholeCategory: true, categoryId: 10 },
      { ...base, keyword: 'Camera', searchMode: 'web' }))
    await merge(p.token, [1])
    for (const sub of engine.snapshot().subscriptions) await engine.checkNow(sub.id)
    expect(notify).not.toHaveBeenCalled()
    expect(engine.snapshot().recentItems.map(row => row.discoveryType)).toEqual(['baseline', 'baseline'])
    expect((await store.load()).seenBySubscription[item.subscriptionId]).toContain('mOld')
  })

  it('discards an in-flight response from the previous search mode after a successful merge', async () => {
    const state = structuredClone(defaultState)
    state.subscriptions = [task('Camera')]
    state.baselineReadyBySubscription[item.subscriptionId] = true
    state.seenBySubscription[item.subscriptionId] = ['mOld']
    await store.save(state)
    let respond!: (items: MercariItem[]) => void
    engine = new MonitorEngine({ search: () => new Promise(resolve => { respond = resolve }) }, store)
    await engine.start()
    engine.stop()
    const oldCheck = engine.checkNow(item.subscriptionId)
    const p = await preview(file({ ...base, keyword: 'Camera', searchMode: 'web' }))
    await merge(p.token, [0])
    respond([item])
    await oldCheck
    const saved = await store.load()
    expect(saved.recentItems).toEqual([])
    expect(saved.seenBySubscription[item.subscriptionId]).toEqual(['mOld'])
    expect(saved.baselineReadyBySubscription[item.subscriptionId]).toBe(false)
    expect(saved.subscriptions[0].searchMode).toBe('web')
  })

  it('reserves both tiers for existing tasks and recalculates released slots by file order', async () => {
    await start([task('a', { intervalMs: 100 }), task('b', { intervalMs: 500 })])
    const p = await preview(file({ ...base, keyword: 'first', intervalMs: 500 }, { ...base, keyword: 'second', intervalMs: 500 },
      { ...base, keyword: 'third', intervalMs: 100 }, { ...base, keyword: 'b', enabled: false }))
    expect([...planKeywords(p, new Set()).paused]).toEqual([0, 1, 2])
    expect([...planKeywords(p, new Set([3])).paused]).toEqual([1, 2])
    expect(await merge(p.token, [3])).toMatchObject({ paused: ['second', 'third'] })
    const saved = (await store.load()).subscriptions
    expect(saved.map(t => t.enabled)).toEqual([true, false, true, false, false])
    expect(saved[3]).toMatchObject({ intervalMs: 500, status: 'paused' })
    expect(saved[4]).toMatchObject({ intervalMs: 100, status: 'paused' })
  })

  it('rejects stale previews after reorder, quota or configuration changes', async () => {
    await start([task('a'), task('b')])
    for (const mutate of [() => engine.reorder(['local-b', 'local-a']),
      () => engine.updateSettings({ maxFastSubscriptions: 2 }), () => engine.updateAll({ monitorUpdates: false })]) {
      const p = await preview(file(base))
      await mutate()
      await expect(merge(p.token, [])).rejects.toThrow('过期')
      await expect(readFile(p.backupPath)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('uses each unlimited tier when merging more than 20 tasks, retaining numeric zero after reload', async () => {
    await start()
    const rows = Array.from({ length: 45 }, (_, i) => ({ ...base, keyword: 'item' + i, intervalMs: i < 22 ? 100 : 500 }))
    await engine.updatePreferences({ maxFastSubscriptions: 0, maxUltraFastSubscriptions: 'unlimited' })
    const first = await preview(file(...rows))
    expect(planKeywords(first, new Set()).paused.size).toBe(23)
    const saved = await store.load()
    expect(saved.settings).toMatchObject({ maxFastSubscriptions: 0, maxUltraFastSubscriptions: 'unlimited' })
    await engine.updatePreferences({ maxFastSubscriptions: 'unlimited' })
    await expect(merge(first.token, [])).rejects.toThrow('过期')
    const next = await preview(file(...rows))
    expect(planKeywords(next, new Set()).paused.size).toBe(0)
    expect(await merge(next.token, [])).toMatchObject({ added: 45, paused: [] })
    const state = await store.load()
    expect(state.subscriptions.every(row => row.enabled)).toBe(true)
    expect(state.settings.maxFastSubscriptions).toBe('unlimited')
  })

  it('does not publish changes when backup or atomic save fails', async () => {
    await start([task('Camera')])
    const before = engine.snapshot()
    const contents = file(base, { ...base, keyword: 'Camera', searchMode: 'web' })
    const blocked = await preview(contents, join(folder, 'state.json'))
    const save = vi.spyOn(store, 'save')
    await expect(merge(blocked.token, [1])).rejects.toThrow('无法备份')
    expect(save).not.toHaveBeenCalled()
    const p = await preview(contents)
    save.mockRejectedValueOnce(new Error('disk full'))
    await expect(merge(p.token, [1])).rejects.toThrow(p.backupPath)
    expect(engine.snapshot()).toEqual(before)
    expect((await store.load()).subscriptions).toEqual(before.subscriptions)
    expect(await readKeywordFile(p.backupPath)).toBe(engine.exportKeywordConfig().contents)
    await engine.add({ keyword: 'ok' })
    expect(engine.snapshot().subscriptions).toHaveLength(2)
  })

  it('serializes concurrent config writes and keeps live history edits made during disk IO', async () => {
    await start([task('Camera')], state => { state.recentItems = [item] })
    const p = await preview(file(base))
    let release!: () => void
    let started!: () => void
    const writing = new Promise<void>(resolve => { started = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const save = store.save.bind(store)
    vi.spyOn(store, 'save').mockImplementationOnce(async state => {
      started()
      await gate
      await save(state)
    })
    const commit = merge(p.token, [])
    await writing
    const dismiss = engine.dismissRecentItem(item.subscriptionId, item.id)
    const bulk = engine.updateAll({ monitorUpdates: false })
    expect(engine.snapshot().subscriptions).toHaveLength(1)
    release()
    await Promise.all([commit, dismiss, bulk])
    expect(engine.snapshot().subscriptions.map(task => task.monitorUpdates)).toEqual([false, false])
    expect((await store.load()).recentItems).toEqual([])
    expect((await store.load()).subscriptions).toEqual(engine.snapshot().subscriptions)
  })
})
