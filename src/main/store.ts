import type { DeliveryHistory } from './listing-delivery'
import type { SyncCheckpoint } from './sync-config'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { defaultNetwork, validateNetwork } from '../shared/network'
import { normalizeSpeedQuota } from '../shared/intervals'
import { defaultTheme, resolveTheme } from '../shared/themes'
import { defaultPriceDisplay, isPriceDisplay } from '../shared/exchange-rate'
import { isVisibleTaskCount } from '../shared/types'
import type { AppSettings, BarkDevice, BarkSettings, FavoriteItem, LogEntry, MercariItem, QQBotKeyword, Subscription } from '../shared/types'
import { buildMercariItemUrl, isMercariShopsItem, MERCARI_SHOPS_ITEM_TYPE } from './mercari-item-url'

export interface PersistedState {
  googleSync?: SyncCheckpoint
  listingDeliveries: DeliveryHistory
  subscriptions: Subscription[]
  recentItems: MercariItem[]
  favorites: FavoriteItem[]
  favoritesCooldownUntil?: number
  logs: LogEntry[]
  settings: AppSettings
  seenBySubscription: Record<string, string[]>
  /** Initial search IDs have been collected, even if some images are still unavailable. */
  baselineReadyBySubscription: Record<string, boolean>
  pendingBaselineImages: Record<string, string[]>
  observedUpdatesBySubscription: Record<string, Record<string, ObservedListing>>
}

/** Small snapshot used to explain a later edit without retaining full listing data. */
export interface ObservedListing {
  updatedAt: number
  name: string
  price: number | null
  status: string
  thumbnail: string
}

export interface StateStore {
  load(): Promise<PersistedState>
  save(state: PersistedState): Promise<void>
}

export const defaultState: PersistedState = {
  listingDeliveries: {},
  subscriptions: [],
  recentItems: [],
  favorites: [],
  logs: [],
  settings: {
    network: { ...defaultNetwork },
    notificationsEnabled: true,
    soundEnabled: true,
    notificationIncludeImage: false,
    notificationIncludeName: true,
    notificationIncludePrice: true,
    launchAtStartup: false,
    launchMinimized: false,
    defaultIntervalMs: 1_000,
    maxUltraFastSubscriptions: 1,
    maxFastSubscriptions: 1,
    subscriptionHeightMode: 'auto',
    subscriptionVisibleCount: 5,
    theme: defaultTheme,
    priceDisplay: defaultPriceDisplay,
    qqFeatureEnabled: false,
    qqBotEnabled: false,
    qqBotAppId: '',
    qqBotTargets: [],
    qqCommandPanelIds: {},
    qqCommandPanelAppId: '',
    qqBots: [],
    bark: {
      enabled: false,
      serverUrl: 'https://api.day.app',
      level: 'active',
      includeImage: true,
      devices: []
    }
  },
  seenBySubscription: {},
  baselineReadyBySubscription: {},
  pendingBaselineImages: {},
  observedUpdatesBySubscription: {}
}

function taskHeight(settings?: Partial<AppSettings>): Pick<AppSettings, 'subscriptionHeightMode' | 'subscriptionVisibleCount'> {
  const count = settings?.subscriptionVisibleCount
  const mode = settings?.subscriptionHeightMode
  // Older saves cannot distinguish a manual five from the old default.
  const legacyLimit = mode === undefined && isVisibleTaskCount(count) && count !== 5
  return {
    subscriptionHeightMode: mode === 'fixed' || legacyLimit ? 'fixed' : 'auto',
    subscriptionVisibleCount: isVisibleTaskCount(count) ? count : defaultState.settings.subscriptionVisibleCount
  }
}

