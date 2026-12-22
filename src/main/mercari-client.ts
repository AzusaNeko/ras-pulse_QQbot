import { validateMode } from '../shared/search-mode'
import { OUT_OF_STOCK } from '../shared/mercari-status'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import type { MercariItem, Subscription } from '../shared/types'
import { toMercariExcludeKeyword } from './exclude-keywords'
import { buildMercariItemUrl, isMercariShopsItem, isSupportedMercariImageUrl } from './mercari-item-url'

const SEARCH_URL = 'https://api.mercari.jp/v2/entities:search'
const REQUEST_TIMEOUT_MS = 8_000
type SearchQuery = Pick<Subscription, 'id' | 'keyword' | 'excludeKeyword' | 'minPrice' | 'maxPrice' | 'searchMode' | 'categoryId'>

export class MercariTimeoutError extends Error {}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>
export interface ShopsPage {
  scripts: string[]
  stockLabel?: string
}
export type ShopsPageReader = (url: string, signal: AbortSignal) => Promise<ShopsPage>

interface ApiItem {
  id?: string
  name?: string
  price?: number | string
  thumbnails?: string[]
  status?: string
  created?: number | string
  updated?: number | string
  auction?: unknown
  isAuction?: boolean
  auction_info?: unknown
  auctionInfo?: unknown
  itemType?: string
}

interface SearchResponse {
  items?: ApiItem[]
}

interface ShopsOffer {
  url?: string
  price?: number | string
  availability?: string
}

interface JsonLdProduct {
  '@type'?: string | string[]
  url?: string
  name?: string
  image?: string | string[]
  offers?: ShopsOffer | ShopsOffer[]
}

/** Keep identity, price and availability on the same Product/Offer pair. */
function findShopsOffer(scripts: string[], url: string) {
  const matches: { product: JsonLdProduct; offer: ShopsOffer; identified: boolean }[] = []
  let productCount = 0
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit)
    if (!value || typeof value !== 'object') return
    const product = value as JsonLdProduct & { '@graph'?: unknown[] }
    if (product['@graph']) visit(product['@graph'])
    const types = [product['@type']].flat()
    if (!types.some(type => typeof type === 'string' && type.toLowerCase() === 'product')) return
    productCount++
    for (const offer of [product.offers].flat()) {
      if (!offer || typeof offer !== 'object') continue
      const urls = [product.url, offer.url].filter((v): v is string => typeof v === 'string')
      if (urls.some(v => v.split(/[?#]/)[0].replace(/\/$/, '') !== url)) continue
      matches.push({ product, offer, identified: urls.length > 0 })
    }
  }
  for (const script of scripts) {
    try { visit(JSON.parse(script)) } catch { /* Ignore malformed metadata. */ }
  }
  const identified = matches.filter(row => row.identified)
  if (identified.length === 1) return identified[0]
  if (productCount === 1 && matches.length === 1) return matches[0]
}


export interface ItemSource {
  search(subscription: Subscription, options?: ItemSearchOptions): Promise<MercariItem[]>
}

export interface ItemSearchOptions {
  /** Include sold listings when creating a keyword's initial baseline. */
  includeSold?: boolean
}

/** Optional capability for sources that can verify a listing thumbnail before it is surfaced. */
export interface ItemImageValidator {
  isImageAccessible(item: MercariItem): Promise<boolean>
}

export interface ItemDetailSource {
  getItem(item: MercariItem, signal?: AbortSignal): Promise<MercariItem | undefined>
}

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

export function createDpop(method: string, url: string, requestId: string = randomUUID()): string {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' })
  const header = base64urlJson({
    typ: 'dpop+jwt',
    alg: 'ES256',
    jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }
  })
  const payload = base64urlJson({
    iat: Math.floor(Date.now() / 1000),
    jti: requestId,
    htu: url,
    htm: method.toUpperCase()
  })
  const data = `${header}.${payload}`
  const signature = sign('sha256', Buffer.from(data), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363'
  }).toString('base64url')
  return `${data}.${signature}`
}

// Search returns auction.highestBid as text, item details return
// auction_info.highest_bid as yen. Neither an auction flag nor initial_price
// is a bid. Keep the ordinary price if a bid is absent or a placeholder.
function listingPrice(item: ApiItem): number {
  const auction = item.auction_info ?? item.auctionInfo ?? item.auction
  if (!auction) return Number(item.price)
  const bid = typeof auction !== 'object' ? undefined
    : 'highest_bid' in auction ? auction.highest_bid
      : 'highestBid' in auction ? auction.highestBid : undefined
  for (const value of [bid, item.price]) {
    if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value.trim()))) continue
    const yen = Number(value)
    if (Number.isSafeInteger(yen) && yen > 0) return yen
  }
  return NaN
}

