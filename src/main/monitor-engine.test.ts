import { describe, expect, it, vi } from 'vitest'
import type { MercariItem, Subscription } from '../shared/types'
import type { ItemSource } from './mercari-client'
import { MonitorEngine } from './monitor-engine'
import { defaultState, type PersistedState, type StateStore } from './store'

class MemoryStore implements StateStore {
  state: PersistedState = structuredClone(defaultState)
  async load(): Promise<PersistedState> { return structuredClone(this.state) }
  async save(state: PersistedState): Promise<void> { this.state = structuredClone(state) }
}

class FakeSource implements ItemSource {
  items: MercariItem[] = []
  searchError: Error | undefined
  inaccessible = new Set<string>()
  details = new Map<string, MercariItem>()
  includeSoldRequests: boolean[] = []
  detailRequests = 0
  async search(subscription: Subscription, options?: { includeSold?: boolean }): Promise<MercariItem[]> {
    this.includeSoldRequests.push(Boolean(options?.includeSold))
    if (this.searchError) throw this.searchError
    return structuredClone(this.items).map((value) => ({ ...value, subscriptionId: subscription.id }))
  }
  async isImageAccessible(item: MercariItem): Promise<boolean> { return !this.inaccessible.has(item.id) }
  async getItem(item: MercariItem): Promise<MercariItem> { this.detailRequests += 1; return structuredClone(this.details.get(item.id) ?? item) }
}

function item(id: string): MercariItem {
  return {
    id,
    name: `商品 ${id}`,
    price: 1_000,
    thumbnail: '',
    url: `https://jp.mercari.com/item/${id}`,
    status: 'ITEM_STATUS_ON_SALE',
    isAuction: false,
    detectedAt: Date.now(),
    subscriptionId: 'source-value',
    keyword: '相机'
  }
}

