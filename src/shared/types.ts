import type { SearchOptions } from './search-mode'
import type { AppUpdateState, UpdateAction } from './app-update'
import type { KeywordPreview, KeywordResult, GoogleStatus, GoogleSyncStatus, CloudBackup } from './keyword-config'
import type { ConnectionAttempt, NetworkRoute, NetworkSettings } from './network'
export type MonitorStatus = 'watching' | 'paused' | 'checking' | 'backoff' | 'error'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogEntry {
  id: string
  timestamp: number
  level: LogLevel
  message: string
}

export interface Subscription extends SearchOptions {
  /** A search created only for a QQ subscription. */
  qqLocal?: boolean
  wholeCategory?: boolean
  id: string
  keyword: string
  excludeKeyword: string
  minPrice?: number
  maxPrice?: number
  initialDisplayCount: number
  /** Emit an activity record when an already-seen listing is edited. */
  monitorUpdates: boolean
  /** Show a Windows product notification for this keyword when an item is detected. */
  windowsNotificationsEnabled: boolean
  enabled: boolean
  intervalMs: number
  createdAt: number
  lastCheckedAt?: number
  lastSuccessAt?: number
  /** Timestamp after which automatic checks may resume following an access block. */
  cooldownUntil?: number
  status: MonitorStatus
  error?: string
  consecutiveErrors: number
}

export interface MercariItem {
  matchedKeywords?: string[]
  id: string
  name: string
  price: number
  thumbnail: string
  url: string
  status: string
  itemType?: string
  /** Undefined means the item detail could not be loaded yet. */
  isAuction?: boolean
  createdAt?: number
  updatedAt?: number
  /** Human-readable summary when this is an edit to a previously seen listing. */
  updateSummary?: string
  detectedAt: number
  timing?: { requestAt: number; responseAt: number; parsedAt: number; alertAt?: number }
  subscriptionId: string
  keyword: string
  /** How this item entered the activity feed. Offline items never trigger notifications. */
  discoveryType?: 'baseline' | 'new' | 'updated' | 'offline'
}

export interface FavoriteItem {
  /** Marks Shops sales confirmed against the product's own rendered offer. */
  shopsStatusVerified?: boolean
  id: string
  name: string
  price: number
  thumbnail: string
  url: string
  status: string
  itemType?: string
  isAuction?: boolean
  addedAt: number
  lastCheckedAt?: number
  lastSuccessAt?: number
  lastChangedAt?: number
  /** Price before the most recently observed price change. */
  previousPrice?: number
  error?: string
}

export interface FavoriteUpdate {
  favorite: FavoriteItem
  priceChanged: boolean
  sold: boolean
  stockChange?: 'outOfStock' | 'restocked'
}

export type BarkNotificationLevel = 'active' | 'timeSensitive'

export interface BarkDevice {
  id: string
  /** Versioned reference in the encrypted store. Old installations use id. */
  keyId?: string
  name: string
  enabled: boolean
}

export interface BarkSettings {
  enabled: boolean
  serverUrl: string
  level: BarkNotificationLevel
  includeImage: boolean
  devices: BarkDevice[]
}

export interface BarkDeviceConfig extends BarkDevice {
  keyConfigured: boolean
}

export interface BarkConfig extends Omit<BarkSettings, 'devices'> {
  devices: BarkDeviceConfig[]
}

export interface SaveBarkDeviceInput extends BarkDevice {
  /** Empty keeps the existing local key. It is never returned to the renderer. */
  deviceKey?: string
}

export interface SaveBarkConfigInput extends Omit<BarkSettings, 'devices'> {
  devices: SaveBarkDeviceInput[]
}

export interface BarkTestResult {
  deviceId: string
  deviceName: string
}

export type SpeedQuota = number | 'unlimited'

export const maxVisibleTasks = 10

export function isVisibleTaskCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maxVisibleTasks
}

