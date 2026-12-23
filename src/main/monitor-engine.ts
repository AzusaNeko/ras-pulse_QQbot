import { groupActivity, planListing, type ListingPlan } from './listing-delivery'
import { validateMode, titleMatches, modeNames } from '../shared/search-mode'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { isVisibleTaskCount, preferenceKeys, type PreferencePatch, type QQBotAccount, type QQBotTarget, type QQBotKeyword } from '../shared/types'
import type { AppSnapshot, AppSettings, BulkSubscriptionPatch, FavoriteUpdate, LogLevel, MercariItem, NewSubscription, Subscription } from '../shared/types'
import { matchesExcludeKeyword } from './exclude-keywords'
import type { ItemDetailSource, ItemSource } from './mercari-client'
import { isMercariAccessBlocked, ListingValidator } from './listing-validator'
import { isSoldMercariStatus, MERCARI_SHOPS_ITEM_TYPE } from '../shared/mercari-status'
import type { FavoriteSnapshot } from '../shared/types'
import { FavoriteMonitor } from './favorite-monitor'
import { isMercariShopsItem } from './mercari-item-url'
import type { ObservedListing, PersistedState, StateStore } from './store'
import { countSpeedSlots, speedTier, normalizeSpeedQuota, speedLimit, ULTRA_FAST_INTERVAL_MS as MIN_INTERVAL_MS } from '../shared/intervals'
import type { KeywordResult } from '../shared/keyword-config'
import { exportKeywords, prepareMerge, previewKeywords, stageKeywords } from './keyword-config'
import type { BackupCipher, BackupData } from './google-backup'
import { fingerprint, stageSync, type SyncCheckpoint } from './sync-config'
import { retireQQSubscriptions, stageWithLocalQQTasks } from './qq-local-tasks'
import { backupKeywords } from './keyword-files'
import { isPriceDisplay } from '../shared/exchange-rate'

/** At most this many activity records are retained for one monitored keyword. */
const MAX_RECENT_ITEMS_PER_KEYWORD = 200
/** Display-only cap for the aggregate “全部” activity feed. */
const MAX_GLOBAL_RECENT_ITEMS = 300
const MAX_SEEN_IDS = 500
const VALIDATIONS_PER_KEYWORD = 6
const STALLED_CHECK_GRACE_MS = 15_000
/** Allows for Mercari/index clock skew without treating old search results as new. */
const NEW_LISTING_CLOCK_SKEW_MS = 2 * 60_000
const BASELINE_RETRY_DELAY_MS = 5_000
const EMPTY_BASELINE_RETRY_DELAY_MS = 600
const MAX_EMPTY_BASELINE_ATTEMPTS = 3
const MAX_LOG_ENTRIES = 500
/** Wait long enough for Mercari's rate-limit window to clear before retrying. */
const ACCESS_BLOCK_COOLDOWN_MS = 15 * 60_000

function loggedKeyword(task: Subscription) {
  return task.qqLocal ? '本机关键词' : task.keyword
}

function clampInitialDisplayCount(value?: number): number {
  return Math.min(5, Math.max(1, Math.trunc(value ?? 2)))
}

export interface EngineEvents {
  configChanged: []
  qqRemoved: [keyword?: string, recipients?: QQBotAccount[]]
  snapshot: [AppSnapshot]
  progress: [Subscription]
  newItem: [MercariItem]
  delivery: [MercariItem, ListingPlan]
  favoriteUpdate: [FavoriteUpdate]
  favoriteProgress: [FavoriteSnapshot]
}

export class MonitorEngine extends EventEmitter<EngineEvents> {
  private state!: PersistedState
  private readonly validator: ListingValidator
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly running = new Map<string, AbortController>()
  private readonly pendingOffline = new Map<string, Set<string>>()
  private stopped = false
  private savePending = false
  private configWrite?: Promise<void>
  private keywordPreview?: ReturnType<typeof previewKeywords> & {
    favorites?: FavoriteSnapshot['favorites']
    favoriteIds?: string
  }
  private readonly baselineRetryAt = new Map<string, number>()
  /** Existing tasks silently absorb search results from the time the app was offline. */
  private readonly startupResyncPending = new Set<string>()
  private readonly baselineEmptyAttempts = new Map<string, number>()
  private feedTimer: NodeJS.Timeout | undefined
  private healthTimer: NodeJS.Timeout | undefined
  private favorites!: FavoriteMonitor
  private startedAt = Date.now()

  constructor(
    private readonly source: ItemSource,
    private readonly store: StateStore
  ) {
    super()
    this.validator = new ListingValidator(source)
  }

  async start(beforePolling?: (settings: AppSettings) => Promise<void>): Promise<void> {
    this.stopped = false
    this.state = await this.store.load()
    this.pruneListingDeliveries()
    if (beforePolling) await beforePolling(this.settings())
    const retained = this.retainRecentItems(this.state.recentItems)
    if (retained.length !== this.state.recentItems.length) {
      this.state.recentItems = retained
      await this.store.save(this.state)
    }
    this.startedAt = Date.now()
    this.startupResyncPending.clear()
    this.pendingOffline.clear()
    for (const subscription of this.state.subscriptions) {
      if (this.state.baselineReadyBySubscription[subscription.id]) this.startupResyncPending.add(subscription.id)
    }
    this.recordLog('info', `监控引擎已启动，已加载 ${this.state.subscriptions.length} 个关键词任务。`)
    await this.store.save(this.state)
    for (const subscription of this.state.subscriptions) this.schedule(subscription.id, 120)
    this.healthTimer = setInterval(() => this.recoverStalledSubscriptions(), 5_000)
    this.healthTimer.unref()
    this.favorites = new FavoriteMonitor(this.state, this.source as ItemSource & Partial<ItemDetailSource>, {
      progress: () => this.emit('favoriteProgress', this.favorites.snapshot()),
      persist: () => this.persistAndEmit(),
      warn: message => this.recordLog('warn', message),
      changed: update => {
        const { favorite, sold, stockChange, priceChanged } = update
        const change = sold ? ' · 已售出' : stockChange === 'outOfStock' ? ' · 暂时缺货' : stockChange === 'restocked' ? ' · 恢复在售' : ''
        this.recordLog('info', `收藏商品状态变化：${favorite.name}${change}${priceChanged ? ` · 价格 ¥${favorite.previousPrice!.toLocaleString('ja-JP')} → ¥${favorite.price.toLocaleString('ja-JP')}` : ''}`)
        this.emit('favoriteUpdate', update)
      }
    })
    this.favorites.start()
    this.emitSnapshot()
  }

