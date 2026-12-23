import type { AppSettings, MercariItem, QQBotTarget } from '../shared/types'

/** Group only the snapshot. The stored per-task histories stay independent. */
export function groupActivity(items: MercariItem[], limit: number): MercariItem[] {
  const groups = new Map<string, { latest: MercariItem; keywords: Set<string> }>()
  for (const item of items) {
    let group = groups.get(item.id)
    if (!group) {
      group = { latest: item, keywords: new Set() }
      groups.set(item.id, group)
    }
    group.keywords.add(item.keyword)
    const current = group.latest
    const version = item.updatedAt ?? 0
    const previous = current.updatedAt ?? 0
    // A late result from another keyword must not overwrite a newer price.
    if (version > previous || (version === previous && isLive(item) && !isLive(current))) {
      group.latest = item
    }
  }
  const labels = new Map<string, string[]>()
  const global: MercariItem[] = []
  for (const [id, group] of groups) {
    labels.set(id, [...group.keywords])
    if (global.length < limit) global.push(group.latest)
  }
  for (const item of items) item.matchedKeywords = labels.get(item.id)
  return global
}

function isLive(item: MercariItem): boolean {
  return item.discoveryType === 'new' || item.discoveryType === 'updated'
}

export function acceptsListing(target: QQBotTarget, item: MercariItem): boolean {
  if (!target.enabled || !target.targetId.trim() || !target.label.trim()) return false
  const subscription = target.keywords.find(entry => entry.keyword.toLocaleLowerCase() === item.keyword.toLocaleLowerCase())
  return Boolean(subscription && !subscription.excludeKeywords.some(term => item.name.toLocaleLowerCase().includes(term.toLocaleLowerCase())))
}

export type DeliveryHistory = Record<string, Record<string, number>>

/**
 * Reserve eligible recipients synchronously before async network work.
 * A late match can still reach a recipient who did not subscribe to the first keyword.
 * Channel retries belong to the notifier and do not repeat this reservation.
 */
export function planListing(history: DeliveryHistory, item: MercariItem, settings: AppSettings, allowWindow: boolean) {
  const key = 'item:' + item.id
  const sent = history[key] ??= {}
  const version = item.updatedAt ?? 0
  function claim(destination: string): boolean {
    const last = sent[destination]
    if (last != null && (item.discoveryType !== 'updated' || version <= last)) return false
    sent[destination] = version
    return true
  }

  const announce = claim('activity')
  const desktop = settings.notificationsEnabled && allowWindow && claim('desktop')
  const devices = settings.bark.enabled
    ? settings.bark.devices.filter(device => device.enabled && claim('bark:' + device.id))
    : []
  const bots = settings.qqBots.flatMap(bot => {
    if (!bot.enabled) return []
    const targets = bot.targets.filter(target => acceptsListing(target, item)
      && claim(JSON.stringify(['qq', bot.appId, target.type, target.targetId.trim()])))
    return targets.length ? [{ ...bot, targets }] : []
  })
  return { announce, desktop, devices, bots }
}

export type ListingPlan = ReturnType<typeof planListing>
