import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Favorites } from '../renderer/src/Catalog'
import type { FavoriteItem, FavoriteSnapshot, FavoriteUpdate, MercariItem } from '../shared/types'
import { MercariClient, parseSearchResponse, type ItemDetailSource } from './mercari-client'
import { MonitorEngine } from './monitor-engine'
import { defaultState, type PersistedState } from './store'
import { favoriteLabel, favoriteStatus } from '../renderer/src/favorite-status'

function row(id: string): FavoriteItem {
  return { id, name: id, price: 300, status: 'ON_SALE', addedAt: Date.now(), url: '', thumbnail: '' }
}

function listing(id: string): MercariItem {
  return { ...row(id), subscriptionId: 'stub', keyword: 'stub', detectedAt: Date.now() }
}

function deferred() {
  let resolve!: (value: MercariItem) => void
  let reject!: (error: Error) => void
  const promise = new Promise<MercariItem>((yes, no) => { resolve = yes; reject = no })
  return { resolve, reject, promise }
}

const engines: MonitorEngine[] = []
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

async function start(favorites: FavoriteItem[], read: ItemDetailSource['getItem']) {
  const disk = structuredClone(defaultState)
  disk.favorites = favorites
  const store = {
    load: async () => structuredClone(disk),
    save: async (value: PersistedState) => { Object.assign(disk, structuredClone(value)) }
  }
  const source = { search: async () => [], getItem: vi.fn(read) }
  const engine = new MonitorEngine(source, store)
  engines.push(engine)
  const changes: FavoriteUpdate[] = []
  const views: FavoriteSnapshot[] = []
  engine.on('favoriteUpdate', change => changes.push(change))
  engine.on('favoriteProgress', view => views.push(view))
  engine.on('snapshot', view => views.push(view))
  await engine.start()
  await tick()
  return { engine, disk, changes, views, calls: () => source.getItem.mock.calls.map(([item]) => item.id) }
}

