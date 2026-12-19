import { createPublicKey, verify } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MercariItem, Subscription } from '../shared/types'
import { createDpop, MercariClient, parseSearchResponse } from './mercari-client'

const shopsItem: MercariItem = {
  id: '2JLVrjYGogvEbks8Xvz8wM',
  name: 'ブルガリ ビーゼロワン',
  price: 217_840,
  thumbnail: 'https://assets.mercari-shops-static.com/example.webp',
  url: 'https://jp.mercari.com/shops/product/2JLVrjYGogvEbks8Xvz8wM',
  status: 'ITEM_STATUS_ON_SALE',
  itemType: 'ITEM_TYPE_BEYOND',
  detectedAt: 1,
  subscriptionId: 'watch-1',
  keyword: 'バンドリ'
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('Mercari client', () => {
  it('creates a valid ES256 DPoP proof', () => {
    const token = createDpop('POST', 'https://api.mercari.jp/v2/entities:search', 'test-request')
    const [encodedHeader, encodedPayload, signature] = token.split('.')
    const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString())
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString())
    const key = createPublicKey({ key: header.jwk, format: 'jwk' })

    expect(payload.htm).toBe('POST')
    expect(payload.jti).toBe('test-request')
    expect(verify('sha256', Buffer.from(`${encodedHeader}.${encodedPayload}`), {
      key,
      dsaEncoding: 'ieee-p1363'
    }, Buffer.from(signature, 'base64url'))).toBe(true)
  })

  it('drops malformed items and maps valid results', () => {
    const result = parseSearchResponse({ items: [
      { id: 'm123', name: '相机', price: '18000', thumbnails: ['https://example.com/a.jpg'], status: 'ITEM_STATUS_ON_SALE', auction: { id: 'auction-1' } },
      { id: 'broken', name: '无价格' }
    ] }, { id: 'watch-1', keyword: '相机' }, 1234)

    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      id: 'm123',
      price: 18000,
      url: 'https://jp.mercari.com/item/m123',
      isAuction: true,
      detectedAt: 1234,
      subscriptionId: 'watch-1'
    })
  })

  it('preserves the ranking order returned by Mercari search', () => {
    const result = parseSearchResponse({ items: [
      { id: 'older', name: '较早商品', price: 1_000, created: 100 },
      { id: 'newer', name: '较新商品', price: 1_000, created: 200 }
    ] }, { id: 'watch-1', keyword: '相机' }, 1234)

    expect(result.map((item) => item.id)).toEqual(['older', 'newer'])
  })

  it('keeps Mercari item update timestamps from search results', () => {
    const result = parseSearchResponse({ items: [
      { id: 'm123', name: '相机', price: 1_000, created: 100, updated: 200 }
    ] }, { id: 'watch-1', keyword: '相机' }, 1234)

    expect(result[0]).toMatchObject({ createdAt: 100, updatedAt: 200 })
  })

  it('requests on-sale and sold-out listings separately for an initial baseline', async () => {
    const fetchMock = vi.fn(async (..._args: Parameters<typeof fetch>) => new Response(JSON.stringify({ items: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }))
    vi.stubGlobal('fetch', fetchMock)
    const subscription = { id: 'watch-1', keyword: '相机' } as Subscription

    await new MercariClient().search(subscription, { includeSold: true })

    const statuses = fetchMock.mock.calls.map(([, request]) => JSON.parse(String(request?.body)).searchCondition.status)
    expect(statuses).toEqual([['STATUS_ON_SALE'], ['STATUS_SOLD_OUT']])
  })

  it('uses an injected fetch implementation for Mercari requests', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('global fetch must not be used') }))
    const injectedFetch = vi.fn(async () => new Response(JSON.stringify({
      items: [{ id: 'm-proxy', name: '代理商品', price: 2_400, thumbnails: [] }]
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const subscription = { id: 'watch-1', keyword: '相机' } as Subscription

    const result = await new MercariClient(injectedFetch).search(subscription)

    expect(injectedFetch).toHaveBeenCalledOnce()
    expect(injectedFetch).toHaveBeenCalledWith('https://api.mercari.jp/v2/entities:search', expect.objectContaining({
      method: 'POST',
      signal: expect.any(AbortSignal)
    }))
    expect(result).toMatchObject([{ id: 'm-proxy', name: '代理商品', subscriptionId: 'watch-1' }])
  })

  it('sends multiple exclusion terms using Mercari-compatible spaces', async () => {
    const injectedFetch = vi.fn(async (_input: string, _init?: RequestInit) => new Response(JSON.stringify({ items: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }))
    const subscription = {
      id: 'watch-1',
      keyword: 'バンドリ',
      excludeKeyword: 'バンドリーノ、スピーディバンドリエール30、バンドリエール'
    } as Subscription

    await new MercariClient(injectedFetch).search(subscription)

    const request = injectedFetch.mock.calls[0][1]
    expect(JSON.parse(String(request?.body)).searchCondition.excludeKeyword)
      .toBe('バンドリーノ スピーディバンドリエール30 バンドリエール')
  })

  it('reports an actionable error when the search request times out', async () => {
    vi.useFakeTimers()
    const abortingFetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')))
    }))
    const subscription = { id: 'watch-1', keyword: '相机' } as Subscription

    const request = new MercariClient(abortingFetch, 5).search(subscription)
    const result = request.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(5)

    expect(await result).toMatchObject({ message: 'Mercari 请求超时，请检查网络或系统代理' })
  })

  it('maps Mercari Shops results to the Shops product route', () => {
    const result = parseSearchResponse({ items: [{
      id: shopsItem.id,
      name: shopsItem.name,
      price: shopsItem.price,
      thumbnails: [shopsItem.thumbnail],
      status: shopsItem.status,
      itemType: 'ITEM_TYPE_BEYOND'
    }] }, { id: 'watch-1', keyword: 'バンドリ' }, 1234)

    expect(result[0]).toMatchObject({
      itemType: 'ITEM_TYPE_BEYOND',
      url: 'https://jp.mercari.com/shops/product/2JLVrjYGogvEbks8Xvz8wM'
    })
  })

  it('accepts Mercari Shops thumbnails as product images', async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1]), {
      status: 200,
      headers: { 'content-type': 'image/webp' }
    }))
    vi.stubGlobal('fetch', fetchMock)

    expect(await new MercariClient().isImageAccessible(shopsItem)).toBe(true)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('reads Shops product availability from its product page', async () => {
    const fetchMock = vi.fn(async () => new Response('<script type="application/ld+json">{"@type":"Product","offers":{"availability":"https://schema.org/OutOfStock"}}</script>', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await new MercariClient().getItem(shopsItem)

    expect(result).toMatchObject({ id: shopsItem.id, status: 'ITEM_STATUS_SOLD_OUT' })
    expect(fetchMock).toHaveBeenCalledWith(shopsItem.url, expect.objectContaining({ headers: expect.any(Object) }))
  })

  it('reads enough Shops JSON-LD detail to add a product directly by URL', async () => {
    const fetchMock = vi.fn(async () => new Response('<script type="application/ld+json">{"@type":"Product","name":"店铺商品","image":"https://assets.mercari-shops-static.com/product.webp","offers":{"price":"2800","availability":"https://schema.org/InStock"}}</script>', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await new MercariClient().getItem({ ...shopsItem, name: '', price: 0, thumbnail: '' })

    expect(result).toMatchObject({ name: '店铺商品', price: 2800, thumbnail: 'https://assets.mercari-shops-static.com/product.webp', status: 'ITEM_STATUS_ON_SALE' })
  })
})

it.each(['normal','web','category'] as const)('uses one on-sale request in %s mode', async searchMode => {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({items:[{id:'m1',name:'card',price:123}]}))
  const client = new MercariClient(fetcher)
  const result = await client.search({ keyword: 'card', categoryId: 1289, searchMode, minPrice: 100 } as Subscription)
  expect(fetcher).toHaveBeenCalledOnce()
  const body = JSON.parse(String(fetcher.mock.calls[0][1]?.body))
  expect(body.searchCondition).toMatchObject({ keyword: searchMode === 'category' ? '' : 'card', categoryId: searchMode === 'category' ? [1289] : [], status:['STATUS_ON_SALE'], priceMin:100 })
  if (searchMode === 'web') {
    expect(body.config.responseToggles).toContain('WITH_B2C_AUCTION')
    expect(body.source).toBe('BaseSerp')
    expect(body).not.toHaveProperty('defaultDatasets')
  } else expect(body.config).toBeUndefined()
  expect(result[0].timing?.responseAt).toBeGreaterThanOrEqual(result[0].timing!.requestAt)
})

it('reads only the requested Shops offer even if a recommendation precedes it', async () => {
  const graph = [
    { '@type': 'Product', name: 'another product', offers: { url: 'https://jp.mercari.com/shops/product/other', availability: 'https://schema.org/OutOfStock', price: 1 } },
    { '@type': 'Product', name: '駿河屋商品', offers: { url: shopsItem.url, availability: 'https://schema.org/InStock', price: 3000 } }
  ]
  const html = '<script type="application/ld+json">' + JSON.stringify({ '@graph': graph }) + '</script>'
  const client = new MercariClient(async () => new Response(html))
  expect(await client.getItem(shopsItem)).toMatchObject({ name: '駿河屋商品', status: 'ITEM_STATUS_ON_SALE', price: 3000 })
})

it('uses rendered shop metadata and distinguishes a temporary stockout from a sale', async () => {
  const scripts = [JSON.stringify({ '@graph': [{ '@type': 'Product', name: '駿河屋商品',
    offers: { url: shopsItem.url, price: 3400, availability: 'https://schema.org/OutOfStock' } }] })]
  const client = new MercariClient(async () => new Response('loading'), 5000,
    async () => ({ scripts, stockLabel: '在庫切れ' }))
  expect(await client.getItem(shopsItem)).toMatchObject({ status: 'ITEM_STATUS_OUT_OF_STOCK', price: 3400 })
  const sold = new MercariClient(async () => new Response('loading'), 5000,
    async () => ({ scripts, stockLabel: '売り切れ' }))
  expect(await sold.getItem(shopsItem)).toMatchObject({ status: 'ITEM_STATUS_SOLD_OUT' })
})

it('does not permanently mark an ambiguous stockout, missing page or recommendation as sold', async () => {
  const offer = { url: shopsItem.url, availability: 'https://schema.org/OutOfStock', price: 3400 }
  const script = JSON.stringify({ '@type': 'Product', name: 'sample', offers: offer })
  const client = new MercariClient(fetch, 1000, async () => ({ scripts: [script] }))
  await expect(client.getItem(shopsItem)).rejects.toThrow('库存')
  for (const response of [
    new Response('', { status: 404 }),
    new Response('<script type="application/ld+json">' + script.replace(shopsItem.url, shopsItem.url + 'other') + '</script>'),
    new Response('<script type="application/ld+json">{"offers":{"availability":"https://schema.org/OutOfStock"}}</script>')
  ]) {
    await expect(new MercariClient(async () => response).getItem(shopsItem)).rejects.toThrow()
  }
})