describe('MonitorEngine baseline', () => {
  it.each([1, 2, 3, 4, 5])('preserves Mercari ranking for the %i initial listings', async (initialDisplayCount) => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    source.items = [
      { ...item('m2'), createdAt: 2 },
      { ...item('m5'), createdAt: 5 },
      { ...item('m1'), createdAt: 1 },
      { ...item('m6'), createdAt: 6 },
      { ...item('m3'), createdAt: 3 },
      { ...item('m4'), createdAt: 4 }
    ]
    await engine.start()

    const snapshot = await engine.add({ keyword: `关键词-${initialDisplayCount}`, initialDisplayCount })
    await engine.checkNow(snapshot.subscriptions[0].id)

    expect(engine.snapshot().recentItems.map((value) => value.id)).toEqual(
      ['m2', 'm5', 'm1', 'm6', 'm3'].slice(0, initialDisplayCount)
    )
    expect(source.includeSoldRequests).toContain(true)
    engine.stop()
  })

  it('shows five initial products without emitting notifications, then emits new products', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    const notified: MercariItem[] = []
    source.items = Array.from({ length: 7 }, (_, index) => item(`m${index + 1}`))
    await engine.start()
    engine.on('newItem', (value) => notified.push(value))

    const snapshot = await engine.add({ keyword: '相机', initialDisplayCount: 3 })
    const subscriptionId = snapshot.subscriptions[0].id
    await engine.checkNow(subscriptionId)

    expect(engine.snapshot().recentItems).toHaveLength(3)
    expect(engine.snapshot().recentItems.every((value) => value.discoveryType === 'baseline')).toBe(true)
    expect(notified).toHaveLength(0)

    source.items = [item('m-new'), ...source.items]
    await engine.checkNow(subscriptionId)
    expect(engine.snapshot().recentItems[0]).toMatchObject({ id: 'm-new', discoveryType: 'new' })
    expect(notified.map((value) => value.id)).toEqual(['m-new'])

    await engine.dismissRecentItem(subscriptionId, 'm-new')
    expect(engine.snapshot().recentItems.some((value) => value.id === 'm-new')).toBe(false)
    await engine.remove(subscriptionId, false)
    expect(engine.snapshot().recentItems).toHaveLength(3)
    engine.stop()
  })

  it('keeps an empty first baseline pending and treats later results as initial cards', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    const notified: MercariItem[] = []
    await engine.start()
    engine.on('newItem', (value) => notified.push(value))
    const snapshot = await engine.add({ keyword: '延迟首屏', initialDisplayCount: 2 })
    const id = snapshot.subscriptions[0].id

    await engine.checkNow(id)
    expect(engine.snapshot().initialSyncingSubscriptionIds).toContain(id)
    expect(engine.snapshot().recentItems).toHaveLength(0)

    source.items = [item('arrived-later')]
    await engine.checkNow(id)
    expect(engine.snapshot().initialSyncingSubscriptionIds).not.toContain(id)
    expect(engine.snapshot().recentItems).toMatchObject([{ id: 'arrived-later', discoveryType: 'baseline' }])
    expect(notified).toHaveLength(0)
    engine.stop()
  })

  it('can append manually synced initial cards without replaying notifications', async () => {
    const source = new FakeSource()
    source.items = [item('before-resync')]
    const engine = new MonitorEngine(source, new MemoryStore())
    const notified: MercariItem[] = []
    await engine.start()
    engine.on('newItem', (value) => notified.push(value))
    const snapshot = await engine.add({ keyword: '重新同步', initialDisplayCount: 1 })
    const id = snapshot.subscriptions[0].id
    await engine.checkNow(id)

    source.items = [item('after-resync')]
    await engine.resyncInitialResults(id)
    expect(engine.snapshot().recentItems).toMatchObject([{ id: 'after-resync', discoveryType: 'baseline' }, { id: 'before-resync', discoveryType: 'baseline' }])
    expect(notified).toHaveLength(0)
    engine.stop()
  })

  it('adds listings accumulated while offline to activity without emitting notifications', async () => {
    const source = new FakeSource()
    const store = new MemoryStore()
    const subscription: Subscription = {
      id: 'persisted-task',
      keyword: '相机',
      excludeKeyword: '',
      initialDisplayCount: 2,
      monitorUpdates: true,
      windowsNotificationsEnabled: true,
      enabled: true,
      intervalMs: 1_000,
      createdAt: Date.now() - 60_000,
      status: 'watching',
      consecutiveErrors: 0
    }
    store.state.subscriptions = [subscription]
    store.state.seenBySubscription[subscription.id] = ['before-shutdown']
    store.state.baselineReadyBySubscription[subscription.id] = true
    source.items = [item('while-offline'), item('before-shutdown')]
    const engine = new MonitorEngine(source, store)
    const notified: MercariItem[] = []

    await engine.start()
    engine.stop()
    engine.on('newItem', (value) => notified.push(value))
    await engine.checkNow(subscription.id)

    expect(notified).toHaveLength(0)
    expect(engine.snapshot().recentItems).toMatchObject([{ id: 'while-offline', discoveryType: 'offline' }])
    expect(store.state.seenBySubscription[subscription.id]).toContain('while-offline')

    source.items = [item('after-restart'), ...source.items]
    await engine.checkNow(subscription.id)
    expect(notified.map((value) => value.id)).toEqual(['after-restart'])
    engine.stop()
  })

  it('can remove a subscription together with its related activity', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    source.items = [item('m1'), item('m2')]
    await engine.start()
    const snapshot = await engine.add({ keyword: '相机', initialDisplayCount: 2 })
    const subscriptionId = snapshot.subscriptions[0].id
    await engine.checkNow(subscriptionId)
    expect(engine.snapshot().recentItems).toHaveLength(2)
    await engine.remove(subscriptionId, true)
    expect(engine.snapshot().recentItems).toHaveLength(0)
    engine.stop()
  })

  it('filters excluded titles locally before recording baseline activity', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    source.items = [
      { ...item('bag'), name: 'ルイヴィトン キーポル バンドリエール 50' },
      { ...item('goods'), name: 'BanG Dream! 公式グッズ' }
    ]
    await engine.start()

    const snapshot = await engine.add({ keyword: 'バンドリ', excludeKeyword: 'バンドリーノ、バンドリエール', initialDisplayCount: 2 })
    await engine.checkNow(snapshot.subscriptions[0].id)

    expect(engine.snapshot().recentItems.map((value) => value.id)).toEqual(['goods'])
    engine.stop()
  })

  it('removes matching existing activity when exclusions are updated', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    source.items = [
      { ...item('shoes'), name: 'バンドリーノ レディースシューズ' },
      { ...item('goods'), name: 'BanG Dream! 公式グッズ' }
    ]
    await engine.start()
    const snapshot = await engine.add({ keyword: 'バンドリ', initialDisplayCount: 2 })
    const subscriptionId = snapshot.subscriptions[0].id
    await engine.checkNow(subscriptionId)

    await engine.update(subscriptionId, { excludeKeyword: 'バンドリーノ' })

    expect(engine.snapshot().recentItems.map((value) => value.id)).toEqual(['goods'])
    engine.stop()
  })

  it('ignores new items whose product image cannot be accessed', async () => {
    const source = new FakeSource()
    source.items = [item('m1')]
    const engine = new MonitorEngine(source, new MemoryStore())
    await engine.start()
    const snapshot = await engine.add({ keyword: '相机', initialDisplayCount: 2 })
    await engine.checkNow(snapshot.subscriptions[0].id)
    source.items = [item('m-broken'), ...source.items]
    source.inaccessible.add('m-broken')
    await engine.checkNow(snapshot.subscriptions[0].id)
    expect(engine.snapshot().recentItems.some((value) => value.id === 'm-broken')).toBe(false)
    engine.stop()
  })

  it('enforces separately configurable 100 ms and 500 ms task quotas', async () => {
    const engine = new MonitorEngine(new FakeSource(), new MemoryStore())
    await engine.start()
    await engine.updateSettings({ maxUltraFastSubscriptions: 2, maxFastSubscriptions: 2 })
    const ultraOne = await engine.add({ keyword: '极速一', intervalMs: 100 })
    await engine.add({ keyword: '极速二', intervalMs: 100 })
    await expect(engine.add({ keyword: '极速三', intervalMs: 100 })).rejects.toThrow('0.1 秒极速模式配额已满')
    await engine.update(ultraOne.subscriptions.find((item) => item.keyword === '极速一')!.id, { enabled: false, status: 'paused' })
    await expect(engine.add({ keyword: '极速三', intervalMs: 100 })).resolves.toBeDefined()
    await engine.add({ keyword: '快速一', intervalMs: 500 })
    await engine.add({ keyword: '快速二', intervalMs: 500 })
    await expect(engine.add({ keyword: '快三', intervalMs: 500 })).rejects.toThrow('0.5 秒快速模式配额已满')
    await expect(engine.add({ keyword: '普通', intervalMs: 1_000 })).resolves.toBeDefined()
    await expect(engine.updateSettings({ maxUltraFastSubscriptions: 1 })).rejects.toThrow('当前有 2 个关键词使用 0.1 秒极速模式')
    engine.stop()
  })

  it('bulk-updates ordinary intervals and notification flags but rejects fast modes', async () => {
    const engine = new MonitorEngine(new FakeSource(), new MemoryStore())
    await engine.start()
    await engine.add({ keyword: '批量一', intervalMs: 1_000 })
    await engine.add({ keyword: '批量二', intervalMs: 2_000 })

    await engine.updateAll({ intervalMs: 5_000, monitorUpdates: false, windowsNotificationsEnabled: false })
    expect(engine.snapshot().subscriptions).toHaveLength(2)
    expect(engine.snapshot().subscriptions.every((item) => item.intervalMs === 5_000 && !item.monitorUpdates && !item.windowsNotificationsEnabled)).toBe(true)

    await expect(engine.updateAll({ intervalMs: 500 })).rejects.toThrow('0.1/0.5 秒模式请在对应关键词中单独设置')
    expect(engine.snapshot().subscriptions.every((item) => item.intervalMs === 5_000)).toBe(true)
    engine.stop()
  })

  it('keeps unlimited distinct from disabled when adding, switching and resuming tasks', async () => {
    const engine = new MonitorEngine(new FakeSource(), new MemoryStore())
    await engine.start()
    try {
      await engine.updatePreferences({ maxUltraFastSubscriptions: 'unlimited', maxFastSubscriptions: 0 })
      await expect(engine.add({ keyword: 'disabled', intervalMs: 500 })).rejects.toThrow('配额已满')
      for (let i = 0; i < 22; i++) await engine.add({ keyword: 'test' + i, intervalMs: 100 })
      const id = engine.snapshot().subscriptions[0].id
      await engine.update(id, { enabled: false })
      await engine.update(id, { enabled: true })
      await expect(engine.updatePreferences({ maxUltraFastSubscriptions: 20 })).rejects.toThrow('22 个关键词')
      expect(engine.settings().maxUltraFastSubscriptions).toBe('unlimited')
      await engine.updatePreferences({ maxFastSubscriptions: 'unlimited' })
      for (const row of engine.snapshot().subscriptions) await engine.update(row.id, { intervalMs: 500 })
      await engine.updatePreferences({ maxUltraFastSubscriptions: 0 })
      await expect(engine.update(id, { intervalMs: 100 })).rejects.toThrow('配额已满')
      expect(engine.snapshot().subscriptions.every(row => row.enabled && row.intervalMs === 500)).toBe(true)
    } finally { engine.stop() }
  })

  it('persists a manually arranged subscription order', async () => {
    const engine = new MonitorEngine(new FakeSource(), new MemoryStore())
    await engine.start()
    await engine.add({ keyword: '第一' })
    await engine.add({ keyword: '第二' })
    const ids = engine.snapshot().subscriptions.map((subscription) => subscription.id)

    await engine.reorder([...ids].reverse())

    expect(engine.snapshot().subscriptions.map((subscription) => subscription.id)).toEqual([...ids].reverse())
    await expect(engine.reorder([ids[0]])).rejects.toThrow('排序数据无效')
    engine.stop()
  })

  it('refreshes enabled tasks together while skipping paused tasks', async () => {
    const source = new FakeSource()
    source.items = [item('refresh')]
    const engine = new MonitorEngine(source, new MemoryStore())
    await engine.start()
    const first = await engine.add({ keyword: '刷新一', intervalMs: 1_000 })
    const second = await engine.add({ keyword: '刷新二', intervalMs: 1_000 })
    const pausedId = first.subscriptions.find((item) => item.keyword === '刷新一')!.id
    await engine.update(pausedId, { enabled: false, status: 'paused' })
    const result = await engine.checkAllNow()

    expect(result).toEqual({ requested: 1, skipped: 1 })
    expect(engine.snapshot().subscriptions.find((item) => item.id === pausedId)?.lastSuccessAt).toBeUndefined()
    expect(engine.snapshot().subscriptions.find((item) => item.id === second.subscriptions.find((item) => item.keyword === '刷新二')?.id)?.lastSuccessAt).toBeDefined()
    engine.stop()
  })

  it('retries a new item after a temporary image validation failure', async () => {
    const source = new FakeSource()
    source.items = [item('m1')]
    const engine = new MonitorEngine(source, new MemoryStore())
    const notified: MercariItem[] = []
    await engine.start()
    engine.on('newItem', (value) => notified.push(value))
    const snapshot = await engine.add({ keyword: '相机', initialDisplayCount: 1 })
    await engine.checkNow(snapshot.subscriptions[0].id)

    source.items = [item('m2'), item('m1')]
    source.inaccessible.add('m2')
    await engine.checkNow(snapshot.subscriptions[0].id)
    expect(notified).toHaveLength(0)

    source.inaccessible.delete('m2')
    await engine.checkNow(snapshot.subscriptions[0].id)
    expect(notified.map((value) => value.id)).toEqual(['m2'])
    engine.stop()
  })

  it('records key monitor events in the persisted runtime log', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    source.items = [item('baseline')]
    await engine.start()
    const snapshot = await engine.add({ keyword: '相机', initialDisplayCount: 1 })
    await engine.checkNow(snapshot.subscriptions[0].id)

    expect(engine.snapshot().logs.map((entry) => entry.message)).toEqual(expect.arrayContaining([
      expect.stringContaining('已添加关键词监控：相机'),
      expect.stringContaining('已建立首次基线：相机')
    ]))
    engine.stop()
  })

  it('never shows sold listings when creating a baseline', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    source.items = [
      { ...item('sold-newest'), createdAt: 5, status: 'ITEM_STATUS_SOLD_OUT' },
      { ...item('sold-next'), createdAt: 4, status: 'ITEM_STATUS_SOLD_OUT' },
      { ...item('active-one'), createdAt: 3 },
      { ...item('active-two'), createdAt: 2 }
    ]
    await engine.start()
    const snapshot = await engine.add({ keyword: '相机', initialDisplayCount: 3 })
    await engine.checkNow(snapshot.subscriptions[0].id)

    expect(engine.snapshot().recentItems.map((value) => value.id)).toEqual(['active-one', 'active-two'])
    engine.stop()
  })

  it('retries an empty initial baseline without announcing old items as new', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    const notified: MercariItem[] = []
    source.items = [item('m1')]
    source.inaccessible.add('m1')
    await engine.start()
    engine.on('newItem', (value) => notified.push(value))
    const snapshot = await engine.add({ keyword: '相机', initialDisplayCount: 1 })
    await engine.checkNow(snapshot.subscriptions[0].id)
    expect(engine.snapshot().recentItems).toHaveLength(0)

    source.inaccessible.delete('m1')
    await engine.checkNow(snapshot.subscriptions[0].id)
    expect(engine.snapshot().recentItems[0]).toMatchObject({ id: 'm1', discoveryType: 'baseline' })
    expect(notified).toHaveLength(0)
    engine.stop()
  })

  it('remembers delayed old search results without announcing them as new', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    const notified: MercariItem[] = []
    source.items = [{ ...item('baseline'), createdAt: Math.floor(Date.now() / 1_000) }]
    await engine.start()
    engine.on('newItem', (value) => notified.push(value))
    const snapshot = await engine.add({ keyword: '相机', initialDisplayCount: 1 })
    await engine.checkNow(snapshot.subscriptions[0].id)

    source.items = [
      { ...item('old-delayed'), createdAt: Math.floor((Date.now() - 24 * 60 * 60_000) / 1_000) },
      { ...item('fresh'), createdAt: Math.floor(Date.now() / 1_000) },
      ...source.items
    ]
    await engine.checkNow(snapshot.subscriptions[0].id)
    await engine.checkNow(snapshot.subscriptions[0].id)

    expect(notified.map((value) => value.id)).toEqual(['fresh'])
    expect(engine.snapshot().recentItems.some((value) => value.id === 'old-delayed')).toBe(false)
    engine.stop()
  })

  it('cools down only the blocked keyword after a Mercari access-limit response', async () => {
    const source = new FakeSource()
    source.items = [item('baseline')]
    const engine = new MonitorEngine(source, new MemoryStore())
    await engine.start()
    const snapshot = await engine.add({ keyword: '相机', initialDisplayCount: 1 })
    const subscriptionId = snapshot.subscriptions[0].id
    await engine.checkNow(subscriptionId)

    source.searchError = new Error('Mercari API 429: too many requests')
    await engine.checkNow(subscriptionId)

    expect(engine.snapshot().subscriptions[0]).toMatchObject({
      status: 'backoff',
      error: expect.stringContaining('暂时限制访问')
    })
    expect(engine.snapshot().subscriptions[0].cooldownUntil).toBeGreaterThan(Date.now() + 14 * 60_000)
    engine.stop()
  })

  it('keeps an error visible until a later check succeeds', async () => {
    const source = new FakeSource()
    source.items = [item('baseline')]
    const engine = new MonitorEngine(source, new MemoryStore())
    await engine.start()
    const snapshot = await engine.add({ keyword: '超时测试', initialDisplayCount: 1 })
    const subscriptionId = snapshot.subscriptions[0].id
    await engine.checkNow(subscriptionId)

    source.searchError = new Error('fetch timeout')
    await engine.checkNow(subscriptionId)
    expect(engine.snapshot().subscriptions[0]).toMatchObject({ status: 'backoff', error: 'fetch timeout' })

    source.searchError = undefined
    await engine.checkNow(subscriptionId)
    expect(engine.snapshot().subscriptions[0]).toMatchObject({ status: 'watching', error: undefined })
    engine.stop()
  })

  it('surfaces a newly observed old listing when it was edited after monitoring began', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    const notified: MercariItem[] = []
    source.items = [{ ...item('baseline'), createdAt: Math.floor(Date.now() / 1_000) }]
    await engine.start()
    engine.on('newItem', (value) => notified.push(value))
    const snapshot = await engine.add({ keyword: '相机', initialDisplayCount: 1, monitorUpdates: true })
    await engine.checkNow(snapshot.subscriptions[0].id)

    source.items = [
      { ...item('old-but-edited'), createdAt: 1, updatedAt: Math.floor(Date.now() / 1_000) },
      ...source.items
    ]
    await engine.checkNow(snapshot.subscriptions[0].id)

    expect(engine.snapshot().recentItems[0]).toMatchObject({
      id: 'old-but-edited',
      discoveryType: 'updated',
      updateSummary: '旧商品在监控开始后被编辑，首次进入搜索结果'
    })
    expect(notified).toHaveLength(1)
    expect(notified[0]).toMatchObject({ id: 'old-but-edited', discoveryType: 'updated' })
    engine.stop()
  })

  it('adds a visible old-listing update when update monitoring is enabled', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    const notified: MercariItem[] = []
    source.items = [{ ...item('old-item'), createdAt: 1, updatedAt: 100 }]
    await engine.start()
    engine.on('newItem', (value) => notified.push(value))
    const snapshot = await engine.add({ keyword: '相机', initialDisplayCount: 1, monitorUpdates: true })
    await engine.checkNow(snapshot.subscriptions[0].id)

    source.items = [{ ...item('old-item'), createdAt: 1, updatedAt: 200, price: 200 }]
    await engine.checkNow(snapshot.subscriptions[0].id)

    expect(engine.snapshot().recentItems[0]).toMatchObject({ id: 'old-item', discoveryType: 'updated', updatedAt: 200, updateSummary: '价格 ¥1,000 → ¥200' })
    expect(notified[0]).toMatchObject({ id: 'old-item', discoveryType: 'updated', updateSummary: '价格 ¥1,000 → ¥200' })
    engine.stop()
  })

  it('marks a favorite as sold and emits a status update when its detail becomes sold out', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    const updates: Array<{ sold: boolean }> = []
    source.details.set('m1', { ...item('m1'), status: 'ITEM_STATUS_SOLD_OUT' })
    await engine.start()
    engine.on('favoriteUpdate', (update) => updates.push({ sold: update.sold }))

    await engine.addFavorite(item('m1'))

    await vi.waitFor(() => expect(engine.snapshot().favorites[0].status).toBe('ITEM_STATUS_SOLD_OUT'))
    expect(updates).toEqual([{ sold: true }])
    engine.stop()
  })

  it('stops polling a favorite after it has been marked sold', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    source.details.set('m1', { ...item('m1'), status: 'ITEM_STATUS_SOLD_OUT' })
    await engine.start()
    await engine.addFavorite(item('m1'))
    await vi.waitFor(() => expect(engine.snapshot().favorites[0].status).toBe('ITEM_STATUS_SOLD_OUT'))
    const requestsAfterSale = source.detailRequests
    await (engine as unknown as { checkFavorites(): Promise<void> }).checkFavorites()
    expect(source.detailRequests).toBe(requestsAfterSale)
    engine.stop()
  })

  it('treats Mercari trading status as sold for a favorite', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    const updates: Array<{ sold: boolean }> = []
    source.details.set('m1', { ...item('m1'), status: 'trading' })
    await engine.start()
    engine.on('favoriteUpdate', (update) => updates.push({ sold: update.sold }))

    await engine.addFavorite(item('m1'))

    await vi.waitFor(() => expect(engine.snapshot().favorites[0].status).toBe('trading'))
    expect(updates).toEqual([{ sold: true }])
    engine.stop()
  })

  it('retains up to 200 records per keyword while capping only the aggregate feed', async () => {
    const store = new MemoryStore()
    const records = (subscriptionId: string, count: number): MercariItem[] => Array.from({ length: count }, (_, index) => ({
      ...item(`${subscriptionId}-${index}`), subscriptionId, keyword: subscriptionId
    }))
    store.state.recentItems = [...records('keyword-a', 200), ...records('keyword-b', 100), ...records('keyword-c', 1)]
    const engine = new MonitorEngine(new FakeSource(), store)
    await engine.start()

    const snapshot = engine.snapshot()
    const recent = snapshot.recentItems
    expect(recent).toHaveLength(301)
    expect(snapshot.globalRecentItems).toHaveLength(300)
    expect(recent.filter((value) => value.subscriptionId === 'keyword-a')).toHaveLength(200)
    expect(recent.filter((value) => value.subscriptionId === 'keyword-b')).toHaveLength(100)
    expect(recent.filter((value) => value.subscriptionId === 'keyword-c')).toHaveLength(1)
    engine.stop()
  })

  it('can run 100 one-second keyword checks concurrently without losing a task', async () => {
    const source = new FakeSource()
    source.items = [item('baseline')]
    const engine = new MonitorEngine(source, new MemoryStore())
    await engine.start()
    const ids: string[] = []
    for (let index = 0; index < 100; index += 1) {
      const snapshot = await engine.add({ keyword: `负载测试-${index}`, intervalMs: 1_000, initialDisplayCount: 1 })
      ids.push(snapshot.subscriptions[0].id)
    }
    // The test invokes every check explicitly so its result does not depend
    // on wall-clock timer precision in CI.
    engine.stop()
    await Promise.all(ids.map((id) => engine.checkNow(id)))

    const snapshot = engine.snapshot()
    expect(snapshot.subscriptions).toHaveLength(100)
    expect(snapshot.subscriptions.every((subscription) => subscription.lastSuccessAt && !subscription.error)).toBe(true)
    expect(snapshot.recentItems).toHaveLength(100)
    engine.stop()
  })
})