describe('favorite checks', () => {
  it('publishes changes for an 83-item collection before a stuck Shops reader settles', async () => {
    const stall = deferred()
    const rows = Array.from({ length: 83 }, (_, i) => ({
      ...row(String(i)), ...(i < 23 ? { itemType: 'ITEM_TYPE_BEYOND' } : i >= 29 ? { status: 'trading' } : {})
    }))
    let active = 0
    let peak = 0
    let signal: AbortSignal | undefined
    const { engine, calls, changes, views, disk } = await start(rows, async (item, abort) => {
      active++
      peak = Math.max(peak, active)
      try {
        if (item.id === '0') {
          signal = abort
          return await stall.promise
        }
        await new Promise(resolve => setTimeout(resolve, 250))
        if (item.id === 'auction') return { ...item, isAuction: true, price: 750 }
        if (item.id === 'direct') return { ...item, status: 'trading' }
        return item
      } finally { active-- }
    })
    await tick(205)
    // Two rendered Shops pages should leave room for an ordinary API call.
    expect(calls()).toEqual(['0', '1', '23'])
    await engine.addFavorite(listing('direct'))
    await engine.addFavorite(listing('auction'))
    await engine.addFavorite(listing('auction'))
    engine.checkFavorites()
    await tick(800)
    expect(calls().slice(3, 6)).toEqual(['direct', '2', 'auction'])
    expect(views.at(-1)?.favorites.slice(0, 2)).toMatchObject([{ price: 750, previousPrice: 300 }, { status: 'trading' }])
    expect(views.at(-1)?.favoriteProgress?.checking).toContain('0')
    expect(changes.map(c => [c.priceChanged, c.sold])).toEqual([[false, true], [true, false]])
    await tick(16_200)
    expect(peak).toBe(3)
    expect(calls()).toHaveLength(31)
    expect(new Set(calls()).size).toBe(31)
    expect(signal?.aborted).toBe(true)
    expect(disk.favorites[2].error).toContain('超时')
    stall.resolve({ ...listing('0'), price: 5000, status: 'trading' })
    await tick()
    expect(engine.snapshot().favorites[2].price).toBe(300)
    expect(changes).toHaveLength(2)
  })

  it('keeps serving the old queue when new favorites arrive faster than checks finish', async () => {
    const initial = Array.from({ length: 12 }, (_, i) => row('old' + i))
    const { engine, calls } = await start(initial, async item => {
      await new Promise(resolve => setTimeout(resolve, 1000))
      return item
    })
    for (let i = 0; i < 55; i++) {
      await engine.addFavorite(listing('new' + i))
      await tick(200)
    }
    expect(calls().filter(id => id.startsWith('old'))).toEqual(initial.map(item => item.id))
    expect(calls().slice(0, 3)).toContain('new0')
    expect(new Set(calls()).size).toBe(calls().length)
  })

  it('requeues due items behind a backlog spanning multiple 30-second ticks', async () => {
    const initial = Array.from({ length: 26 }, (_, i) => row(String(i)))
    const { calls } = await start(initial, async item => {
      await new Promise(resolve => setTimeout(resolve, 8100))
      return item
    })
    await tick(75_000)
    expect(calls().slice(0, 26)).toEqual(initial.map(item => item.id))
    expect(calls().filter(id => id === '0')).toHaveLength(2)
  })

  it('coalesces overlapping manual checks, retries failures and skips terminal sales', async () => {
    const slow = deferred()
    let attempts = 0
    const { engine, changes, calls } = await start([row('first'), row('other'), { ...row('sold'), status: 'sold_out' }], async item => {
      if (item.id === 'first' && ++attempts === 1) return slow.promise
      return { ...item, price: 700 }
    })
    engine.checkFavorites('first')
    engine.checkFavorites()
    await tick(9000)
    expect(calls()).toEqual(['first', 'other'])
    expect(engine.snapshot().favorites[0].error).toContain('超时')
    engine.checkFavorites('first')
    engine.checkFavorites('first')
    await tick()
    expect(calls()).toEqual(['first', 'other', 'first'])
    expect(engine.snapshot().favorites[0]).toMatchObject({ price: 700, error: undefined })
    slow.reject(new Error('Mercari item API 429'))
    await tick()
    expect(engine.snapshot().favoritesCooldownUntil).toBeUndefined()
    engine.checkFavorites()
    await tick()
    expect(calls().slice(3).sort()).toEqual(['first', 'other'])
    expect(changes).toHaveLength(2)
  })

  it('isolates removed, replaced and stopped checks even if the source ignores abort', async () => {
    const first = deferred()
    const replacement = deferred()
    let calls = 0
    const { engine, changes } = await start([row('a')], () => ++calls === 1 ? first.promise : replacement.promise)
    await engine.removeFavorite('a')
    await engine.addFavorite(listing('a'))
    first.resolve({ ...listing('a'), status: 'trading' })
    await tick()
    expect(engine.snapshot().favoriteProgress?.checking).toEqual(['a'])
    expect(engine.snapshot().favorites[0].lastCheckedAt).toBeUndefined()
    engine.stop()
    replacement.reject(new Error('Mercari item API 403'))
    await tick(1_000_000)
    expect(engine.snapshot().favoritesCooldownUntil).toBeUndefined()
    expect(engine.snapshot().favorites[0].lastCheckedAt).toBeUndefined()
    expect(calls).toBe(2)
    expect(changes).toEqual([])
  })

  it.each([401, 403, 429])('persists HTTP %i cooldown, cancels siblings and gives skipped rows priority', async code => {
    const held = deferred()
    let sibling: AbortSignal | undefined
    const { engine, disk, calls, changes } = await start([row('a'), row('b'), row('c'), row('d')], async (item, signal) => {
      if (item.id === 'a') { sibling = signal; return held.promise }
      if (item.id === 'b') throw new Error('Mercari item API ' + code)
      return item
    })
    await tick(100)
    expect(sibling?.aborted).toBe(true)
    expect(disk.favoritesCooldownUntil).toBe(Date.now() + 900_000)
    expect(() => engine.checkFavorites()).toThrow('15 分钟')
    expect(() => engine.checkFavorites('c')).toThrow('15 分钟')
    await expect(engine.lookupFavorite(listing('link'))).rejects.toThrow('15 分钟')
    await engine.addFavorite(listing('new'))
    held.resolve({ ...listing('a'), status: 'trading' })
    await tick(899_999)
    expect(calls()).toEqual(['a', 'b'])
    expect(changes).toEqual([])
    await tick(1)
    expect(calls().slice(2)).toEqual(['new', 'a', 'c', 'd', 'b'])
    expect(disk.favoritesCooldownUntil).toBe(Date.now() + 900_000)
  })

  it('keeps a verified link result without issuing a second detail request', async () => {
    const { engine, calls } = await start([], async item => ({ ...item, price: 820 }))
    const result = await engine.lookupFavorite(listing('link'))
    await engine.addFavorite(result, true)
    await tick()
    expect(calls()).toEqual(['link'])
    expect(engine.snapshot().favorites[0]).toMatchObject({ price: 820, lastCheckedAt: Date.now(), lastSuccessAt: Date.now() })
  })

  it('shares verification with a simultaneous heart click and cancels pending link verification on stop', async () => {
    const held = deferred()
    const { engine, calls } = await start([], async item => item.id === 'link' ? held.promise : new Promise(() => {}))
    const verification = engine.lookupFavorite(listing('link'))
    await engine.addFavorite(listing('link'))
    held.resolve({ ...listing('link'), price: 850 })
    await verification
    expect(engine.snapshot().favorites[0].price).toBe(850)
    expect(calls()).toEqual(['link'])
    const lookups = ['a', 'b', 'c', 'd'].map(id => engine.lookupFavorite(listing(id)))
    engine.stop()
    expect((await Promise.allSettled(lookups)).every(result => result.status === 'rejected')).toBe(true)
    expect(calls()).not.toContain('d')
  })

  it.each(['grid', 'list'])('keeps %s check buttons outside the product link and disables them during cooldown', async view => {
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => key === 'favoritesView' ? view : null })
    const { engine } = await start([], async item => item)
    const snapshot = engine.snapshot()
    snapshot.favorites = [row('first'), { ...row('late'), lastCheckedAt: Date.now() - 91_000 }, { ...row('done'), status: 'sold_out' }]
    const render = () => renderToStaticMarkup(createElement(Favorites, { snapshot, action: async () => true }))
    const html = render()
    expect(html).toContain('products ' + view)
    expect(html).toContain('等待首检')
    expect(html).toContain('结果已过期')
    expect(html.match(/<\/button><button type="button" class="favorite-check"/g)).toHaveLength(2)
    expect(html).toContain('全部立即检查')
    snapshot.favoritesCooldownUntil = Date.now() + 900_000
    const cooling = render()
    expect(cooling).toContain('访问受限')
    expect(cooling.match(/class="favorite-check" disabled/g)).toHaveLength(2)
  })

  it('does not present unchecked or stale rows as currently available', () => {
    const now = Date.now()
    const item = row('a')
    expect(favoriteStatus(item, now)).toBe('unknown')
    expect(favoriteLabel(item, now, false)).toBe('等待首检')
    expect(favoriteLabel(item, now, true)).toBe('检查中')
    item.lastCheckedAt = now
    expect(favoriteStatus(item, now)).toBe('available')
    expect(favoriteLabel(item, now + 90_000, false)).toBe('结果已过期')
    expect(favoriteStatus(item, now + 90_000)).toBe('unknown')
    expect(favoriteLabel({ ...item, error: 'timeout' }, now, false)).toBe('失败待重试')
    expect(favoriteLabel({ ...item, status: 'trading' }, now + 90_000, false)).toBe('已售出')
  })
})