  stop(): void {
    this.stopped = true
    for (const controller of this.running.values()) controller.abort()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    if (this.feedTimer) clearTimeout(this.feedTimer)
    this.feedTimer = undefined
    if (this.healthTimer) clearInterval(this.healthTimer)
    this.healthTimer = undefined
    this.favorites?.stop()
  }

  settings(): AppSettings {
    return structuredClone(this.state.settings)
  }

  async saveBeforeUpdate(): Promise<void> {
    while (this.configWrite) await this.configWrite
    await this.store.save(this.state)
  }

  // Account details are available only through the gated local QQ service.
  private activeSettings(): AppSettings {
    return { ...this.state.settings, qqBots: [], qqBotEnabled: false, qqBotAppId: '', qqBotTargets: [],
      qqCommandPanelIds: {}, qqCommandPanelAppId: '' }
  }

  snapshot(): AppSnapshot {
    const recentItems = structuredClone(this.state.recentItems)
    return {
      subscriptions: structuredClone(this.state.subscriptions),
      recentItems,
      globalRecentItems: groupActivity(recentItems, MAX_GLOBAL_RECENT_ITEMS),
      ...this.favorites.snapshot(),
      logs: structuredClone(this.state.logs),
      settings: structuredClone(this.activeSettings()),
      initialSyncingSubscriptionIds: this.state.subscriptions.filter((subscription) => !this.state.baselineReadyBySubscription[subscription.id]).map((subscription) => subscription.id),
      startedAt: this.startedAt
    }
  }

  exportKeywordConfig() {
    const tasks = this.state.subscriptions.filter(task => !task.qqLocal)
    return { contents: exportKeywords(tasks), count: tasks.length }
  }

  backupData(includeFavorites: boolean) {
    return { keywords: this.exportKeywordConfig().contents,
      favorites: includeFavorites ? structuredClone(this.state.favorites) : undefined }
  }

  get syncCheckpoint() { return this.state.googleSync }

  syncFingerprint(include: boolean) {
    return fingerprint(this.state.subscriptions.filter(task => !task.qqLocal), include ? this.state.favorites : undefined)
  }

  async configureSync(checkpoint?: SyncCheckpoint) {
    while (this.configWrite) await this.configWrite
    const write = this.store.save({ ...this.state, googleSync: checkpoint }).then(() => {
      this.state.googleSync = checkpoint
    })
    this.configWrite = write.catch(() => undefined).finally(() => { this.configWrite = undefined })
    await write
  }

  // Drive I/O runs outside the write lock. Never publish a plan made before a local edit.
  async applySync(expected: string, data: BackupData, checkpoint: SyncCheckpoint) {
    while (this.configWrite) await this.configWrite
    if (this.stopped || this.state.googleSync?.owner !== checkpoint.owner ||
        expected !== JSON.stringify(this.syncFingerprint(checkpoint.include))) return false
    const staged = this.state.subscriptions.some(task => task.qqLocal)
      ? stageWithLocalQQTasks(this.state, data, checkpoint)
      : stageSync(this.state, data, checkpoint)
    staged.next.settings = retireQQSubscriptions(staged.next.settings, staged.removed).settings
    const write = this.store.save(staged.next).then(() => {
      staged.publish()
      this.state.settings = staged.next.settings
      if (staged.removed.length) this.emit('qqRemoved')
      for (const { id } of staged.removed) {
        this.running.get(id)?.abort()
        clearTimeout(this.timers.get(id))
        this.timers.delete(id)
        staged.reset.add(id)
      }
      for (const id of staged.reset) {
        this.pendingOffline.delete(id)
        this.startupResyncPending.delete(id)
        this.baselineEmptyAttempts.delete(id)
        this.baselineRetryAt.delete(id)
      }
      this.pruneListingDeliveries()
      if (this.stopped) return
      staged.affected.forEach(({ id }, index) => {
        this.running.get(id)?.abort()
        this.schedule(id, 20 + index * 20)
      })
      for (const id of staged.unfavorited) this.favorites.remove(id)
      if (staged.addedFavorites && (this.state.favoritesCooldownUntil ?? 0) <= Date.now()) this.checkFavorites()
    })
    this.configWrite = write.catch(() => undefined).finally(() => { this.configWrite = undefined })
    await write
    this.emitSnapshot()
    return true
  }

  async previewKeywordConfig(contents: string, fileName: string, backupPath: string, items?: FavoriteSnapshot['favorites']) {
    while (this.configWrite) await this.configWrite
    const pending = previewKeywords(contents, this.state, fileName, backupPath)
    const favoriteIds = items && JSON.stringify(this.state.favorites.map(row => row.id))
    const ids = new Set(this.state.favorites.map(row => row.id))
    const favorites = items?.filter(row => {
      if (ids.has(row.id)) return false
      ids.add(row.id)
      return true
    })
    if (items && favorites) pending.preview.favorites = { added: favorites.length, skipped: items.length - favorites.length }
    this.keywordPreview = { ...pending, favorites, favoriteIds }
    return structuredClone(this.keywordPreview.preview)
  }

  async mergeKeywordConfig(token: string, choices: number[], cipher: BackupCipher): Promise<KeywordResult> {
    while (this.configWrite) await this.configWrite
    const { edits, result, backupPath } = prepareMerge(this.state, this.keywordPreview, token, choices)
    const { favorites, favoriteIds, preview } = this.keywordPreview!
    this.keywordPreview = undefined
    if (favorites && favoriteIds !== JSON.stringify(this.state.favorites.map(row => row.id)))
      throw new Error('本机收藏已改变，请重新预览。')
    if (!edits.size && !favorites?.length) return result
    const backup = cipher.seal(this.backupData(!!favorites))
    const write = backupKeywords(backupPath, backup).then(async () => {
      const adopted = this.state.subscriptions.filter(task => task.qqLocal && edits.has(task.keyword))
      const staged = stageKeywords(this.state, edits)
      for (const task of staged.next.subscriptions) {
        if (adopted.some(old => old.id === task.id)) delete task.qqLocal
      }
      if (favorites) staged.next.favorites = [...this.state.favorites, ...favorites]
      try {
        await this.store.save(staged.next)
      } catch (error) {
        throw new Error(`存档写入失败，未合并任务。备份已保存至 ${backupPath}`, { cause: error })
      }
      staged.publish()
      for (const task of adopted) delete task.qqLocal
      if (favorites) this.state.favorites.push(...favorites)
      for (const id of staged.reset) {
        this.pendingOffline.delete(id)
        this.startupResyncPending.delete(id)
        this.baselineEmptyAttempts.delete(id)
        this.baselineRetryAt.delete(id)
      }
      staged.affected.forEach(({ id }, index) => {
        this.running.get(id)?.abort()
        this.schedule(id, 20 + index * 20)
      })
    })
    this.configWrite = write.catch(() => undefined).finally(() => { this.configWrite = undefined })
    await write
    this.emitSnapshot()
    this.emit('configChanged')
    return { ...result, backupPath, favorites: preview.favorites }
  }