export function parseSearchResponse(
  response: SearchResponse,
  subscription: Pick<Subscription, 'id' | 'keyword'>,
  detectedAt = Date.now()
): MercariItem[] {
  if (!Array.isArray(response.items)) return []
  return response.items.flatMap((item) => {
    const numericPrice = listingPrice(item)
    if (!item.id || !item.name || !Number.isFinite(numericPrice)) return []
    return [{
      id: item.id,
      name: item.name,
      price: numericPrice,
      thumbnail: item.thumbnails?.[0] ?? '',
      url: buildMercariItemUrl({ id: item.id, itemType: item.itemType, thumbnail: item.thumbnails?.[0] }),
      status: item.status ?? 'ITEM_STATUS_UNSPECIFIED',
      itemType: item.itemType,
      isAuction: item.auction ? true : undefined,
      createdAt: item.created == null ? undefined : Number(item.created),
      updatedAt: item.updated == null ? undefined : Number(item.updated),
      detectedAt,
      subscriptionId: subscription.id,
      keyword: subscription.keyword
    }]
  })
}

export class MercariClient implements ItemSource {
  constructor(
    private readonly fetcher: FetchLike = globalThis.fetch,
    private readonly timeoutMs = REQUEST_TIMEOUT_MS,
    private readonly readShopsPage?: ShopsPageReader
  ) {}

  async search(subscription: Subscription, options: ItemSearchOptions = {}): Promise<MercariItem[]> {
    const statusGroups = options.includeSold
      ? [['STATUS_ON_SALE'], ['STATUS_SOLD_OUT']]
      : [['STATUS_ON_SALE']]
    const batches = await Promise.all(statusGroups.map((statuses) => this.searchByStatus(subscription, statuses)))
    const unique = new Map<string, MercariItem>()
    for (const item of batches.flat()) unique.set(item.id, item)
    // The endpoint's order is the same ranking shown by Mercari's “newest”
    // web search. `created` can be the original listing time for a subsequently
    // edited/re-indexed item, so sorting it again would incorrectly bury it.
    return [...unique.values()]
  }

  async testSearch(): Promise<number> {
    const items = await this.searchByStatus({ id: 'network-test', keyword: 'Nintendo Switch', excludeKeyword: '' }, ['STATUS_ON_SALE'], true)
    return items.length
  }