function normalizeQQKeywords(value: unknown): QQBotKeyword[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    if (typeof entry === 'string') return entry.trim() ? [{ keyword: entry.trim(), excludeKeywords: [] }] : []
    if (!entry || typeof entry !== 'object') return []
    const candidate = entry as Partial<QQBotKeyword>
    if (typeof candidate.keyword !== 'string' || !candidate.keyword.trim()) return []
    return [{
      keyword: candidate.keyword.trim(),
      excludeKeywords: Array.isArray(candidate.excludeKeywords)
        ? candidate.excludeKeywords.filter((term): term is string => typeof term === 'string' && Boolean(term.trim())).map((term) => term.trim())
        : []
    }]
  })
}

function normalizeQQBots(settings: Partial<AppSettings> | undefined): AppSettings['qqBots'] {
  const storedBots = settings?.qqBots
  if (Array.isArray(storedBots)) {
    return storedBots.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return []
      const bot = entry as Partial<AppSettings['qqBots'][number]>
      if (typeof bot.id !== 'string' || !bot.id.trim()) return []
      const botId = bot.id
      return [{
        id: botId,
        enabled: bot.enabled === true,
        appId: typeof bot.appId === 'string' ? bot.appId.trim() : '',
        targets: Array.isArray(bot.targets) ? bot.targets.map((target) => ({
          ...target,
          botId,
          label: /^自动发现的 QQ (?:群|私聊)$/.test(target.label ?? '') ? '' : target.label ?? '',
          keywords: normalizeQQKeywords(target.keywords)
        })) : [],
        commandPanelIds: bot.commandPanelIds ?? {}
      }]
    })
  }
  // Migrate the v0.4.45-and-earlier single robot without losing subscriptions.
  if (!settings?.qqBotAppId && !(settings?.qqBotTargets?.length)) return []
  return [{
    id: 'legacy-default',
    enabled: Boolean(settings?.qqBotEnabled),
    appId: settings?.qqBotAppId?.trim() ?? '',
    targets: (settings?.qqBotTargets ?? []).map((target) => ({ ...target, botId: 'legacy-default', label: /^自动发现的 QQ (?:群|私聊)$/.test(target.label ?? '') ? '' : target.label ?? '', keywords: normalizeQQKeywords(target.keywords) })),
    commandPanelIds: settings?.qqCommandPanelAppId === settings?.qqBotAppId ? settings?.qqCommandPanelIds ?? {} : {}
  }]
}

function normalizeBarkServerUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return defaultState.settings.bark.serverUrl
  try {
    const parsed = new URL(value.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString().replace(/\/$/, '') : defaultState.settings.bark.serverUrl
  } catch {
    return defaultState.settings.bark.serverUrl
  }
}

function normalizeBarkSettings(settings: Partial<AppSettings> | undefined): BarkSettings {
  const stored = settings?.bark as Partial<BarkSettings> | undefined
  const devices = new Map<string, BarkDevice>()
  if (Array.isArray(stored?.devices)) {
    for (const entry of stored.devices) {
      if (!entry || typeof entry !== 'object') continue
      const candidate = entry as Partial<BarkDevice>
      const id = typeof candidate.id === 'string' ? candidate.id.trim() : ''
      if (!id || devices.has(id)) continue
      devices.set(id, {
        id,
        ...(typeof candidate.keyId === 'string' && candidate.keyId ? { keyId: candidate.keyId } : {}),
        name: typeof candidate.name === 'string' ? candidate.name.trim() : '',
        enabled: Boolean(candidate.enabled)
      })
    }
  }
  return {
    enabled: Boolean(stored?.enabled),
    serverUrl: normalizeBarkServerUrl(stored?.serverUrl),
    level: stored?.level === 'timeSensitive' ? 'timeSensitive' : 'active',
    includeImage: typeof stored?.includeImage === 'boolean' ? stored.includeImage : true,
    devices: [...devices.values()].map((device, index) => ({
      ...device,
      name: device.name || `Bark 设备 ${index + 1}`
    }))
  }
}