  private makeSubscription(input: NewSubscription): Subscription {
    const mode = validateMode(input)
    const wholeCategory = !!mode.categoryId && !input.keyword.trim()
    const keyword = wholeCategory ? '分类 #' + mode.categoryId : input.keyword.trim()
    if (!keyword) throw new Error('关键词不能为空')
    if (this.state.subscriptions.some((item) => item.keyword.toLowerCase() === keyword.toLowerCase())) {
      throw new Error('该关键词已在监控中')
    }
    const intervalMs = Math.max(MIN_INTERVAL_MS, input.intervalMs ?? this.state.settings.defaultIntervalMs)
    this.ensureSpeedSlot(intervalMs, undefined, true)
    return {
      id: randomUUID(),
      ...mode, wholeCategory,
      keyword,
      excludeKeyword: input.excludeKeyword?.trim() ?? '',
      minPrice: input.minPrice,
      maxPrice: input.maxPrice,
      initialDisplayCount: clampInitialDisplayCount(input.initialDisplayCount),
      monitorUpdates: input.monitorUpdates ?? true,
      windowsNotificationsEnabled: true,
      enabled: true,
      intervalMs,
      createdAt: Date.now(),
      status: 'watching',
      consecutiveErrors: 0
    }
  }

  async add(input: NewSubscription): Promise<AppSnapshot> {
    while (this.configWrite) await this.configWrite
    const subscription = this.makeSubscription(input)
    this.state.subscriptions.unshift(subscription)
    this.recordLog('info', `已添加关键词监控：${subscription.keyword}（每 ${subscription.intervalMs} ms）。`)
    await this.persistAndEmit()
    this.emit('configChanged')
    this.schedule(subscription.id, 20)
    return this.snapshot()
  }

  async update(id: string, patch: Partial<Subscription>): Promise<AppSnapshot> {
    while (this.configWrite) await this.configWrite
    const subscription = this.requireSubscription(id)
    const intervalMs = Math.max(MIN_INTERVAL_MS, patch.intervalMs ?? subscription.intervalMs)
    this.ensureSpeedSlot(intervalMs, id, patch.enabled ?? subscription.enabled)
    const mode = validateMode({ ...subscription, ...patch })
    const changed = (subscription.searchMode ?? 'normal') !== mode.searchMode || subscription.categoryId !== mode.categoryId
    if (subscription.wholeCategory && changed) throw new Error('整类任务请通过新增监控选择其他分类或关键词')
    if (patch.keyword !== undefined && patch.keyword !== subscription.keyword) throw new Error('修改关键词请新建监控')
    this.running.get(id)?.abort()
    if (changed) {
      this.pendingOffline.delete(id)
      this.startupResyncPending.delete(id)
      this.baselineEmptyAttempts.delete(id)
      this.baselineRetryAt.delete(id)
      this.state.baselineReadyBySubscription[id] = false
      delete this.state.pendingBaselineImages[id]
      // Keep seen IDs across modes even when the first page temporarily omits them.
      this.recordLog('info', loggedKeyword(subscription) + ' 切换至' + modeNames[mode.searchMode] + '，重新同步初始结果')
    }
    Object.assign(subscription, patch, {
      ...mode,
      wholeCategory: subscription.wholeCategory,
      cooldownUntil: subscription.cooldownUntil,
      status: (patch.enabled ?? subscription.enabled) ? ((subscription.cooldownUntil ?? 0) > Date.now() ? 'backoff' : 'watching') : 'paused',
      id,
      intervalMs
    })
    if (patch.excludeKeyword !== undefined) {
      this.state.recentItems = this.state.recentItems.filter(
        (item) => item.subscriptionId !== id || !matchesExcludeKeyword(item.name, subscription.excludeKeyword)
      )
    }
    this.recordLog('info', `已更新关键词监控：${loggedKeyword(subscription)}。`)
    await this.persistAndEmit()
    this.emit('configChanged')
    this.schedule(id, 20)
    return this.snapshot()
  }

  async reorder(ids: string[]): Promise<AppSnapshot> {
    while (this.configWrite) await this.configWrite
    const currentIds = this.state.subscriptions.map((subscription) => subscription.id)
    if (ids.length !== currentIds.length || new Set(ids).size !== ids.length || ids.some((id) => !currentIds.includes(id))) {
      throw new Error('监控任务排序数据无效，请刷新后重试。')
    }
    const byId = new Map(this.state.subscriptions.map((subscription) => [subscription.id, subscription]))
    this.state.subscriptions = ids.map((id) => byId.get(id)!)
    this.recordLog('info', '已调整监控任务排序。')
    await this.persistAndEmit()
    this.emit('configChanged')
    return this.snapshot()
  }

  async updateAll(patch: BulkSubscriptionPatch): Promise<AppSnapshot> {
    while (this.configWrite) await this.configWrite
    if (!this.state.subscriptions.length) return this.snapshot()
    const intervalMs = patch.intervalMs === undefined ? undefined : Math.max(MIN_INTERVAL_MS, patch.intervalMs)
    if (intervalMs !== undefined && intervalMs < 1_000) {
      throw new Error('统一查询时间只支持 1 秒或更慢；0.1/0.5 秒模式请在对应关键词中单独设置。')
    }
    for (const subscription of this.state.subscriptions) {
      if (patch.monitorUpdates !== undefined) this.running.get(subscription.id)?.abort()
      if (intervalMs !== undefined) subscription.intervalMs = intervalMs
      if (patch.monitorUpdates !== undefined) subscription.monitorUpdates = patch.monitorUpdates
      if (patch.windowsNotificationsEnabled !== undefined) subscription.windowsNotificationsEnabled = patch.windowsNotificationsEnabled
    }
    const changes = [
      intervalMs === undefined ? '' : `查询间隔 ${intervalMs} ms`,
      patch.monitorUpdates === undefined ? '' : `旧商品更新${patch.monitorUpdates ? '开启' : '关闭'}`,
      patch.windowsNotificationsEnabled === undefined ? '' : `Windows 弹窗${patch.windowsNotificationsEnabled ? '开启' : '关闭'}`
    ].filter(Boolean).join('；')
    this.recordLog('info', `已批量更新 ${this.state.subscriptions.length} 个监控任务：${changes}。`)
    await this.persistAndEmit()
    this.emit('configChanged')
    if (intervalMs !== undefined) this.state.subscriptions.forEach((subscription, index) => this.schedule(subscription.id, 20 + index * 20))
    return this.snapshot()
  }

