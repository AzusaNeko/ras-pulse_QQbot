import type { FavoriteItem, FavoriteSnapshot, FavoriteUpdate, MercariItem } from '../shared/types'
import { isSoldMercariStatus, OUT_OF_STOCK } from '../shared/mercari-status'
import { isMercariAccessBlocked } from './listing-validator'
import type { ItemDetailSource } from './mercari-client'
import { isMercariShopsItem } from './mercari-item-url'
import type { PersistedState } from './store'

const INTERVAL = 30_000
const COOLDOWN = 15 * 60_000
const CONCURRENCY = 3
const BLOCKED = 'Mercari 暂时限制访问，收藏检查暂停 15 分钟'

interface Job {
  item: MercariItem
  favorite?: FavoriteItem
  priority?: boolean
  // A pasted link shares the same request budget but is not saved until verified.
  resolve?: (item: MercariItem) => void
  reject?: (error: Error) => void
}

interface Hooks {
  progress: () => void
  persist: () => Promise<void>
  warn: (message: string) => void
  changed: (update: FavoriteUpdate) => void
}

function eligible(row: FavoriteItem): boolean {
  return !isSoldMercariStatus(row.status) || (isMercariShopsItem(row) && !row.shopsStatusVerified)
}

export class FavoriteMonitor {
  private readonly pending: Job[] = []
  private readonly active = new Map<string, { job: Job; controller: AbortController }>()
  private readonly completed = new Set<string>()
  private bypasses = 0
  private nextCheckAt = 0
  private timer?: NodeJS.Timeout
  private ramp?: NodeJS.Timeout
  private publishTimer?: NodeJS.Timeout
  private saveTimer?: NodeJS.Timeout
  private stopped = false

  constructor(
    private readonly state: PersistedState,
    private readonly source: Partial<ItemDetailSource>,
    private readonly hooks: Hooks
  ) {}

  snapshot(): FavoriteSnapshot {
    return {
      favorites: structuredClone(this.state.favorites),
      favoritesCooldownUntil: this.state.favoritesCooldownUntil,
      favoriteProgress: {
        checking: [...this.active.keys()],
        queued: this.pending.map(job => job.item.id),
        completed: this.completed.size,
        nextCheckAt: this.nextCheckAt
      }
    }
  }

  start(): void {
    if (this.stopped) return
    if (this.cooling) {
      this.schedule(this.state.favoritesCooldownUntil!)
      return
    }
    const resumeAt = this.state.favoritesCooldownUntil
    this.state.favoritesCooldownUntil = undefined
    this.schedule(Date.now() + INTERVAL)
    if (this.busy) {
      // A long queue can span multiple ticks. Requeue due rows behind the
      // outstanding ones instead of skipping every tick until the queue drains.
      for (const row of this.state.favorites) {
        if (row.lastCheckedAt && row.lastCheckedAt <= Date.now() - INTERVAL) this.completed.delete(row.id)
      }
    }
    this.check(undefined, resumeAt ? resumeAt - COOLDOWN : undefined)
  }

  private schedule(at: number): void {
    clearTimeout(this.timer)
    this.nextCheckAt = at
    this.timer = setTimeout(() => this.start(), Math.max(0, at - Date.now())).unref()
  }

  private get cooling(): boolean { return (this.state.favoritesCooldownUntil ?? 0) > Date.now() }
  private get busy(): boolean { return !!(this.active.size || this.pending.length) }

  check(id?: string, prioritizeSince?: number): void {
    if (this.stopped) return
    if (this.cooling) throw new Error(BLOCKED)
    if (!this.busy) this.completed.clear()
    const rows = this.state.favorites.filter(row => eligible(row) && (id === undefined || id === row.id))
    // After a block, keep the previous blocker behind skipped rows even
    // across restarts. Use age as the tie-breaker for sustained additions.
    rows.sort((a, b) => Number(a.error === BLOCKED) - Number(b.error === BLOCKED) ||
      (a.lastCheckedAt ?? a.addedAt) - (b.lastCheckedAt ?? b.addedAt))
    const scheduled = new Map(this.pending.map(job => [job.item.id, job]))
    for (const favorite of rows) {
      const existing = this.active.get(favorite.id)?.job ?? scheduled.get(favorite.id)
      if (existing) {
        // A listing can be hearted while its pasted link is being validated.
        existing.favorite ??= favorite
        if (id !== undefined) existing.priority = true
        continue
      }
      if (id === undefined && this.completed.has(favorite.id)) continue
      const item = { ...favorite, detectedAt: Date.now(), subscriptionId: 'favorite', keyword: '收藏' }
      const addedDuringPause = prioritizeSince !== undefined && !favorite.lastCheckedAt && favorite.addedAt >= prioritizeSince
      const job = { item, favorite, priority: id !== undefined || addedDuringPause }
      this.completed.delete(favorite.id)
      this.pending.push(job)
      scheduled.set(favorite.id, job)
    }
    this.pump()
    if (this.busy) this.publish()
  }

  lookup(item: MercariItem): Promise<MercariItem> {
    if (this.stopped || this.cooling) throw new Error(this.stopped ? '收藏检查已停止' : BLOCKED)
    if (this.state.favorites.some(row => row.id === item.id)) throw new Error('商品已收藏')
    if (this.active.has(item.id) || this.pending.some(job => job.item.id === item.id)) throw new Error('商品正在验证')
    return new Promise((resolve, reject) => {
      this.pending.push({ item, resolve, reject, priority: true })
      this.pump()
    })
  }