async function watching(intervalMs = 10_000) {
  const source = new FakeSource()
  const store = new MemoryStore()
  const engine = new MonitorEngine(source, store)
  source.items = [{ ...item('original'), updatedAt: 10 }]
  await engine.start()
  const id = (await engine.add({ keyword: '相机', intervalMs })).subscriptions[0].id
  await engine.checkNow(id)
  const events: MercariItem[] = []
  engine.on('newItem', value => events.push(value))
  return { source, store, engine, id, events }
}

it('delivers a validated listing before a slower sibling and preserves search order in activity', async () => {
  const { engine, source, id, events } = await watching()
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  source.items = [item('slow'), item('fast'), item('fast')]
  source.getItem = async value => {
    if (value.id === 'slow') await pending
    return value
  }
  const check = engine.checkNow(id)
  try {
    await new Promise(resolve => setImmediate(resolve))
    expect(events.map(value => value.id)).toEqual(['fast'])
  } finally {
    release()
    await check
    engine.stop()
  }
  expect(events.map(value => value.id)).toEqual(['fast', 'slow'])
  expect(engine.snapshot().recentItems.map(value => value.id)).toEqual(['slow', 'fast', 'original'])
})

it('retries an edit whose image timed out without consuming its price change', async () => {
  const { engine, source, id, events } = await watching()
  source.items = [{ ...item('original'), updatedAt: 11, price: 900 }]
  source.inaccessible.add('original')
  await engine.checkNow(id)
  source.inaccessible.clear()
  await engine.checkNow(id)
  await engine.checkNow(id)
  expect(events.map(entry => entry.updateSummary)).toEqual(['价格 ¥1,000 → ¥900'])
  engine.stop()
})