  async remove(id: string, removeRelatedItems = false): Promise<AppSnapshot> {
    while (this.configWrite) await this.configWrite
    const removed = this.requireSubscription(id)
    const { settings, recipients } = retireQQSubscriptions(this.state.settings, [removed])
    this.state.settings = settings
    this.running.get(id)?.abort()
    this.pendingOffline.delete(id)
    this.state.subscriptions = this.state.subscriptions.filter((item) => item.id !== id)
    if (removeRelatedItems) {
      this.state.recentItems = this.state.recentItems.filter((item) => item.subscriptionId !== id)
    }
    delete this.state.seenBySubscription[id]
    this.pruneListingDeliveries()
    delete this.state.baselineReadyBySubscription[id]
    delete this.state.pendingBaselineImages[id]
    delete this.state.observedUpdatesBySubscription[id]
    this.baselineRetryAt.delete(id)
    this.baselineEmptyAttempts.delete(id)
    this.startupResyncPending.delete(id)
    const timer = this.timers.get(id)
    if (timer) clearTimeout(timer)
    this.timers.delete(id)
    this.recordLog('info', `已取消关键词监控：${loggedKeyword(removed)}${removeRelatedItems ? '，并清理关联商品动态。' : '。'}`)
    await this.persistAndEmit()
    this.emit('qqRemoved', removed.keyword, recipients)
    this.emit('configChanged')
    return this.snapshot()
  }

  async dismissRecentItem(subscriptionId: string | null, itemId: string): Promise<AppSnapshot> {
    this.state.recentItems = this.state.recentItems.filter(
      (item) => item.id !== itemId || (subscriptionId !== null && item.subscriptionId !== subscriptionId)
    )
    await this.persistAndEmit()
    return this.snapshot()
  }

  async addFavorite(item: MercariItem, verified = false): Promise<AppSnapshot> {
    while (this.configWrite) await this.configWrite
    if (this.stopped) throw new Error('收藏检查已停止')
    if (this.state.favorites.some((favorite) => favorite.id === item.id)) return this.snapshot()
    const now = Date.now()
    this.state.favorites.unshift({
      id: item.id, name: item.name, price: item.price, thumbnail: item.thumbnail, url: item.url,
      status: item.status, itemType: isMercariShopsItem(item) ? MERCARI_SHOPS_ITEM_TYPE : item.itemType,
      isAuction: item.isAuction, addedAt: now,
      ...(verified ? { lastCheckedAt: now, lastSuccessAt: now, shopsStatusVerified: isMercariShopsItem(item) } : {})
    })
    this.recordLog('info', `已收藏商品：${item.name}。`)
    if (!verified && (this.state.favoritesCooldownUntil ?? 0) <= now) this.checkFavorites(item.id)
    await this.persistAndEmit()
    this.emit('configChanged')
    return this.snapshot()
  }

  async removeFavorite(itemId: string): Promise<AppSnapshot> {
    while (this.configWrite) await this.configWrite
    const favorite = this.state.favorites.find((item) => item.id === itemId)
    this.state.favorites = this.state.favorites.filter((favorite) => favorite.id !== itemId)
    this.favorites.remove(itemId)
    if (favorite) this.recordLog('info', `已取消收藏：${favorite.name}。`)
    await this.persistAndEmit()
    this.emit('configChanged')
    return this.snapshot()
  }

  async updatePreferences(patch: PreferencePatch): Promise<AppSnapshot> {
    if (Object.keys(patch).some(key => !preferenceKeys.some(allowed => allowed === key))) {
      throw new Error('请通过专用设置保存通知通道配置')
    }
    return this.updateSettings(patch)
  }

  async setQQFeature(enabled: boolean): Promise<AppSnapshot> {
    while (this.configWrite) await this.configWrite
    if (this.state.settings.qqFeatureEnabled !== enabled) {
      // Never inherit consent from a legacy archive or a previous activation.
      const qqBots = this.state.settings.qqBots.map(bot => ({ ...bot, enabled: false }))
      await this.commitSettings({ qqFeatureEnabled: enabled, qqBots, qqBotEnabled: false })
    }
    return this.snapshot()
  }

  async removeQQBot(id: string, valid: () => boolean) {
    while (this.configWrite) await this.configWrite
    if (!valid()) throw new Error('QQ 连接已关闭')
    const qqBots = this.state.settings.qqBots.filter(bot => bot.id !== id)
    await this.commitSettings(id === 'legacy-default' ? {
      qqBots, qqBotTargets: [], qqBotAppId: '', qqBotEnabled: false, qqCommandPanelAppId: '', qqCommandPanelIds: {}
    } : { qqBots })
  }

  async saveQQBot(bot: QQBotAccount, valid?: () => boolean): Promise<void> {
    while (this.configWrite) await this.configWrite
    if (valid && !valid()) throw new Error('QQ 连接已关闭')
    const accounts = [...this.state.settings.qqBots]
    const index = accounts.findIndex(entry => entry.id === bot.id)
    // Only subscribeQQ can add a subscription through the service. A delayed
    // credentials, panel or label write must not restore a deleted task.
    if (valid && index >= 0) {
      const current = new Map(accounts[index].targets.map(t => [t.id, new Set(t.keywords.map(k => k.keyword))]))
      for (const target of bot.targets) {
        target.keywords = target.keywords.filter(k => current.get(target.id)?.has(k.keyword))
      }
    }
    if (index < 0) accounts.push(bot)
    else accounts[index] = bot
    await this.commitSettings({ qqBots: accounts })
  }