function normalizeStoredItem<T extends MercariItem | FavoriteItem>(item: T): T {
  const itemType = item.itemType ?? (isMercariShopsItem(item) ? MERCARI_SHOPS_ITEM_TYPE : undefined)
  return {
    ...item,
    itemType,
    url: buildMercariItemUrl({ ...item, itemType })
  }
}

function isStoredItem(item: MercariItem | FavoriteItem): boolean {
  return !!item && typeof item.id === 'string' && !!item.id && typeof item.name === 'string' &&
    typeof item.status === 'string' && typeof item.thumbnail === 'string' && Number.isFinite(item.price)
}

function normalizeDeliveries(value: unknown): DeliveryHistory {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const history: DeliveryHistory = {}
  for (const [key, sent] of Object.entries(value)) {
    if (!key.startsWith('item:') || !sent || typeof sent !== 'object' || Array.isArray(sent)) continue
    history[key] = Object.fromEntries(Object.entries(sent).filter((entry): entry is [string, number] => Number.isFinite(entry[1])))
  }
  return history
}

function normalizeObservedUpdates(value: unknown): PersistedState['observedUpdatesBySubscription'] {
  if (!value || typeof value !== 'object') return {}
  return Object.fromEntries(Object.entries(value).flatMap(([subscriptionId, entries]) => {
    if (!entries || typeof entries !== 'object') return []
    const normalized = Object.fromEntries(Object.entries(entries).flatMap(([itemId, entry]) => {
      // v0.4.22 stored just the timestamp. Keep it so future edits are still
      // detected, while gracefully falling back to a generic edit message.
      if (typeof entry === 'number' && Number.isFinite(entry)) {
        return [[itemId, { updatedAt: entry, name: '', price: null, status: '', thumbnail: '' }]]
      }
      if (!entry || typeof entry !== 'object') return []
      const candidate = entry as Partial<ObservedListing>
      if (typeof candidate.updatedAt !== 'number' || !Number.isFinite(candidate.updatedAt)) return []
      return [[itemId, {
        updatedAt: candidate.updatedAt,
        name: typeof candidate.name === 'string' ? candidate.name : '',
        price: typeof candidate.price === 'number' && Number.isFinite(candidate.price) ? candidate.price : null,
        status: typeof candidate.status === 'string' ? candidate.status : '',
        thumbnail: typeof candidate.thumbnail === 'string' ? candidate.thumbnail : ''
      }]]
    }))
    return [[subscriptionId, normalized]]
  }))
}

function normalizeLogs(value: unknown): LogEntry[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const candidate = entry as Partial<LogEntry>
    if (typeof candidate.id !== 'string' || typeof candidate.timestamp !== 'number' || !Number.isFinite(candidate.timestamp)
      || typeof candidate.message !== 'string' || !['debug', 'info', 'warn', 'error'].includes(candidate.level ?? '')) return []
    return [{ id: candidate.id, timestamp: candidate.timestamp, message: candidate.message, level: candidate.level as LogEntry['level'] }]
  }).slice(0, 500)
}

function storedNetwork(value: unknown): AppSettings['network'] {
  try { return validateNetwork(value) } catch { return { ...defaultNetwork } }
}