it('retries offline images silently while still alerting on newer arrivals', async () => {
  const { engine, source, id, store } = await watching()
  engine.stop()
  const resumed = new MonitorEngine(source, store)
  const events: string[] = []
  resumed.on('newItem', value => events.push(value.id))
  await resumed.start()
  source.items = [item('offline')]
  source.inaccessible.add('offline')
  await resumed.checkNow(id)
  source.items.unshift(item('live'))
  source.inaccessible.clear()
  await resumed.checkNow(id)
  expect(events).toEqual(['live'])
  expect(resumed.snapshot().recentItems.find(value => value.id === 'offline')?.discoveryType).toBe('offline')
  resumed.stop()
})

it.each(['remove', 'exclude', 'pause'])('discards stale detail after %s', async action => {
  const { engine, source, id, events } = await watching()
  source.items = [item('incoming')]
  source.getItem = async value => {
    if (action === 'remove') await engine.remove(id, true)
    if (action === 'exclude') await engine.update(id, { excludeKeyword: 'incoming' })
    if (action === 'pause') await engine.update(id, { enabled: false })
    return value
  }
  await engine.checkNow(id)
  expect(events).toHaveLength(0)
  expect(engine.snapshot().recentItems.some(entry => entry.id === 'incoming')).toBe(false)
  if (action === 'remove') expect(engine.snapshot().subscriptions).toHaveLength(0)
  engine.stop()
})