describe('favorite auction prices', () => {
  it('uses the newest detail bid over a search bid and sends one change', async () => {
    const [found] = parseSearchResponse({ items: [{ id: 'a', name: 'a', price: 300, auction: { highestBid: '550' } }] }, { id: 'test', keyword: 'test' })
    expect(found.price).toBe(550)
    const client = new MercariClient(async () => Response.json({ data: {
      id: 'a', name: 'a', price: 550, auction_info: { initial_price: 300, highest_bid: 800 }, status: 'on_sale'
    } }))
    const { engine, changes } = await start([], client.getItem.bind(client))
    await engine.addFavorite(found)
    await tick(30_000)
    expect(engine.snapshot().favorites[0]).toMatchObject({ price: 800, previousPrice: 550, isAuction: true })
    expect(changes).toHaveLength(1)
  })

  it.each([0, '0', '', null, undefined, -1, 4.1, '1e3', true, {}, [700]])('falls back to a positive price for invalid bid %j', async highest_bid => {
    const client = new MercariClient(async () => Response.json({ data: {
      id: 'a', name: 'a', price: '680', auction_info: { initial_price: 300, highest_bid }
    } }))
    expect(await client.getItem(listing('a'))).toMatchObject({ price: 680, isAuction: true })
  })

  it('rejects invalid auction prices, preserving non-auction sales', async () => {
    const [only] = parseSearchResponse({ items: [
      { id: 'a', name: 'a', price: 0, auction: { initial_price: 1000 } },
      { id: 'b', name: 'b', price: 450, auction: true }
    ] }, { id: 'test', keyword: 'test' })
    expect(only).toMatchObject({ price: 450, isAuction: true })
    const client = new MercariClient(async () => Response.json({ data: { id: 'a', name: 'a', price: '4600', status: 'trading' } }))
    expect(await client.getItem(listing('a'))).toMatchObject({ price: 4600, isAuction: false, status: 'trading' })
  })
})