export interface AppSettings {
  priceDisplay: import('./exchange-rate').PriceDisplay
  network: NetworkSettings
  notificationsEnabled: boolean
  soundEnabled: boolean
  notificationIncludeImage: boolean
  notificationIncludeName: boolean
  notificationIncludePrice: boolean
  /** Register the application with Windows so monitoring can start at sign-in. */
  launchAtStartup: boolean
  launchMinimized: boolean
  defaultIntervalMs: number
  /** Maximum enabled keyword tasks allowed to poll every 100 ms. */
  maxUltraFastSubscriptions: SpeedQuota
  /** Maximum enabled keyword tasks allowed to poll every 500 ms. */
  maxFastSubscriptions: SpeedQuota
  subscriptionHeightMode: 'auto' | 'fixed'
  /** Remember the custom limit in collapsed rows even while auto sizing is active. */
  subscriptionVisibleCount: number
  theme: AppTheme
  qqFeatureEnabled: boolean
  qqBotEnabled: boolean
  qqBotAppId: string
  qqBotTargets: QQBotTarget[]
  /** QQ panel IDs created by this app; used to update rather than recreate panels. */
  qqCommandPanelIds: Partial<Record<QQBotTargetType, string>>
  /** AppID that owns qqCommandPanelIds. */
  qqCommandPanelAppId: string
  /** QQ robot accounts. The legacy single-account fields above are retained only for migration. */
  qqBots: QQBotAccount[]
  bark: BarkSettings
}

export const preferenceKeys = [
  'notificationsEnabled', 'soundEnabled', 'notificationIncludeImage', 'notificationIncludeName',
  'notificationIncludePrice', 'launchAtStartup', 'launchMinimized', 'defaultIntervalMs',
  'maxUltraFastSubscriptions', 'maxFastSubscriptions', 'subscriptionHeightMode', 'subscriptionVisibleCount', 'theme', 'priceDisplay'
] as const satisfies readonly (keyof AppSettings)[]

export type PreferencePatch = Partial<Pick<AppSettings, typeof preferenceKeys[number]>>

export type QQBotTargetType = 'group' | 'c2c'

export interface QQBotAccount {
  id: string
  enabled: boolean
  appId: string
  targets: QQBotTarget[]
  /** QQ panel IDs created for this robot; updated instead of recreated. */
  commandPanelIds: Partial<Record<QQBotTargetType, string>>
}

export type AppTheme = 'emerald' | 'sapphire' | 'violet' | 'rose' | 'amber' | 'obsidian' | 'porcelain'

export interface QQBotKeyword {
  /** The monitored search term. */
  keyword: string
  /** Product names containing any of these terms are not delivered to this target. */
  excludeKeywords: string[]
}

export interface QQBotTarget {
  id: string
  /** Owning QQ robot account. */
  botId: string
  type: QQBotTargetType
  targetId: string
  label: string
  /** Nickname reported by QQ for the user who most recently used this target. */
  detectedNickname?: string
  enabled: boolean
  /** Keyword subscriptions belonging to this QQ private chat or group. */
  keywords: QQBotKeyword[]
}

export interface QQBotConfig {
  bots: Array<QQBotAccount & { secretConfigured: boolean; status: string }>
}

export interface QQCommandPanelSyncResult {
  created: number
  updated: number
  panelIds: Partial<Record<QQBotTargetType, string>>
}

export type QQEdit =
  | { kind: 'account'; id?: string; appId: string; appSecret?: string }
  | { kind: 'enable'; id: string; enabled: boolean }
  | { kind: 'delete'; id: string }
  | { kind: 'target'; id: string; target?: string; type: QQBotTargetType; targetId: string; label: string; enabled: boolean }
  | { kind: 'removeTarget'; id: string; target: string }
  | { kind: 'subscribe'; id: string; target: string; keyword: string; excludeKeywords: string[] }
  | { kind: 'unsubscribe'; id: string; target: string; keyword: string }

export interface QQApi {
  toggle(enabled: boolean): Promise<AppSnapshot>
  config(): Promise<QQBotConfig>
  edit(edit: QQEdit): Promise<void>
  test(id: string): Promise<{ delivered: number; failed: number }>
  panels(id: string): Promise<QQCommandPanelSyncResult>
}

export interface FavoriteSnapshot {
  favorites: FavoriteItem[]
  favoritesCooldownUntil?: number
  favoriteProgress?: {
    checking: string[]
    queued: string[]
    completed: number
    nextCheckAt: number
  }
}