it('checks exclusions and prices after enrichment', async () => {
  const { engine, source, id, events } = await watching()
  await engine.update(id, { excludeKeyword: 'broken', maxPrice: 1500 })
  source.items = [item('a'), item('b')]
  source.getItem = async value => value.id === 'a' ? { ...value, name: 'broken' } : { ...value, price: 1600 }
  await engine.checkNow(id)
  expect(events).toHaveLength(0)
  engine.stop()
})

it.each([401, 403, 429])('keeps all refresh paths in cooldown after HTTP %i', async status => {
  const { source, engine, id } = await watching()
  source.searchError = new Error('Mercari API ' + status)
  await engine.checkNow(id)
  const calls = source.includeSoldRequests.length
  source.searchError = undefined
  await engine.checkNow(id)
  await engine.resyncInitialResults(id)
  expect(await engine.checkAllNow()).toEqual({ requested: 0, skipped: 1 })
  expect(source.includeSoldRequests).toHaveLength(calls)
  expect(engine.snapshot().initialSyncingSubscriptionIds).toEqual([])
  expect(engine.snapshot().subscriptions[0].cooldownUntil).toBeGreaterThan(Date.now())
  engine.stop()
})

it('skips full saves and snapshots for a quiet check but persists an actual change', async () => {
  const { engine, source, store, id } = await watching()
  const save = vi.spyOn(store, 'save')
  const snapshot = vi.fn()
  engine.on('snapshot', snapshot)
  await engine.checkNow(id)
  expect(save).not.toHaveBeenCalled()
  expect(snapshot).not.toHaveBeenCalled()
  source.items.push(item('fresh'))
  await engine.checkNow(id)
  expect(store.state.recentItems[0].id).toBe('fresh')
  expect(snapshot).toHaveBeenCalled()
  engine.stop()
})

it('schedules from the last start, skips missed slots and never overlaps', async () => {
  vi.useFakeTimers()
  try {
    const { engine, source } = await watching(100)
    const starts: number[] = []
    const start = Date.now()
    source.search = async () => {
      starts.push(Date.now() - start)
      await new Promise(resolve => setTimeout(resolve, starts.length === 1 ? 40 : 150))
      return []
    }
    await vi.advanceTimersByTimeAsync(405)
    expect(starts).toEqual([100, 200, 400])
    engine.stop()
  } finally { vi.useRealTimers() }
})

it('adds and updates a QQ account without losing another account on restart', async () => {
  const { engine, source, store } = await watching()
  const account = { id: 'new', appId: '100', enabled: false, targets: [], commandPanelIds: {} }
  await engine.saveQQBot(account)
  await engine.saveQQBot({ ...account, id: 'second', appId: '200' })
  await engine.saveQQBot({ ...account, appId: '123' })
  engine.stop()
  const resumed = new MonitorEngine(source, store)
  await resumed.start()
  expect(resumed.settings().qqBots.map(bot => bot.appId)).toEqual(['123', '200'])
  resumed.stop()
})

it('persists the price display across engine restarts without editing monitored values or syncing it', async () => {
  const { engine, source, store } = await watching()
  const before = engine.backupData(false)
  const changed = vi.fn()
  engine.on('configChanged', changed)
  await engine.updatePreferences({ priceDisplay: 'cny' })
  await expect(engine.updatePreferences({ priceDisplay: 'retired' as 'dual' })).rejects.toThrow('价格显示方式无效')
  expect(engine.backupData(false)).toEqual(before)
  expect(changed).not.toHaveBeenCalled()
  expect(engine.snapshot().settings.priceDisplay).toBe('cny')
  engine.stop()
  const reopened = new MonitorEngine(source, store)
  await reopened.start()
  expect(reopened.snapshot().settings.priceDisplay).toBe('cny')
  reopened.stop()
})

it('rejects channel changes from the general preferences IPC path', async () => {
  const { engine } = await watching()
  const patch = { soundEnabled: false, bark: { ...engine.settings().bark, enabled: true } }
  await expect(engine.updatePreferences(patch)).rejects.toThrow()
  expect(engine.settings().bark.enabled).toBe(false)
  await engine.updatePreferences({ soundEnabled: false })
  expect(engine.settings().soundEnabled).toBe(false)
  engine.stop()
})