  async subscribeQQ(target: QQBotTarget, entry: QQBotKeyword, valid = () => true, replaceExclusions = false): Promise<boolean> {
    while (this.configWrite) await this.configWrite
    if (!valid()) throw new Error('QQ 连接已关闭')
    const qqBots = structuredClone(this.state.settings.qqBots)
    const recipient = qqBots.find(bot => bot.id === target.botId)?.targets.find(row => row.type === target.type && row.targetId.trim() === target.targetId.trim())
    if (!recipient?.label.trim()) throw new Error('QQ 订阅目标不存在或尚未绑定')
    const matches = (row: { keyword: string }) => row.keyword.toLowerCase() === entry.keyword.toLowerCase()
    const subscribed = recipient.keywords.find(matches)
    const task = this.state.subscriptions.some(matches) ? undefined : this.makeSubscription({ keyword: entry.keyword })
    if (task) {
      task.qqLocal = true
      exportKeywords([task])
    }
    if (!task && subscribed && !replaceExclusions) return false
    if (subscribed && replaceExclusions) subscribed.excludeKeywords = entry.excludeKeywords
    if (!subscribed) recipient.keywords.push(entry)
    await this.commitSettings({ qqBots }, task)
    return true
  }

  async updateSettings(patch: Partial<AppSettings>): Promise<AppSnapshot> {
    while (this.configWrite) await this.configWrite
    if ('priceDisplay' in patch && !isPriceDisplay(patch.priceDisplay)) throw new Error('价格显示方式无效')
    if ('subscriptionHeightMode' in patch && patch.subscriptionHeightMode !== 'auto' && patch.subscriptionHeightMode !== 'fixed')
      throw new Error('任务列表高度模式无效')
    if ('subscriptionVisibleCount' in patch && !isVisibleTaskCount(patch.subscriptionVisibleCount))
      throw new Error('可见任务条数无效')
    const maxUltraFastSubscriptions = patch.maxUltraFastSubscriptions === undefined
      ? this.state.settings.maxUltraFastSubscriptions
      : normalizeSpeedQuota(patch.maxUltraFastSubscriptions)
    const maxFastSubscriptions = patch.maxFastSubscriptions === undefined
      ? this.state.settings.maxFastSubscriptions
      : normalizeSpeedQuota(patch.maxFastSubscriptions)
    const { ultra: runningUltraFast, fast: runningFast } = countSpeedSlots(this.state.subscriptions)
    if (runningUltraFast > speedLimit(maxUltraFastSubscriptions)) throw new Error(`当前有 ${runningUltraFast} 个关键词使用 0.1 秒极速模式，请先调整任务后再降低配额。`)
    if (runningFast > speedLimit(maxFastSubscriptions)) throw new Error(`当前有 ${runningFast} 个关键词使用 0.5 秒快速模式，请先调整任务后再降低配额。`)
    await this.commitSettings({ ...patch, maxUltraFastSubscriptions, maxFastSubscriptions })
    return this.snapshot()
  }

  /** Publish new channel settings (and any new QQ task) only after a single durable write.
   * Concurrent polling can continue but must not persist a stale settings snapshot. */
  private async commitSettings(patch: Partial<AppSettings>, task?: Subscription): Promise<void> {
    const settings = { ...this.state.settings, ...patch }
    const subscriptions = task ? [task, ...this.state.subscriptions] : this.state.subscriptions
    const write = this.store.save({ ...this.state, settings, subscriptions }).then(() => {
      this.state.settings = settings
      if (task) {
        this.state.subscriptions.unshift(task)
        this.schedule(task.id, 20)
      }
    })
    this.configWrite = write.catch(() => undefined).finally(() => { this.configWrite = undefined })
    await write
    this.emitSnapshot()
  }

  async checkNow(id: string): Promise<void> {
    await this.check(id, true)
  }

  /** Appends a keyword's newest initial cards without replaying any notifications. */
  async resyncInitialResults(id: string): Promise<AppSnapshot> {
    while (this.configWrite) await this.configWrite
    const subscription = this.requireSubscription(id)
    if ((subscription.cooldownUntil ?? 0) > Date.now()) return this.snapshot()
    this.running.get(id)?.abort()
    this.startupResyncPending.delete(id)
    this.pendingOffline.delete(id)
    this.state.baselineReadyBySubscription[id] = false
    delete this.state.pendingBaselineImages[id]
    this.baselineEmptyAttempts.delete(id)
    this.baselineRetryAt.delete(id)
    this.recordLog('info', `开始追加同步初始结果：${loggedKeyword(subscription)}。`)
    await this.persistAndEmit()
    await this.check(id, true)
    return this.snapshot()
  }