export interface AppSnapshot extends FavoriteSnapshot {
  subscriptions: Subscription[]
  /** Per-keyword activity storage, capped independently at 200 entries per keyword. */
  recentItems: MercariItem[]
  /** Latest 300 activity entries used exclusively by the “全部” view. */
  globalRecentItems: MercariItem[]
  logs: LogEntry[]
  settings: AppSettings
  /** Keyword IDs still collecting their first displayable search baseline. */
  initialSyncingSubscriptionIds: string[]
  startedAt: number
}

export interface NewSubscription extends SearchOptions {
  keyword: string
  excludeKeyword?: string
  minPrice?: number
  maxPrice?: number
  intervalMs?: number
  initialDisplayCount?: number
  monitorUpdates?: boolean
}

export interface BulkSubscriptionPatch {
  intervalMs?: number
  monitorUpdates?: boolean
  windowsNotificationsEnabled?: boolean
}

export interface MonitorEvent {
  type: 'qq-config' | 'snapshot' | 'new-item' | 'favorite-update' | 'favorite-progress' | 'progress' | 'network'
  favoriteSnapshot?: FavoriteSnapshot
  networkRoute?: NetworkRoute
  subscriptions?: Subscription[]
  snapshot?: AppSnapshot
  item?: MercariItem
  favoriteUpdate?: FavoriteUpdate
}

export interface MercariPulseApi {
  getAppVersion(): Promise<string>
  getExchangeRate(manual?: boolean): Promise<import('./exchange-rate').RateState>
  getUpdateState(): Promise<AppUpdateState>
  runUpdate(action: UpdateAction): Promise<void>
  onUpdateState(listener: (state: AppUpdateState) => void): () => void
  getSnapshot(): Promise<AppSnapshot>
  googleStatus(): Promise<GoogleStatus>
  googleLogin(): Promise<GoogleStatus>
  cancelGoogleLogin(): Promise<void>
  googleLogout(): Promise<GoogleStatus>
  configureSync(revision: number, enabled: boolean, favorites: boolean): Promise<GoogleSyncStatus>
  syncStatus(revision: number, now?: boolean): Promise<GoogleSyncStatus>
  listBackups(revision: number): Promise<CloudBackup[]>
  previewBackup(revision: number, id: string): Promise<KeywordPreview>
  exportKeywordConfig(): Promise<{ filePath: string; count: number } | undefined>
  previewKeywordConfig(): Promise<KeywordPreview | undefined>
  mergeKeywordConfig(token: string, choices: number[]): Promise<KeywordResult>
  addSubscription(input: NewSubscription): Promise<AppSnapshot>
  updateSubscription(id: string, patch: Partial<Subscription>): Promise<AppSnapshot>
  reorderSubscriptions(ids: string[]): Promise<AppSnapshot>
  updateAllSubscriptions(patch: BulkSubscriptionPatch): Promise<AppSnapshot>
  removeSubscription(id: string, removeRelatedItems: boolean): Promise<AppSnapshot>
  dismissRecentItem(subscriptionId: string | null, itemId: string): Promise<AppSnapshot>
  addFavorite(item: MercariItem): Promise<AppSnapshot>
  addFavoriteByReference(value: string): Promise<AppSnapshot>
  removeFavorite(itemId: string): Promise<AppSnapshot>
  checkFavorites(itemId?: string): Promise<void>
  updateSettings(patch: PreferencePatch): Promise<AppSnapshot>
  getNetworkRoute(): Promise<NetworkRoute>
  saveNetwork(settings: NetworkSettings): Promise<NetworkRoute>
  testNetwork(settings: NetworkSettings): Promise<ConnectionAttempt[]>
  checkNow(id: string): Promise<void>
  resyncInitialResults(id: string): Promise<AppSnapshot>
  checkAllNow(): Promise<{ requested: number; skipped: number }>
  testNotification(): Promise<{ supported: boolean }>
  getBarkConfig(): Promise<BarkConfig>
  saveBarkConfig(input: SaveBarkConfigInput): Promise<BarkConfig>
  removeBarkDevice(deviceId: string): Promise<BarkConfig>
  testBarkDevice(deviceId: string): Promise<BarkTestResult>
  openExternal(url: string): Promise<void>
  onMonitorEvent(listener: (event: MonitorEvent) => void): () => void
}