it('overlaps image and detail requests, sharing only in-flight work between subscriptions', async () => {
  const { engine, source, id, events } = await watching()
  const second = (await engine.add({ keyword: 'camera', intervalMs: 10_000 })).subscriptions[0].id
  await engine.checkNow(second)
  source.items = [{ ...item('same'), thumbnail: 'https://static.mercdn.net/example.jpg' }]
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const details = vi.fn(async (value: MercariItem) => { await gate; return value })
  const images = vi.fn(async () => { await gate; return true })
  source.getItem = details
  source.isImageAccessible = images
  const checks = Promise.all([engine.checkNow(id), engine.checkNow(second)])
  try {
    await new Promise(resolve => setImmediate(resolve))
    expect(images).toHaveBeenCalledTimes(1)
    expect(details).toHaveBeenCalledTimes(1)
    expect(events).toHaveLength(0)
  } finally {
    release()
    await checks
    engine.stop()
  }
  expect(events).toHaveLength(1)
  const matches = engine.snapshot().recentItems.filter(entry => entry.id === 'same')
  expect(matches.map(entry => entry.keyword).sort()).toEqual(['camera', '相机'])
  expect(new Set(matches.map(entry => entry.subscriptionId))).toEqual(new Set([id, second]))
})

it('validates the final thumbnail when the detail has a different image', async () => {
  const { engine, source, id, events } = await watching()
  source.items = [{ ...item('changed'), thumbnail: 'https://static.mercdn.net/first.jpg' }]
  source.getItem = async value => ({ ...value, thumbnail: 'https://static.mercdn.net/last.jpg' })
  source.isImageAccessible = async value => !value.thumbnail.endsWith('last.jpg')
  await engine.checkNow(id)
  expect(events).toHaveLength(0)
  engine.stop()
})

it('stops a blocked detail lookup and keeps it in cooldown', async () => {
  const { engine, source, id, events } = await watching()
  source.items = [item('blocked')]
  source.getItem = async () => { throw new Error('Mercari item API 429') }
  await engine.checkNow(id)
  expect(events).toHaveLength(0)
  expect(engine.snapshot().subscriptions[0].cooldownUntil).toBeGreaterThan(Date.now())
  engine.stop()
})

it('restores the account list if saving a QQ account fails', async () => {
  const { engine, store } = await watching()
  vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk full'))
  await expect(engine.saveQQBot({ id: 'new', appId: '100', enabled: false, targets: [], commandPanelIds: {} })).rejects.toThrow('disk full')
  expect(engine.settings().qqBots).toEqual([])
  engine.stop()
})

it('retries a failed state save on the next quiet poll without repeating the alert', async () => {
  const { engine, source, store, id, events } = await watching()
  source.items = [{ ...item('write-failed'), updatedAt: 20 }]
  vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk unavailable'))
  await expect(engine.checkNow(id)).rejects.toThrow('disk unavailable')
  await engine.checkNow(id)
  expect(store.state.seenBySubscription[id]).toContain('write-failed')
  expect(events).toHaveLength(1)
  engine.stop()
})

it('keeps a slow result off the feed after deleting a task during image validation', async () => {
  const { engine, source, id, events, store } = await watching()
  source.items = [item('late')]
  source.isImageAccessible = async () => {
    await engine.remove(id, true)
    return true
  }
  await engine.checkNow(id)
  expect(events).toHaveLength(0)
  expect(store.state.seenBySubscription[id]).toBeUndefined()
  expect(engine.snapshot().recentItems).toHaveLength(0)
  engine.stop()
})

it('keeps the normal delay after a network error and resumes after cooldown expires', async () => {
  vi.useFakeTimers()
  try {
    const { engine, source } = await watching(100)
    source.searchError = new Error('network timeout')
    await vi.advanceTimersByTimeAsync(299)
    expect(source.includeSoldRequests).toHaveLength(2)
    source.searchError = new Error('Mercari API 429')
    await vi.advanceTimersByTimeAsync(1)
    source.searchError = undefined
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1)
    expect(source.includeSoldRequests).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(source.includeSoldRequests).toHaveLength(4)
    expect(engine.snapshot().subscriptions[0].status).toBe('watching')
    engine.stop()
  } finally { vi.useRealTimers() }
})

describe('search mode lifecycle', () => {
  it('uses title matching, retains activity on mode switch and never replays the initial page', async () => {
    const { engine, source, store, events, id } = await watching()
    await engine.update(id, { searchMode: 'category', categoryId: 1289 })
    source.items = [{ ...item('initial'), name: '相机 本体' }, item('unrelated')]
    await engine.checkNow(id)
    expect(events).toEqual([])
    expect(engine.snapshot().recentItems.map(x => x.id)).toEqual(['initial', 'original'])
    source.items = [{ ...item('new'), name: '相机' }, item('unrelated')]
    await engine.checkNow(id)
    await engine.checkNow(id)
    expect(events.map(x => x.id)).toEqual(['new'])
    await engine.update(id, { searchMode: 'web' })
    await engine.checkNow(id)
    expect(events).toHaveLength(1)
    expect(store.state.subscriptions[0].categoryId).toBeUndefined()
    engine.stop()
    const resumed = new MonitorEngine(source, store)
    await resumed.start()
    expect(resumed.snapshot().subscriptions[0].searchMode).toBe('web')
    resumed.stop()
  })

  it('rejects invalid categories and unknown modes without changing the active task', async () => {
    const { engine, id } = await watching()
    await expect(engine.update(id, { searchMode: 'category', categoryId: 0 })).rejects.toThrow()
    await expect(engine.add({ keyword: 'x', searchMode: 'hybrid' as never })).rejects.toThrow()
    expect(engine.snapshot().subscriptions[0].searchMode).toBe('normal')
    engine.stop()
  })

  it('does not swallow a first new matching title after an empty category baseline', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    await engine.start()
    const id = (await engine.add({ keyword: 'ＡＢＣ　卡', searchMode: 'category', categoryId: 1289 })).subscriptions[0].id
    source.items = [item('other')]
    await engine.checkNow(id)
    const notify = vi.fn()
    engine.on('newItem', notify)
    source.items = [{ ...item('match'), name: '卡片 abc' }, { ...item('skip'), name: 'abc' }]
    await engine.checkNow(id)
    expect(notify).toHaveBeenCalledOnce()
    engine.stop()
  })

  it('allows whole category monitoring with exclusions, prices and a silent baseline', async () => {
    const source = new FakeSource()
    const engine = new MonitorEngine(source, new MemoryStore())
    await engine.start()
    const id = (await engine.add({ keyword: '', searchMode: 'category', categoryId: 1289, excludeKeyword: 'skip', maxPrice: 1500 })).subscriptions[0].id
    source.items = [item('a')]
    await engine.checkNow(id)
    source.items = [item('skip'), item('b'), { ...item('c'), price: 1600 }]
    await engine.checkNow(id)
    expect(engine.snapshot().recentItems.map(x => x.id)).toEqual(['b', 'a'])
    await expect(engine.update(id, { searchMode: 'normal' })).rejects.toThrow()
    engine.stop()
  })
})