export class JsonStore implements StateStore {
  /**
   * Multiple keyword checks may finish at the same moment. Serialize disk
   * writes so they never race on `state.json.tmp` and interrupt scheduling.
   */
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string) {}

  async load(): Promise<PersistedState> {
    try {
      const raw = await readFile(this.filePath, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      if (raw === undefined) return structuredClone(defaultState)
      const parsed = JSON.parse(raw) as Partial<PersistedState>
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
          (['subscriptions', 'favorites', 'recentItems'] as const).some(key => key in parsed && !Array.isArray(parsed[key]))) {
        throw new Error('存档格式无效')
      }
      const favorites = (parsed.favorites ?? []).filter(isStoredItem)
      const recentItems = (parsed.recentItems ?? []).filter(isStoredItem)
      const logs = normalizeLogs(parsed.logs)
      if (favorites.length !== (parsed.favorites?.length ?? 0) || recentItems.length !== (parsed.recentItems?.length ?? 0)) {
        const backup = `${this.filePath}.${Date.now()}.bak`
        await writeFile(backup, raw, { flag: 'wx' })
        logs.unshift({ id: 'recovery-' + Date.now(), timestamp: Date.now(), level: 'warn', message: '已跳过异常商品记录，原存档备份至 ' + backup })
      }
      return {
        ...defaultState,
        ...parsed,
        settings: {
          ...defaultState.settings,
          ...parsed.settings,
          network: storedNetwork(parsed.settings?.network),
          qqBotTargets: (parsed.settings?.qqBotTargets ?? []).map((target) => ({ ...target, botId: target.botId ?? 'legacy-default', keywords: normalizeQQKeywords(target.keywords) })),
          qqCommandPanelIds: parsed.settings?.qqCommandPanelIds ?? {},
          qqCommandPanelAppId: parsed.settings?.qqCommandPanelAppId ?? '',
          qqFeatureEnabled: parsed.settings?.qqFeatureEnabled === true,
          qqBots: normalizeQQBots(parsed.settings),
          bark: normalizeBarkSettings(parsed.settings),
          maxUltraFastSubscriptions: normalizeSpeedQuota(parsed.settings?.maxUltraFastSubscriptions, defaultState.settings.maxUltraFastSubscriptions),
          maxFastSubscriptions: normalizeSpeedQuota(parsed.settings?.maxFastSubscriptions, defaultState.settings.maxFastSubscriptions),
          ...taskHeight(parsed.settings),
          theme: resolveTheme(parsed.settings?.theme),
          priceDisplay: isPriceDisplay(parsed.settings?.priceDisplay) ? parsed.settings.priceDisplay : defaultPriceDisplay
        },
        subscriptions: (parsed.subscriptions ?? []).map((subscription) => ({
          ...subscription,
          searchMode: subscription.searchMode ?? 'normal',
          monitorUpdates: typeof subscription.monitorUpdates === 'boolean' ? subscription.monitorUpdates : true,
          windowsNotificationsEnabled: typeof subscription.windowsNotificationsEnabled === 'boolean' ? subscription.windowsNotificationsEnabled : true
        })),
        recentItems: recentItems.map((item) => ({ ...normalizeStoredItem(item), isAuction: typeof item.isAuction === 'boolean' ? item.isAuction : undefined })),
        favorites: favorites.map((item) => ({ ...normalizeStoredItem(item), isAuction: typeof item.isAuction === 'boolean' ? item.isAuction : undefined })),
        logs,
        listingDeliveries: normalizeDeliveries(parsed.listingDeliveries),
        seenBySubscription: parsed.seenBySubscription ?? {},
        baselineReadyBySubscription: parsed.baselineReadyBySubscription ?? {},
        pendingBaselineImages: parsed.pendingBaselineImages ?? {},
        observedUpdatesBySubscription: normalizeObservedUpdates(parsed.observedUpdatesBySubscription)
      }
    } catch (error) {
      throw new Error(`无法读取监控存档，已停止启动并保留原文件。请检查或恢复：${this.filePath}`, { cause: error })
    }
  }

  async save(state: PersistedState): Promise<void> {
    // Serialize before queueing: callers continue mutating the in-memory state
    // while an earlier disk write is running, so each queued write needs its
    // own immutable representation.
    const contents = JSON.stringify(state, null, 2)
    const write = this.writeQueue.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true })
      const temporary = `${this.filePath}.tmp`
      await writeFile(temporary, contents, 'utf8')
      await rename(temporary, this.filePath)
    })
    // Keep subsequent writes alive even if one filesystem operation fails.
    this.writeQueue = write.catch(() => undefined)
    await write
  }
}