  remove(id: string): void {
    const index = this.pending.findIndex(job => job.item.id === id)
    if (index >= 0) this.pending.splice(index, 1)[0].reject?.(new Error('收藏已取消'))
    this.completed.delete(id)
    this.active.get(id)?.controller.abort()
    this.active.delete(id)
    this.pump()
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.timer)
    clearTimeout(this.publishTimer)
    this.cancel('收藏检查已停止')
    if (this.saveTimer) this.save()
  }

  private cancel(message: string): void {
    clearTimeout(this.ramp)
    this.ramp = undefined
    for (const job of this.pending.splice(0)) job.reject?.(new Error(message))
    for (const { controller } of this.active.values()) controller.abort(new Error(message))
    this.active.clear()
  }

  private pump(): void {
    if (this.stopped || this.cooling || !this.pending.length || this.active.size >= CONCURRENCY) return
    // New / manual requests are FIFO within their priority. Give ordinary
    // requests a chance when Shops is slow. At most two jobs can jump the
    // head of the queue, even under continuous additions.
    let index = this.bypasses >= 2 ? 0 : this.pending.findIndex(job => job.priority)
    if (index < 0 && this.active.size === CONCURRENCY - 1 &&
        [...this.active.values()].every(({ job }) => isMercariShopsItem(job.item))) {
      index = this.pending.findIndex(job => !isMercariShopsItem(job.item))
    }
    this.bypasses = index > 0 ? this.bypasses + 1 : 0
    const [job] = this.pending.splice(Math.max(0, index), 1)
    const controller = new AbortController()
    this.active.set(job.item.id, { job, controller })
    this.publish()
    void this.run(job, controller)
    // Stagger the first requests so an immediate access block stops the queue.
    if (this.pending.length && !this.ramp && this.active.size < CONCURRENCY) {
      this.ramp = setTimeout(() => {
        this.ramp = undefined
        this.pump()
      }, 100).unref()
    }
  }

  private async run(job: Job, controller: AbortController): Promise<void> {
    const { item } = job
    const current = () => this.active.get(item.id)?.controller === controller && !this.stopped
    // Some Electron loads never settle even after abort. Release our slot
    // independently and never let a late response mutate a replacement row.
    const deadline = setTimeout(() => controller.abort(new Error('商品详情请求超时')), isMercariShopsItem(item) ? 17_000 : 9_000)
    try {
      const cancelled = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
      })
      const latest = await Promise.race([this.source.getItem?.(item, controller.signal), cancelled])
      if (!current()) throw new Error('收藏检查已取消')
      if (!latest || latest.id !== item.id) throw new Error('暂时无法确认商品详情')
      if (job.favorite) this.apply(job.favorite, latest)
      job.resolve?.(latest)
    } catch (error) {
      if (!current()) {
        job.reject?.(new Error('本次收藏检查已取消'))
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      const blocked = isMercariAccessBlocked(message)
      const reason = blocked ? BLOCKED : error instanceof Error && error.name === 'AbortError' ? '商品详情请求超时' : message
      if (job.favorite) {
        if (!job.favorite.error) job.favorite.lastSuccessAt ??= job.favorite.lastCheckedAt
        job.favorite.lastCheckedAt = Date.now()
        job.favorite.error = reason
      }
      job.reject?.(new Error(reason))
      if (blocked) {
        this.state.favoritesCooldownUntil = Date.now() + COOLDOWN
        this.hooks.warn(BLOCKED)
        this.cancel(BLOCKED)
        this.schedule(this.state.favoritesCooldownUntil)
        this.publish()
        this.save()
      }
    } finally {
      clearTimeout(deadline)
      if (current()) {
        this.active.delete(item.id)
        if (job.favorite) this.completed.add(item.id)
        this.pump()
        this.publish()
        if (!this.busy) this.save()
        else this.saveTimer ??= setTimeout(() => this.save(), 1_000).unref()
      }
    }
  }

  private publish(): void {
    this.publishTimer ??= setTimeout(() => {
      this.publishTimer = undefined
      this.hooks.progress()
    }, 60).unref()
  }

  private save(): void {
    clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    void this.hooks.persist().catch(error => console.error('收藏状态保存失败', error))
  }

  private apply(favorite: FavoriteItem, latest: MercariItem): void {
    const shops = isMercariShopsItem(favorite)
    const previousPrice = favorite.price
    const priceChanged = latest.price !== previousPrice
    const sold = latest.status !== favorite.status && isSoldMercariStatus(latest.status)
    const stockChange = !shops || isSoldMercariStatus(favorite.status) || sold || latest.status === favorite.status ? undefined
      : latest.status === OUT_OF_STOCK ? 'outOfStock'
        : favorite.status === OUT_OF_STOCK ? 'restocked' : undefined
    const now = Date.now()
    if (shops) favorite.shopsStatusVerified = true
    favorite.lastCheckedAt = favorite.lastSuccessAt = now
    favorite.name = latest.name
    favorite.price = latest.price
    favorite.thumbnail = latest.thumbnail
    favorite.status = latest.status
    favorite.isAuction = latest.isAuction
    favorite.error = undefined
    if (priceChanged || sold || stockChange) {
      if (priceChanged) favorite.previousPrice = previousPrice
      favorite.lastChangedAt = now
      this.hooks.changed({ favorite: structuredClone(favorite), priceChanged, sold, stockChange })
    }
  }
}