it('retains deduplication when an earlier item temporarily drops out of a switched mode', async () => {
  const { engine, source, events, id } = await watching()
  await engine.update(id, { searchMode: 'web' })
  source.items = [item('temporary')]
  await engine.checkNow(id)
  source.items = [item('original'), item('fresh')]
  await engine.checkNow(id)
  expect(events.map(entry => entry.id)).toEqual(['fresh'])
  engine.stop()
})

it('alerts on the first on-sale match after a sold-only category baseline', async () => {
  const source = new FakeSource()
  const engine = new MonitorEngine(source, new MemoryStore())
  await engine.start()
  try {
    const id = (await engine.add({ keyword: 'abc', searchMode: 'category', categoryId: 1289 })).subscriptions[0].id
    const events: string[] = []
    engine.on('newItem', row => events.push(row.id))
    source.items = [item('other'), { ...item('abc-old'), status: 'ITEM_STATUS_SOLD_OUT' }]
    await engine.checkNow(id)
    source.items = [item('abc-fresh')]
    await engine.checkNow(id)
    expect(events).toEqual(['abc-fresh'])
  } finally { engine.stop() }
})

it('continues live monitoring while initial images retry silently, even for a partial baseline', async () => {
  const source = new FakeSource()
  const engine = new MonitorEngine(source, new MemoryStore())
  await engine.start()
  try {
    for (const partial of [false, true]) {
      const id = (await engine.add({ keyword: 'photo-' + partial, initialDisplayCount: 2 })).subscriptions[0].id
      const events: string[] = []
      engine.on('newItem', row => { if (row.subscriptionId === id) events.push(row.id) })
      source.items = partial ? [item('missing'), item('ok')] : [item('missing')]
      source.inaccessible.add('missing')
      await engine.checkNow(id)
      expect(engine.snapshot().initialSyncingSubscriptionIds).not.toContain(id)
      source.items.unshift(item('live'))
      await engine.checkNow(id)
      source.inaccessible.clear()
      await engine.checkNow(id)
      expect(events).toEqual(['live'])
      expect(engine.snapshot().recentItems.filter(row => row.subscriptionId === id && row.id === 'missing'))
        .toMatchObject([{ discoveryType: 'baseline' }])
      await engine.remove(id)
    }
  } finally { engine.stop() }
})

it('does not replay a price change after a stale search response', async () => {
  const { engine, source, id, events } = await watching()
  try {
    for (const updatedAt of [11, 10, 11, 12]) {
      source.items = [{ ...item('original'), updatedAt, price: 2000 - updatedAt * 100 }]
      await engine.checkNow(id)
    }
    expect(events.map(event => event.updateSummary)).toEqual(['价格 ¥1,000 → ¥900', '价格 ¥900 → ¥800'])
  } finally { engine.stop() }
})

it('does not advertise sold or trading details as new, but still reports a known sale', async () => {
  const { engine, source, id, events } = await watching()
  try {
    source.items = [item('gone'), item('bought'), { ...item('original'), updatedAt: 11 }]
    for (const row of source.items) source.details.set(row.id, { ...row, status: row.id === 'bought' ? 'trading' : 'ITEM_STATUS_SOLD_OUT' })
    await engine.checkNow(id)
    await engine.checkNow(id)
    expect(events.map(row => [row.id, row.discoveryType])).toEqual([['original', 'updated']])
    expect(engine.snapshot().recentItems.map(row => row.id)).toEqual(['original'])
  } finally { engine.stop() }
})

it('stops the favorite batch on 429 and honors the cooldown across restarts and additions', async () => {
  vi.useFakeTimers()
  const source = new FakeSource()
  const store = new MemoryStore()
  store.state.favorites = ['a', 'b'].map(id => ({ ...item(id), addedAt: Date.now() }))
  let engine = new MonitorEngine(source, store)
  try {
    const calls: string[] = []
    source.getItem = async row => {
      calls.push(row.id)
      if (calls.length === 1) throw new Error('Mercari item API 429')
      return row
    }
    await engine.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toEqual(['a'])
    engine.stop()
    engine = new MonitorEngine(source, store)
    await engine.start()
    await engine.addFavorite(item('c'))
    await vi.advanceTimersByTimeAsync(899999)
    expect(calls).toEqual(['a'])
    await vi.advanceTimersByTimeAsync(1)
    // New and skipped favorites go first, ahead of the previous blocker.
    expect(calls).toEqual(['a', 'c', 'b', 'a'])
    expect(engine.snapshot().favorites.every(row => !row.error)).toBe(true)
  } finally { engine.stop(); vi.useRealTimers() }
})

it('rechecks old Shops sales and keeps monitoring temporary stockouts through restock and sale', async () => {
  vi.useFakeTimers()
  const source = new FakeSource()
  const store = new MemoryStore()
  const shop = { ...item('shop'), itemType: 'ITEM_TYPE_BEYOND', status: 'ITEM_STATUS_SOLD_OUT' }
  store.state.favorites = [{ ...shop, addedAt: 1 }]
  const engine = new MonitorEngine(source, store)
  const changes: string[] = []
  engine.on('favoriteUpdate', update => changes.push(update.sold ? 'sold' : update.stockChange ?? 'price'))
  try {
    source.details.set(shop.id, { ...shop, status: 'ITEM_STATUS_OUT_OF_STOCK' })
    await engine.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(engine.snapshot().favorites[0].status).toBe('ITEM_STATUS_OUT_OF_STOCK')
    for (const status of ['ITEM_STATUS_ON_SALE', 'ITEM_STATUS_OUT_OF_STOCK', 'ITEM_STATUS_OUT_OF_STOCK', 'ITEM_STATUS_ON_SALE', 'ITEM_STATUS_SOLD_OUT']) {
      source.details.set(shop.id, { ...shop, status })
      await vi.advanceTimersByTimeAsync(30000)
    }
    expect(changes).toEqual(['restocked', 'outOfStock', 'restocked', 'sold'])
    expect(engine.snapshot().favorites[0].status).toBe('ITEM_STATUS_SOLD_OUT')
    await vi.advanceTimersByTimeAsync(30000)
    expect(source.detailRequests).toBe(6)
  } finally { engine.stop(); vi.useRealTimers() }
})

