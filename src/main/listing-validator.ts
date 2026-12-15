import type { MercariItem } from '../shared/types'
import type { ItemDetailSource, ItemImageValidator, ItemSource } from './mercari-client'
import { isMercariShopsItem } from './mercari-item-url'

export function isMercariAccessBlocked(message: string): boolean {
  return /\b(?:401|403|429)\b|forbidden|access denied|too many requests|rate limit|captcha|访问(?:被)?(?:限制|拒绝)/i.test(message)
}

// Share only the pending promise. Completed responses (including failures)
// must not suppress a later poll, edit or retry.
function pending<T>(requests: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const active = requests.get(key)
  if (active) return active
  const request = load().finally(() => requests.delete(key))
  requests.set(key, request)
  return request
}

export class ListingValidator {
  private readonly details = new Map<string, Promise<MercariItem | undefined>>()
  private readonly images = new Map<string, Promise<boolean>>()

  constructor(private readonly source: ItemSource & Partial<ItemDetailSource & ItemImageValidator>) {}

  private image(item: MercariItem): Promise<boolean> {
    const validate = this.source.isImageAccessible
    if (!validate) return Promise.resolve(true)
    const load = async () => {
      try { return await validate.call(this.source, item) }
      catch { return false }
    }
    return item.thumbnail ? pending(this.images, item.thumbnail, load) : load()
  }

  async check(item: MercariItem, signal: AbortSignal): Promise<MercariItem | undefined> {
    const initialImage = item.thumbnail ? this.image(item) : undefined
    let enriched = item
    const lookup = this.source.getItem
    if (lookup && !isMercariShopsItem(item)) {
      const key = JSON.stringify([item.id, item.updatedAt, item.thumbnail, item.price, item.name, item.status])
      try {
        const detail = await pending(this.details, key, () => lookup.call(this.source, item))
        // Retain each keyword's identity, ranking and discovery type.
        if (detail) enriched = {
          ...item, name: detail.name, price: detail.price, thumbnail: detail.thumbnail,
          status: detail.status, isAuction: detail.isAuction
        }
      } catch (error) {
        if (isMercariAccessBlocked(error instanceof Error ? error.message : String(error))) throw error
        // Temporary detail errors can fall back to the search listing.
      }
    }
    if (signal.aborted) return
    const accessible = initialImage && item.thumbnail === enriched.thumbnail ? initialImage : this.image(enriched)
    return await accessible && !signal.aborted ? enriched : undefined
  }
}