  private async searchByStatus(subscription: SearchQuery, statuses: string[], test = false): Promise<MercariItem[]> {
    const { searchMode, categoryId } = validateMode(subscription)
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
    const searchCondition: Record<string, unknown> = {
      keyword: categoryId ? '' : subscription.keyword,
      sort: 'SORT_CREATED_TIME',
      order: 'ORDER_DESC',
      status: statuses,
      sizeId: [],
      categoryId: categoryId ? [categoryId] : [],
      ...(searchMode === 'web' ? { shopIds: [], excludeShippingMethodIds: [] } : {}),
      brandId: [],
      sellerId: [],
      priceMin: subscription.minPrice ?? 0,
      priceMax: subscription.maxPrice ?? 0,
      itemConditionId: [],
      shippingPayerId: [],
      shippingFromArea: [],
      shippingMethod: [],
      colorId: [],
      hasCoupon: false,
      attributes: [],
      itemTypes: [],
      skuIds: [],
      excludeKeyword: toMercariExcludeKeyword(subscription.excludeKeyword)
    }

    const web = searchMode === 'web'
    const body = {
      ...(web ? {
        source: 'BaseSerp',
        config: { responseToggles: ['WITH_B2C_AUCTION', 'QUERY_SUGGESTION_WEB_1', 'DEAD_END_QUERY_SUGGESTION'] },
        withItemBrand: true, withItemSize: false, withItemPromotions: true, withItemSizes: true,
        withShopname: false, useDynamicAttribute: true, withSuggestedItems: true,
        withOfferPricePromotion: true, withProductSuggest: true, withParentProducts: false,
        withProductArticles: true, withAuction: true
      } : { defaultDatasets: [] }),
      userId: '',
      pageSize: 120,
      pageToken: '',
      searchSessionId: randomUUID().replaceAll('-', ''),
      indexRouting: 'INDEX_ROUTING_UNSPECIFIED',
      thumbnailTypes: [],
      searchCondition,
      serviceFrom: 'suruga'
    }

    try {
      const requestAt = Date.now()
      const response = await this.fetcher(SEARCH_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          accept: '*/*',
          'content-type': 'application/json; charset=utf-8',
          dpop: createDpop('POST', SEARCH_URL),
          'x-platform': 'web',
          'user-agent': 'python-mercari'
        },
        body: JSON.stringify(body)
      })
      const responseAt = Date.now()
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 160)
        throw new Error(`Mercari API ${response.status}${detail ? `: ${detail}` : ''}`)
      }
      const payload = (await response.json()) as SearchResponse
      if (test && !Array.isArray(payload?.items)) throw new Error('返回的内容不是有效的商品列表')
      if (process.env.MERCARI_PULSE_DEBUG_RESPONSE === '1') {
        console.error(JSON.stringify(payload).slice(0, 2_000))
      }
      const parsedAt = Date.now()
      return parseSearchResponse(payload, subscription, parsedAt).map(item => ({
        ...item, timing: { requestAt, responseAt, parsedAt }
      }))
    } catch (error) {
      if (controller.signal.aborted) {
        throw new MercariTimeoutError('Mercari 请求超时，请检查网络或系统代理')
      }
      throw error
    } finally {
      clearTimeout(timeout)
    }
  }

  async isImageAccessible(item: MercariItem): Promise<boolean> {
    if (!isSupportedMercariImageUrl(item.thumbnail)) return false
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 2_500)
    try {
      const response = await this.fetcher(item.thumbnail, {
        signal: controller.signal,
        headers: { range: 'bytes=0-0' }
      })
      const type = response.headers.get('content-type') ?? ''
      return response.ok && (!type || type.startsWith('image/'))
    } catch {
      return false
    } finally {
      clearTimeout(timeout)
    }
  }

  async getItem(item: MercariItem, signal?: AbortSignal): Promise<MercariItem | undefined> {
    if (isMercariShopsItem(item)) return this.getShopsItem(item, signal)
    const url = `https://api.mercari.jp/items/get?id=${encodeURIComponent(item.id)}&include_auction=true`
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetcher(url, {
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        headers: { accept: '*/*', dpop: createDpop('GET', url), 'x-platform': 'web', 'user-agent': 'python-mercari' }
      })
      if (response.status === 404) return { ...item, status: 'ITEM_STATUS_SOLD_OUT', detectedAt: Date.now() }
      if (!response.ok) throw new Error(`Mercari item API ${response.status}`)
      const payload = await response.json() as { item?: ApiItem, data?: { item?: ApiItem } | ApiItem }
      const detail = (payload.item ?? (payload.data && 'item' in payload.data ? payload.data.item : payload.data)) as ApiItem | undefined
      if (!detail || typeof detail !== 'object' || detail.id !== item.id || !detail.name) return undefined
      const price = listingPrice(detail)
      if (!Number.isFinite(price)) return undefined
      return {
        ...item,
        name: detail.name,
        price,
        thumbnail: detail.thumbnails?.[0] ?? item.thumbnail,
        status: detail.status ?? item.status,
        isAuction: Boolean(detail.auction_info ?? detail.auctionInfo ?? detail.auction ?? detail.isAuction),
        detectedAt: Date.now()
      }
    } finally {
      clearTimeout(timeout)
    }
  }

  private async staticShopsPage(url: string, signal: AbortSignal): Promise<ShopsPage> {
    const response = await this.fetcher(url, {
      signal, headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'python-mercari' }
    })
    if (!response.ok) throw new Error(`Mercari Shops page ${response.status}`)
    const html = await response.text()
    return { scripts: Array.from(html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi), m => m[1]) }
  }

  /** Shops listings do not support the ordinary item-detail endpoint. */
  private async getShopsItem(item: MercariItem, parent?: AbortSignal): Promise<MercariItem | undefined> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.readShopsPage ? 2 * this.timeoutMs : this.timeoutMs)
    try {
      const url = buildMercariItemUrl(item)
      const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
      const { scripts, stockLabel } = this.readShopsPage
        ? await this.readShopsPage(url, signal) : await this.staticShopsPage(url, signal)
      const match = findShopsOffer(scripts, url)
      if (!match || (this.readShopsPage && !match.identified)) throw new Error('无法确认当前店铺商品，稍后重试')
      const { product, offer } = match
      const availability = offer.availability?.replace(/^https?:\/\/schema\.org\//i, '').toLowerCase()
      if (!['instock', 'outofstock', 'soldout'].includes(availability ?? '') ||
          (availability === 'outofstock' && this.readShopsPage && !stockLabel) ||
          (availability === 'instock' && stockLabel)) {
        throw new Error('店铺库存暂时未知，稍后重试')
      }
      const status = availability === 'instock' ? 'ITEM_STATUS_ON_SALE'
        : availability === 'outofstock' && stockLabel === '在庫切れ' ? OUT_OF_STOCK : 'ITEM_STATUS_SOLD_OUT'
      const parsedPrice = Number(offer.price)
      const image = Array.isArray(product.image) ? product.image[0] : product.image
      if (!item.name && (!product.name || !Number.isFinite(parsedPrice))) return undefined
      return {
        ...item,
        name: product.name ?? item.name,
        price: Number.isFinite(parsedPrice) ? parsedPrice : item.price,
        thumbnail: isSupportedMercariImageUrl(image) ? image : item.thumbnail,
        status,
        detectedAt: Date.now()
      }
    } finally {
      clearTimeout(timeout)
    }
  }
}