it('commits a QQ subscription and its task together, and repairs an orphan on retry', async () => {
  const { engine, store } = await watching(100)
  const target = { id: 't', botId: 'bot', type: 'group' as const, label: '群', enabled: true, targetId: 'qq', keywords: [] }
  const keyword = { keyword: '相册', excludeKeywords: ['坏'] }
  try {
    await engine.saveQQBot({ id: 'bot', appId: '100', enabled: false, targets: [target], commandPanelIds: {} })
    await engine.updatePreferences({ defaultIntervalMs: 100 })
    await expect(engine.subscribeQQ(target, keyword)).rejects.toThrow('配额')
    expect(engine.settings().qqBots[0].targets[0].keywords).toEqual([])
    await engine.updatePreferences({ defaultIntervalMs: 1000 })
    vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk full'))
    await expect(engine.subscribeQQ(target, keyword)).rejects.toThrow('disk full')
    expect(engine.settings().qqBots[0].targets[0].keywords).toEqual([])
    expect(engine.snapshot().subscriptions).toHaveLength(1)
    await engine.subscribeQQ(target, keyword)
    expect(store.state.settings.qqBots[0].targets[0].keywords).toEqual([keyword])
    const added = store.state.subscriptions.find(row => row.keyword === keyword.keyword)!
    expect(added.searchMode).toBe('normal')
    await engine.remove(added.id)
    await engine.subscribeQQ(target, keyword)
    expect(store.state.subscriptions.filter(row => row.keyword === keyword.keyword)).toHaveLength(1)
    expect(store.state.settings.qqBots[0].targets[0].keywords).toEqual([keyword])
  } finally { engine.stop() }
})

describe('cross-keyword activity', () => {
  async function pair() {
    const fixture = await watching()
    const { engine, source } = fixture
    const second = (await engine.add({ keyword: 'B', intervalMs: 10_000, searchMode: 'web' })).subscriptions[0].id
    await engine.checkNow(second)
    source.items = [{ ...item('shared'), updatedAt: 10, name: 'AB' }]
    return { ...fixture, second }
  }

  it('merges baseline and live cards, announces immediately and keeps both filters', async () => {
    const { engine, id, second, events } = await pair()
    try {
      expect(engine.snapshot().globalRecentItems).toHaveLength(1)
      await engine.checkNow(id)
      expect(events).toHaveLength(1)
      await engine.checkNow(second)
      expect(events).toHaveLength(1)
      const s = engine.snapshot()
      expect(s.globalRecentItems).toHaveLength(2)
      expect(s.globalRecentItems[0].matchedKeywords?.sort()).toEqual(['B', '相机'])
      expect(s.recentItems.filter(x => x.id === 'shared')).toHaveLength(2)
      await engine.dismissRecentItem(id, 'shared')
      expect(engine.snapshot().globalRecentItems[0].matchedKeywords).toEqual(['B'])
      await engine.dismissRecentItem(null, 'original')
      expect(engine.snapshot().recentItems.map(x => x.id)).toEqual(['shared'])
    } finally { engine.stop() }
  })

  it('does not suppress different IDs, later edits or a genuine price restoration', async () => {
    const { engine, source, id, second, events } = await pair()
    try {
      source.items.push({ ...source.items[0], id: 'other' })
      await Promise.all([engine.checkNow(id), engine.checkNow(second)])
      expect(events.map(x => x.id).sort()).toEqual(['other', 'shared'])
      for (const [updatedAt, price] of [[11, 900], [12, 1000]]) {
        source.items = [{ ...source.items[0], updatedAt, price }]
        await Promise.all([engine.checkNow(second), engine.checkNow(id)])
      }
      expect(events.filter(x => x.discoveryType === 'updated').map(x => x.price)).toEqual([900, 1000])
    } finally { engine.stop() }
  })

  it('keeps QQ dormant while a later keyword can still enable desktop delivery', async () => {
    const { engine, id, second, source, events } = await pair()
    try {
      await engine.update(id, { windowsNotificationsEnabled: false })
      await engine.updateSettings({
        bark: { ...engine.settings().bark, enabled: true, devices: [{ id: 'phone', enabled: true, name: 'phone' }] },
        qqBots: [{ id: 'bot', appId: '1', commandPanelIds: {}, enabled: true, targets: [
          { id: 'g', botId: 'bot', type: 'group', targetId: 'g', enabled: true, label: 'group',
            keywords: ['相机', 'B'].map(keyword => ({ keyword, excludeKeywords: [] })) },
          { id: 'p', botId: 'bot', type: 'c2c', targetId: 'p', enabled: true, label: 'private',
            keywords: [{ keyword: 'B', excludeKeywords: [] }] }
        ] }]
      })
      const deliveries: string[] = []
      engine.on('delivery', (_, plan) => {
        if (plan.desktop) deliveries.push('desktop')
        for (const device of plan.devices) deliveries.push(device.id)
        for (const bot of plan.bots) deliveries.push(...bot.targets.map(target => target.targetId))
      })
      await engine.checkNow(id)
      expect(deliveries).toEqual(['phone'])
      expect(engine.snapshot().settings.qqBots).toEqual([])
      expect(engine.settings().qqBots[0].targets).toHaveLength(2)
      await engine.dismissRecentItem(null, 'shared')
      await engine.checkNow(second)
      expect(deliveries).toEqual(['phone', 'desktop'])
      expect(events).toHaveLength(1)
      deliveries.length = 0
      source.items = [{ ...source.items[0], updatedAt: 11, price: 800 }]
      await Promise.all([engine.checkNow(id), engine.checkNow(second)])
      expect(deliveries.sort()).toEqual(['desktop', 'phone'])
      expect(events.map(event => event.price)).toEqual([1000, 800])
    } finally { engine.stop() }
  })

  it('keeps reservations until the last task that saw the item is removed, independent of favorites', async () => {
    const { engine, id, second, store, source } = await pair()
    try {
      await Promise.all([engine.checkNow(id), engine.checkNow(second)])
      await engine.addFavorite(source.items[0], true)
      await engine.dismissRecentItem(null, 'shared')
      await engine.remove(id)
      expect(store.state.listingDeliveries['item:shared']).toMatchObject({ activity: 10, desktop: 10 })
      expect(store.state.seenBySubscription[second]).toContain('shared')
      await engine.remove(second)
      expect(store.state.listingDeliveries).toEqual({})
      expect(store.state.favorites.map(row => row.id)).toEqual(['shared'])
    } finally { engine.stop() }
  })

  it('preserves the first delivery across restart when the other keyword catches up later', async () => {
    const { engine, source, store, id, second } = await pair()
    await engine.checkNow(id)
    engine.stop()
    const resumed = new MonitorEngine(source, store)
    await resumed.start()
    try {
      const notify = vi.fn()
      resumed.on('newItem', notify)
      const late = source.items
      source.items = [item('original')]
      await resumed.checkNow(second)
      source.items = late
      await resumed.checkNow(second)
      expect(notify).not.toHaveBeenCalled()
      expect(resumed.snapshot().globalRecentItems[0].matchedKeywords).toHaveLength(2)
    } finally { resumed.stop() }
  })
})
