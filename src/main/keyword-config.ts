import { randomUUID } from 'node:crypto'
import { countSpeedSlots, FAST_INTERVAL_MS, NORMAL_INTERVALS, speedLimit, ULTRA_FAST_INTERVAL_MS } from '../shared/intervals'
import { changedFields, planKeywords, type KeywordConfig, type KeywordPreview, type KeywordRow } from '../shared/keyword-config'
import { validateMode } from '../shared/search-mode'
import type { Subscription } from '../shared/types'
import type { PersistedState } from './store'

const format = 'mercari-pulse-keywords'
const version = 1
export const maxConfigBytes = 4 * 1024 * 1024
const maxTasks = 5000
const intervals = [ULTRA_FAST_INTERVAL_MS, FAST_INTERVAL_MS, ...NORMAL_INTERVALS]
const switches = { wholeCategory: '整类', monitorUpdates: '旧商品更新', windowsNotificationsEnabled: 'Windows 通知', enabled: '启用' }
const keys = new Set(['keyword', 'excludeKeyword', 'minPrice', 'maxPrice', 'searchMode', 'categoryId',
  'intervalMs', 'initialDisplayCount', ...Object.keys(switches)])

// Explicit projection in both directions. Never spread file input or a live task across the boundary.
export function project(task: Subscription): KeywordConfig {
  return {
    keyword: task.keyword,
    excludeKeyword: task.excludeKeyword ?? '',
    minPrice: task.minPrice,
    maxPrice: task.maxPrice,
    searchMode: task.searchMode ?? 'normal',
    categoryId: task.categoryId,
    wholeCategory: task.wholeCategory ?? false,
    intervalMs: task.intervalMs,
    initialDisplayCount: task.initialDisplayCount ?? 2,
    monitorUpdates: task.monitorUpdates,
    windowsNotificationsEnabled: task.windowsNotificationsEnabled,
    enabled: task.enabled
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validText(value: unknown, limit: number) {
  return typeof value === 'string' && value.length <= limit &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value)
}

function validate(value: unknown): KeywordConfig {
  if (!record(value)) throw new Error('任务必须是 JSON 对象')
  if (Object.keys(value).some(key => !keys.has(key))) throw new Error('含有不允许的字段')
  if (typeof value.keyword !== 'string' || !validText(value.keyword, 512) || !value.keyword.trim() || /[\r\n\t]/.test(value.keyword))
    throw new Error('关键词为空、超过 512 个字符或含控制字符')
  if (typeof value.excludeKeyword !== 'string' || !validText(value.excludeKeyword, 8192))
    throw new Error('排除词须为有效文本，最多 8192 个字符')
  const keyword = value.keyword.trim()
  for (const [key, label] of Object.entries(switches)) {
    if (typeof value[key] !== 'boolean') throw new Error(`${label}开关缺失或不是布尔值`)
  }
  for (const price of [value.minPrice, value.maxPrice]) {
    if (price !== undefined && (typeof price !== 'number' || !Number.isSafeInteger(price) || price < 0))
      throw new Error('价格必须为非负安全整数')
  }
  if (typeof value.minPrice === 'number' && typeof value.maxPrice === 'number' && value.maxPrice && value.minPrice > value.maxPrice)
    throw new Error('最低价不能高于最高价')
  if (typeof value.intervalMs !== 'number' || !intervals.includes(value.intervalMs))
    throw new Error('检查间隔只支持 0.1、0.5、1、2、5 或 10 秒')
  if (typeof value.initialDisplayCount !== 'number' || !Number.isInteger(value.initialDisplayCount) ||
    value.initialDisplayCount < 1 || value.initialDisplayCount > 5) throw new Error('初始数量必须为 1 到 5 的整数')
  if (typeof value.searchMode !== 'string') throw new Error('缺少有效搜索模式')
  if (value.searchMode !== 'category' && (value.categoryId !== undefined || value.wholeCategory))
    throw new Error('只有分类监控能指定分类 ID 或整类')
  const task = value as unknown as KeywordConfig
  const mode = validateMode(task)
  if (task.wholeCategory && keyword !== '分类 #' + mode.categoryId) throw new Error('整类任务名称与分类 ID 不匹配')
  return {
    keyword, excludeKeyword: task.excludeKeyword, minPrice: task.minPrice, maxPrice: task.maxPrice,
    ...mode, wholeCategory: task.wholeCategory, intervalMs: task.intervalMs, initialDisplayCount: task.initialDisplayCount,
    monitorUpdates: task.monitorUpdates, windowsNotificationsEnabled: task.windowsNotificationsEnabled, enabled: task.enabled
  }
}

export function exportKeywords(tasks: Subscription[]) {
  const names = new Set<string>()
  const rows = tasks.map((task, index) => {
    try {
      const config = validate(project(task))
      const name = config.keyword.toLowerCase()
      if (names.has(name)) throw new Error('关键词重复')
      names.add(name)
      return config
    } catch (error) {
      throw new Error(`本机第 ${index + 1} 项无法导出，${(error as Error).message}`)
    }
  })
  return serializeKeywords(rows)
}

export function serializeKeywords(rows: KeywordConfig[]) {
  const contents = JSON.stringify({ format, version, tasks: rows }, null, 2) + '\n'
  if (rows.length > maxTasks || Buffer.byteLength(contents) > maxConfigBytes)
    throw new Error('本机配置超过 5000 项或 4 MB，无法生成可导入的文件')
  return contents
}

export function syncKeywords(contents: string): KeywordConfig[] {
  const { preview } = previewKeywords(contents, { subscriptions: [], settings: {
    maxUltraFastSubscriptions: 0, maxFastSubscriptions: 0
  } }, '', '')
  return preview.rows.map(row => {
    if (row.kind === 'invalid') throw new Error('云端关键词格式不正确，已保留本机配置。')
    return row.incoming
  })
}

type KeywordState = Pick<PersistedState, 'subscriptions'> & {
  settings: Pick<PersistedState['settings'], 'maxUltraFastSubscriptions' | 'maxFastSubscriptions'>
}

function revision(state: KeywordState) {
  return JSON.stringify([state.settings.maxUltraFastSubscriptions, state.settings.maxFastSubscriptions,
    state.subscriptions.map(task => [task.id, project(task)])])
}

export function previewKeywords(contents: string, state: KeywordState, fileName: string, backupPath: string) {
  if (Buffer.byteLength(contents) > maxConfigBytes) throw new Error('文件不能超过 4 MB')
  let data: unknown
  try { data = JSON.parse(contents.replace(/^\uFEFF/, '')) }
  catch { throw new Error('请检查 JSON 文件格式') }
  if (!record(data) || data.format !== format || !Array.isArray(data.tasks) ||
      Object.keys(data).some(key => !['format', 'version', 'tasks'].includes(key)))
    throw new Error('请选择「统一管理」导出的关键词配置文件或自动备份')
  if (data.version !== version) throw new Error('不支持此配置版本，目前仅支持版本 1')
  if (data.tasks.length > maxTasks) throw new Error('一次最多导入 5000 项')
  const localTasks = new Map(state.subscriptions.map(task => [task.keyword.toLowerCase(), project(task)]))
  const seen = new Map<string, number>()
  const rows = data.tasks.map((item, index): KeywordRow => {
    try {
      const incoming = validate(item)
      const name = incoming.keyword.toLowerCase()
      if (seen.has(name)) throw new Error(`与文件第 ${seen.get(name)} 项重复，仅处理首个有效项`)
      seen.set(name, index + 1)
      const local = localTasks.get(name)
      if (!local) return { kind: 'new', incoming }
      if (!changedFields(local, incoming).length) return { kind: 'same', incoming }
      return { kind: 'conflict', local, incoming }
    } catch (error) {
      const keyword = record(item) && typeof item.keyword === 'string' && validText(item.keyword, 512) ? item.keyword : undefined
      return { kind: 'invalid', keyword, reason: (error as Error).message }
    }
  })
  const used = countSpeedSlots(state.subscriptions)
  const remaining = {
    ultra: speedLimit(state.settings.maxUltraFastSubscriptions) - used.ultra,
    fast: speedLimit(state.settings.maxFastSubscriptions) - used.fast
  }
  const preview: KeywordPreview = { token: randomUUID(), rows, fileName, backupPath, remaining }
  return { preview, revision: revision(state) }
}

export function prepareMerge(state: PersistedState, pending: ReturnType<typeof previewKeywords> | undefined, token: string, choices: number[]) {
  if (!pending || pending.preview.token !== token || pending.revision !== revision(state))
    throw new Error('预览已过期，任务、顺序或高速配额可能已改变，请重新选择文件')
  const { preview } = pending
  if (!Array.isArray(choices) || choices.length > preview.rows.length || !choices.every(Number.isSafeInteger) ||
    new Set(choices).size !== choices.length) throw new Error('冲突选择无效')
  const plan = planKeywords(preview, new Set(choices))
  const edits = new Map<string, KeywordConfig>()
  for (const task of plan.changes.values()) edits.set(task.keyword, task)
  const paused = Array.from(plan.paused, index => preview.rows[index]).flatMap(row => row.kind === 'invalid' ? [] : [row.incoming.keyword])
  const result = { added: plan.added, updated: plan.updated, skipped: preview.rows.length - edits.size, paused }
  return { edits, result, backupPath: preview.backupPath }
}

// Stage a single disk write. Publish only configuration fields after it succeeds,
// so polling and other independent updates made during I/O survive.
export function stageKeywords(state: PersistedState, edits: Map<string, KeywordConfig>) {
  const next = {
    ...state,
    baselineReadyBySubscription: { ...state.baselineReadyBySubscription },
    pendingBaselineImages: { ...state.pendingBaselineImages }
  }
  const reset = new Set<string>()
  const updates = new Map<Subscription, KeywordConfig>()
  const status = (enabled: boolean, until = 0) => !enabled ? 'paused' : until > Date.now() ? 'backoff' : 'watching'
  next.subscriptions = state.subscriptions.map(task => {
    const change = edits.get(task.keyword)
    if (!change) return task
    edits.delete(task.keyword)
    updates.set(task, change)
    if ((task.searchMode ?? 'normal') !== change.searchMode || task.categoryId !== change.categoryId ||
        !!task.wholeCategory !== change.wholeCategory) {
      reset.add(task.id)
      next.baselineReadyBySubscription[task.id] = false
      delete next.pendingBaselineImages[task.id]
    }
    return { ...task, ...change, status: status(change.enabled, task.cooldownUntil) }
  })
  const additions: Subscription[] = Array.from(edits.values(), change => ({
    ...change, id: randomUUID(), createdAt: Date.now(), status: status(change.enabled), consecutiveErrors: 0
  }))
  next.subscriptions.push(...additions)
  // Do not commit a state that would make the next backup unreadable.
  exportKeywords(next.subscriptions)
  function publish() {
    for (const [task, change] of updates) {
      Object.assign(task, change, { status: status(change.enabled, task.cooldownUntil) })
    }
    for (const id of reset) {
      state.baselineReadyBySubscription[id] = false
      delete state.pendingBaselineImages[id]
    }
    state.subscriptions.push(...additions)
  }
  return { next, publish, reset, affected: [...updates.keys(), ...additions] }
}
