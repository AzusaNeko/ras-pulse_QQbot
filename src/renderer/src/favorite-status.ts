import { isSoldMercariStatus, MERCARI_SHOPS_ITEM_TYPE, OUT_OF_STOCK } from '../../shared/mercari-status'
import type { FavoriteItem } from '../../shared/types'

export const stocks = { available: '在售', sold: '已售出', outOfStock: '暂时缺货', unknown: '状态待确认' }
export const freshnessLimit = 90_000

export function favoriteStatus(item: FavoriteItem, now: number): keyof typeof stocks {
  if (item.itemType === MERCARI_SHOPS_ITEM_TYPE && !item.shopsStatusVerified) return 'unknown'
  if (isSoldMercariStatus(item.status)) return 'sold'
  if (item.error || !item.lastCheckedAt || now - item.lastCheckedAt >= freshnessLimit) return 'unknown'
  if (item.status === OUT_OF_STOCK) return 'outOfStock'
  return /^(ITEM_STATUS_ON_SALE|ON_SALE)$/i.test(item.status) ? 'available' : 'unknown'
}

export function favoriteLabel(item: FavoriteItem, now: number, checking: boolean): string {
  const stock = favoriteStatus(item, now)
  if (stock === 'sold') return stocks.sold
  if (checking) return '检查中'
  if (item.error) return '失败待重试'
  if (!item.lastCheckedAt) return '等待首检'
  if (now - item.lastCheckedAt >= freshnessLimit) return '结果已过期'
  return stocks[stock]
}
