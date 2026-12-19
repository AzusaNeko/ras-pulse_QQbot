export const MERCARI_SHOPS_ITEM_TYPE = 'ITEM_TYPE_BEYOND'
export const OUT_OF_STOCK = 'ITEM_STATUS_OUT_OF_STOCK'

/** Mercari uses `trading` while an item is already committed to a buyer. */
export function isSoldMercariStatus(status: string | undefined): boolean {
  return /SOLD|SOLD_OUT|TRADING/i.test(status ?? '')
}