  /** Refresh enabled tasks with small controlled concurrency to avoid a request burst. */
  async checkAllNow(): Promise<{ requested: number; skipped: number }> {
    const now = Date.now()
    const candidates = this.state.subscriptions.filter((subscription) => (
      subscription.enabled &&
      !this.running.has(subscription.id) &&
      (subscription.cooldownUntil ?? 0) <= now
    )).map((subscription) => subscription.id)
    const skipped = this.state.subscriptions.length - candidates.length
    if (!candidates.length) return { requested: 0, skipped }
    this.recordLog('info', `开始统一刷新 ${candidates.length} 个监控任务${skipped ? `，跳过 ${skipped} 个暂停、检查中或冷却中的任务` : ''}。`)
    await this.persistAndEmit()
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < candidates.length) {
        const id = candidates[next]
        next += 1
        await this.check(id, true)
      }
    }
    await Promise.all(Array.from({ length: Math.min(2, candidates.length) }, worker))
    return { requested: candidates.length, skipped }
  }

  private schedule(id: string, delay?: number): void {
    const oldTimer = this.timers.get(id)
    if (oldTimer) clearTimeout(oldTimer)
    const subscription = this.state.subscriptions.find((item) => item.id === id)
    if (this.stopped || !subscription?.enabled) return
    const backoff = Math.min(60_000, subscription.intervalMs * 2 ** subscription.consecutiveErrors)
    const coolingDelay = Math.max(0, (subscription.cooldownUntil ?? 0) - Date.now())
    const timer = setTimeout(() => {
      void this.check(id).catch(error => console.error('监控任务保存失败', error))
    }, Math.max(delay ?? backoff, coolingDelay))
    timer.unref()
    this.timers.set(id, timer)
  }

  private async check(id: string, manual = false): Promise<void> {
    const subscription = this.state.subscriptions.find((item) => item.id === id)
    if ((this.stopped && !manual) || !subscription || (!subscription.enabled && !manual) || this.running.has(id)) return
    if ((subscription.cooldownUntil ?? 0) > Date.now()) {
      subscription.status = 'backoff'
      this.schedule(id)
      this.emitSnapshot()
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    this.running.set(id, controller)
    subscription.status = 'checking'
    const started = Date.now()
    subscription.lastCheckedAt = started
    const recovering = subscription.consecutiveErrors > 0 || subscription.cooldownUntil != null
    const prior = this.state.seenBySubscription[id]
    let dirty = true
    try {
      // Preserve Mercari's returned “newest” ranking. Its `created` field can
      // reflect the original listing time rather than the web-search position.
      const page = await this.source.search(subscription, { includeSold: !prior })
      const results = page.filter(item => matchesSubscription(item, subscription))
      if (signal.aborted) return
      const items = [...new Map(results.map(item => [item.id, item])).values()]
      const seen = new Set(prior ?? [])
      subscription.status = subscription.enabled ? 'watching' : 'paused'
      subscription.lastSuccessAt = Date.now()
      subscription.consecutiveErrors = 0
      subscription.error = undefined
      subscription.cooldownUntil = undefined

      if (!prior || !this.state.baselineReadyBySubscription[id]) {
        // Once a nonempty result arrives the initial IDs are fixed. Display retries
        // must not absorb products that first appear in subsequent polls.
        // A populated category page can legitimately have no local title matches.
        // Do not absorb the first future match into a delayed baseline.
        if (subscription.searchMode === 'category' && page.length && !items.some(item => !isSoldMercariStatus(item.status))) {
          this.state.baselineReadyBySubscription[id] = true
          this.baselineEmptyAttempts.delete(id)
          this.baselineRetryAt.delete(id)
          this.recordLog('info', loggedKeyword(subscription) + ' 分类已同步，暂无符合条件的商品。')
        } else {
          await this.retryMissingBaseline(id, subscription, items, !prior || manual, signal)
        }
        if (signal.aborted) return
        const nextSeen = [...new Set([...items.map(item => item.id), ...seen])].slice(0, MAX_SEEN_IDS)
        this.state.seenBySubscription[id] = nextSeen
        this.recordObservedUpdates(id, items, nextSeen)
        return
      }

      const startup = this.startupResyncPending.has(id)
      const offline = this.pendingOffline.get(id) ?? new Set<string>()
      if (startup) {
        for (const item of items) if (!seen.has(item.id)) offline.add(item.id)
        this.pendingOffline.set(id, offline)
      }
      const previous = this.state.observedUpdatesBySubscription[id] ?? {}
      const pendingImages = new Set(this.state.pendingBaselineImages[id])
      const retryImages = manual || Date.now() >= (this.baselineRetryAt.get(id) ?? 0)
      const candidates: MercariItem[] = []
      for (const item of items) {
        const old = previous[item.id]
        if (seen.has(item.id)) {
          if (!startup && subscription.monitorUpdates && old && item.updatedAt != null && item.updatedAt > old.updatedAt) {
            candidates.push({ ...item, discoveryType: 'updated' })
          } else if (pendingImages.has(item.id) && retryImages) {
            candidates.push({ ...item, discoveryType: 'baseline' })
          }
        } else if (offline.has(item.id)) {
          candidates.push({ ...item, discoveryType: 'offline' })
        } else if (this.wasListedAfterMonitoringStarted(item, subscription)) {
          candidates.push({ ...item, discoveryType: 'new' })
        } else if (subscription.monitorUpdates && this.wasUpdatedAfterMonitoringStarted(item, subscription)) {
          candidates.push({ ...item, discoveryType: 'updated' })
        } else {
          seen.add(item.id)
        }
      }

      // Heartbeats are transient. Do not rewrite the complete JSON file,
      // clone the feed or rebuild 500 snapshots on an unchanged search.
      if (!startup && !candidates.length && items.every((item, index) =>
        prior[index] === item.id && (item.updatedAt == null || previous[item.id]?.updatedAt >= item.updatedAt)
      )) {
        dirty = recovering
        return
      }
      // Commit verified changes individually so cancellation never consumes a pending edit.
      const ranks = new Map(candidates.map((item, index) => [item.id, index]))
      const accepted = new Set<MercariItem>()
      await this.withAccessibleImages(candidates, subscription, signal, item => {
        if (item.discoveryType === 'updated') {
          const old = previous[item.id]
          item.updateSummary = old ? this.describeListingUpdate(old, item) : '旧商品在监控开始后被编辑，首次进入搜索结果'
        }
        seen.add(item.id)
        offline.delete(item.id)
        pendingImages.delete(item.id)
        this.state.seenBySubscription[id] = [item.id, ...this.state.seenBySubscription[id].filter(key => key !== item.id)].slice(0, MAX_SEEN_IDS)
        const observed = this.toObservedListing(item)
        if (observed) (this.state.observedUpdatesBySubscription[id] ??= {})[item.id] = observed
        // A sale between the search and detail lookup consumes the ID, but
        // only an edit of a known listing can legitimately announce a sale.
        if (isSoldMercariStatus(item.status) && !(item.discoveryType === 'updated' && prior.includes(item.id))) return
        const recent = this.state.recentItems.filter(old => old.subscriptionId !== id || old.id !== item.id)
        const rank = ranks.get(item.id)!
        let position = 0
        for (const [i, sibling] of recent.entries()) {
          if (!accepted.has(sibling)) continue
          if (ranks.get(sibling.id)! > rank) { position = i; break }
          position = i + 1
        }
        recent.splice(position, 0, item)
        this.state.recentItems = this.retainRecentItems(recent)
        accepted.add(item)
        if (item.discoveryType === 'offline' || item.discoveryType === 'baseline') return
        const plan = planListing(this.state.listingDeliveries, item,
          this.state.settings.qqFeatureEnabled ? this.state.settings : this.activeSettings(), subscription.windowsNotificationsEnabled)
        if (plan.announce) {
          this.recordLog('info', `${item.discoveryType === 'new' ? '发现上新' : '旧商品更新'}：${loggedKeyword(subscription)} · ${item.name}${item.updateSummary ? '（' + item.updateSummary + '）' : ''}`)
          if (item.timing) item.timing.alertAt = Date.now()
          this.emit('newItem', item)
        }
        if (plan.desktop || plan.devices.length || plan.bots.length) this.emit('delivery', item, plan)
        // Surface the card during long batches without cloning the whole feed per listing.
        if (!this.stopped) this.feedTimer ??= setTimeout(() => this.emitSnapshot(), 40)
      })
      if (signal.aborted) return
      if (startup) {
        this.startupResyncPending.delete(id)
        this.recordLog('info', `启动同步完成：${loggedKeyword(subscription)}，已补充 ${accepted.size} 条离线期间上新（不发送通知）。`)
      }
      if (!offline.size) this.pendingOffline.delete(id)
      const nextSeen = [...new Set([...items.filter(item => seen.has(item.id)).map(item => item.id), ...seen])].slice(0, MAX_SEEN_IDS)
      this.state.seenBySubscription[id] = nextSeen
      if (this.state.pendingBaselineImages[id]) {
        const remaining = nextSeen.filter(key => pendingImages.has(key))
        if (remaining.length) {
          this.state.pendingBaselineImages[id] = remaining
          if (retryImages) this.baselineRetryAt.set(id, Date.now() + BASELINE_RETRY_DELAY_MS)
        } else {
          delete this.state.pendingBaselineImages[id]
          this.baselineRetryAt.delete(id)
        }
      }
      this.recordObservedUpdates(id, [...items.filter(item => !ranks.has(item.id)), ...accepted], nextSeen)
    } catch (error) {
      if (signal.aborted) return
      controller.abort() // discard late siblings after a failed validation batch
      subscription.consecutiveErrors += 1
      subscription.status = subscription.consecutiveErrors >= 5 ? 'error' : 'backoff'
      const message = error instanceof Error ? error.message : String(error)
      if (isMercariAccessBlocked(message)) {
        subscription.status = 'backoff'
        subscription.cooldownUntil = Date.now() + ACCESS_BLOCK_COOLDOWN_MS
        subscription.error = `Mercari 暂时限制访问，已停止此关键词请求至 ${new Date(subscription.cooldownUntil).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`
      } else {
        subscription.error = message
      }
      this.recordLog(subscription.consecutiveErrors >= 5 ? 'error' : 'warn', `监控检查失败：${loggedKeyword(subscription)} · ${subscription.qqLocal ? '请在任务中查看错误详情' : subscription.error}`)
    } finally {
      if (signal.aborted && subscription.status === 'checking') {
        subscription.status = subscription.enabled ? 'watching' : 'paused'
      }
      try {
        if ((manual || !this.stopped) && this.state.subscriptions.includes(subscription)) {
          // Only a full, replaced history can evict IDs during a poll.
          const current = this.state.seenBySubscription[id]
          if (prior && prior !== current && current?.length === MAX_SEEN_IDS) this.pruneListingDeliveries()
          if (dirty || this.savePending) await this.persistAndEmit()
          else this.emit('progress', { ...subscription })
        }
      } finally {
        this.running.delete(id)
        // Target the next unmissed start slot. Never catch up by bursting,
        // and always leave error backoff and access cooldown intact.
        const elapsed = Math.max(0, Date.now() - started)
        const interval = subscription.intervalMs
        const delay = Math.max(1, Math.ceil(elapsed / interval)) * interval - elapsed
        this.schedule(id, subscription.consecutiveErrors ? undefined : signal.aborted ? 20 : delay)
      }
    }
  }

  /** Restarts only tasks that look healthy but have silently lost their timer. */
  private recoverStalledSubscriptions(): void {
    const now = Date.now()
    for (const subscription of this.state.subscriptions) {
      if (!subscription.enabled || subscription.status !== 'watching' || this.running.has(subscription.id)) continue
      const grace = Math.max(STALLED_CHECK_GRACE_MS, subscription.intervalMs * 3)
      if (subscription.lastCheckedAt && now - subscription.lastCheckedAt > grace) {
        console.warn(`监控任务长时间未检查，正在恢复定时器：${loggedKeyword(subscription)}`)
        this.schedule(subscription.id, 0)
      }
    }
  }

  async lookupFavorite(item: MercariItem): Promise<MercariItem> {
    return this.favorites.lookup(item)
  }

  checkFavorites(id?: string): void {
    this.favorites.check(id)
  }

  /** Keeps newest records first and caps each keyword independently. */
  private retainRecentItems(items: MercariItem[]): MercariItem[] {
    const perKeyword = new Map<string, number>()
    const retained = items.filter((item) => {
      const count = perKeyword.get(item.subscriptionId) ?? 0
      if (count >= MAX_RECENT_ITEMS_PER_KEYWORD) return false
      perKeyword.set(item.subscriptionId, count + 1)
      return true
    })
    return retained
  }

  private async withAccessibleImages(
    items: MercariItem[], subscription: Subscription, signal: AbortSignal, onReady?: (item: MercariItem) => void
  ): Promise<MercariItem[]> {
    const ready = new Map<string, MercariItem>()
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < items.length && !signal.aborted) {
        const item = items[next++]
        const enriched = await this.validator.check(item, signal)
        if (signal.aborted) return
        if (!enriched || !matchesSubscription(enriched, subscription)) continue
        enriched.subscriptionId = subscription.id
        enriched.keyword = subscription.keyword
        ready.set(item.id, enriched)
        onReady?.(enriched)
      }
    }
    await Promise.all(Array.from({ length: Math.min(items.length, VALIDATIONS_PER_KEYWORD) }, worker))
    return items.flatMap(item => ready.get(item.id) ?? [])
  }

  private recordLog(level: LogLevel, message: string): void {
    this.state.logs.unshift({ id: randomUUID(), timestamp: Date.now(), level, message })
    if (this.state.logs.length > MAX_LOG_ENTRIES) this.state.logs.length = MAX_LOG_ENTRIES
  }

  private wasListedAfterMonitoringStarted(item: MercariItem, subscription: Subscription): boolean {
    if (!item.createdAt) return true
    const createdAt = item.createdAt > 10_000_000_000 ? item.createdAt : item.createdAt * 1_000
    return createdAt >= subscription.createdAt - NEW_LISTING_CLOCK_SKEW_MS
  }

  /** Records a service diagnostic outside the polling loop and publishes it immediately. */
  async recordDiagnostic(level: LogLevel, message: string): Promise<void> {
    this.recordLog(level, message)
    await this.persistAndEmit()
  }

  private wasUpdatedAfterMonitoringStarted(item: MercariItem, subscription: Subscription): boolean {
    if (!item.updatedAt) return false
    const updatedAt = item.updatedAt > 10_000_000_000 ? item.updatedAt : item.updatedAt * 1_000
    return updatedAt >= subscription.createdAt - NEW_LISTING_CLOCK_SKEW_MS
  }

  private selectBaselineItems(items: MercariItem[], count: number): MercariItem[] {
    return items.filter((item) => !isSoldMercariStatus(item.status)).slice(0, count)
  }

  private async retryMissingBaseline(id: string, subscription: Subscription, items: MercariItem[], manual: boolean, signal: AbortSignal): Promise<void> {
    if (this.state.baselineReadyBySubscription[id]) return
    const nextRetry = this.baselineRetryAt.get(id) ?? 0
    if (!manual && Date.now() < nextRetry) return
    const candidates = this.selectBaselineItems(items, clampInitialDisplayCount(subscription.initialDisplayCount))
    if (!candidates.length) {
      const attempts = (this.baselineEmptyAttempts.get(id) ?? 0) + 1
      this.baselineEmptyAttempts.set(id, attempts)
      if (attempts >= MAX_EMPTY_BASELINE_ATTEMPTS) {
        this.state.baselineReadyBySubscription[id] = true
        this.baselineEmptyAttempts.delete(id)
        this.baselineRetryAt.delete(id)
        this.recordLog('info', `初始同步结束：${loggedKeyword(subscription)} 连续 ${attempts} 次未返回商品。`)
      } else {
        this.baselineRetryAt.set(id, Date.now() + EMPTY_BASELINE_RETRY_DELAY_MS)
        this.recordLog('info', `初始同步等待重试：${loggedKeyword(subscription)} 本次未返回商品（${attempts}/${MAX_EMPTY_BASELINE_ATTEMPTS}）。`)
      }
      return
    }
    const baselineItems = (await this.withAccessibleImages(candidates, subscription, signal))
      .filter((item) => !isSoldMercariStatus(item.status))
      .map((item) => ({ ...item, discoveryType: 'baseline' as const }))
    if (signal.aborted) return
    const existingIds = new Set(this.state.recentItems.filter((item) => item.subscriptionId === subscription.id).map((item) => item.id))
    const appendedItems = baselineItems.filter((item) => !existingIds.has(item.id))
    this.state.recentItems = this.retainRecentItems([
      ...appendedItems,
      ...this.state.recentItems
    ])
    this.state.baselineReadyBySubscription[id] = true
    this.baselineEmptyAttempts.delete(id)
    this.baselineRetryAt.delete(id)
    const pending = candidates.filter(item => !existingIds.has(item.id) && !baselineItems.some(row => row.id === item.id))
    if (pending.length) {
      this.state.pendingBaselineImages[id] = pending.map(item => item.id)
      this.baselineRetryAt.set(id, Date.now() + BASELINE_RETRY_DELAY_MS)
    }
    this.recordLog('info', `已建立首次基线：${loggedKeyword(subscription)}，搜索返回 ${items.length} 条，新增 ${appendedItems.length} 条初始商品。`)
  }

  private recordObservedUpdates(subscriptionId: string, items: MercariItem[], seenIds: string[]): void {
    const previous = this.state.observedUpdatesBySubscription[subscriptionId] ?? {}
    const returned = new Map(items.map((item) => [item.id, this.toObservedListing(item)]))
    this.state.observedUpdatesBySubscription[subscriptionId] = Object.fromEntries(seenIds.flatMap((id) => {
      const incoming = returned.get(id)
      const observed = incoming && (!previous[id] || incoming.updatedAt >= previous[id].updatedAt) ? incoming : previous[id]
      return observed == null ? [] : [[id, observed]]
    }))
  }

  private toObservedListing(item: MercariItem): ObservedListing | undefined {
    if (item.updatedAt == null || !Number.isFinite(item.updatedAt)) return undefined
    return {
      updatedAt: item.updatedAt,
      name: item.name,
      price: Number.isFinite(item.price) ? item.price : null,
      status: item.status,
      thumbnail: item.thumbnail
    }
  }

  private describeListingUpdate(previous: ObservedListing | undefined, item: MercariItem): string {
    if (!previous) return '卖家编辑了商品信息'
    const changes: string[] = []
    if (previous.price != null && previous.price !== item.price) {
      changes.push(`价格 ¥${previous.price.toLocaleString('ja-JP')} → ¥${item.price.toLocaleString('ja-JP')}`)
    }
    if (previous.name && previous.name !== item.name) changes.push('商品标题已修改')
    if (previous.status && previous.status !== item.status) {
      changes.push(isSoldMercariStatus(item.status) ? '商品状态变为已售' : '商品在售状态已变更')
    }
    if (previous.thumbnail && previous.thumbnail !== item.thumbnail) changes.push('商品主图已更新')
    return changes.length ? changes.join('；') : '卖家编辑了商品信息'
  }

  private requireSubscription(id: string): Subscription {
    const subscription = this.state.subscriptions.find((item) => item.id === id)
    if (!subscription) throw new Error('找不到该监控任务')
    return subscription
  }

  private ensureSpeedSlot(intervalMs: number, currentId: string | undefined, enabled: boolean): void {
    const tier = speedTier(intervalMs)
    if (!enabled || tier === 'normal') return
    const ultraFast = tier === 'ultra'
    const used = countSpeedSlots(this.state.subscriptions, currentId)[tier]
    const limit = ultraFast ? this.state.settings.maxUltraFastSubscriptions : this.state.settings.maxFastSubscriptions
    if (used >= speedLimit(limit)) {
      throw new Error(`${ultraFast ? '0.1 秒极速模式' : '0.5 秒快速模式'}配额已满（${limit} 个），请在“偏好设置 → 常规与轮询”中调整任务数。`)
    }
  }

  // Removing a task can release even a single reservation. Dismissing a card
  // never clears its seen ID, and other tasks may still need the reservation.
  private pruneListingDeliveries(): void {
    const history = this.state.listingDeliveries
    const obsolete = new Set(Object.keys(history))
    for (const seen of Object.values(this.state.seenBySubscription)) {
      if (!obsolete.size) return
      for (const id of seen) obsolete.delete('item:' + id)
    }
    for (const key of obsolete) delete history[key]
  }

  private async persistAndEmit(): Promise<void> {
    while (this.configWrite) await this.configWrite
    try {
      await this.store.save(this.state)
      this.savePending = false
    } catch (error) {
      this.savePending = true
      throw error
    }
    this.emitSnapshot()
  }

  private emitSnapshot(): void {
    if (this.feedTimer) clearTimeout(this.feedTimer)
    this.feedTimer = undefined
    this.emit('snapshot', this.snapshot())
  }
}

function matchesSubscription(item: MercariItem, subscription: Subscription): boolean {
  return (subscription.searchMode !== 'category' || subscription.wholeCategory === true || titleMatches(item.name, subscription.keyword))
    && !matchesExcludeKeyword(item.name, subscription.excludeKeyword)
    && (subscription.minPrice == null || item.price >= subscription.minPrice)
    && (!subscription.maxPrice || item.price <= subscription.maxPrice)
}
