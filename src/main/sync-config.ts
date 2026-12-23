import { createHash } from 'node:crypto'
import type { KeywordConfig } from '../shared/keyword-config'
import type { FavoriteItem, Subscription } from '../shared/types'
import type { BackupData } from './google-backup'
import { prepareMerge, previewKeywords, project, serializeKeywords, stageKeywords, syncKeywords } from './keyword-config'
import type { PersistedState } from './store'

type Fingerprint = { tasks: [string, string][]; favorites?: string[] }
export interface SyncCheckpoint {
  owner: string
  include: boolean
  file?: { id: string; version: string }
  base?: Fingerprint
  paused?: number
  checkedAt?: number
}

export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

const key = (task: KeywordConfig) => digest(task.keyword.toLowerCase())
const value = (task: KeywordConfig) => digest(JSON.stringify({ ...task, keyword: task.keyword.toLowerCase() }))

// Store fingerprints, not a second recoverable copy of the previous configuration.
// The actual local state may have fewer active high-speed slots than the cloud.
export function fingerprint(tasks: Subscription[], favorites?: FavoriteItem[]): Fingerprint {
  return {
    tasks: tasks.map(task => {
      const row = project(task)
      return [key(row), value(row)]
    }),
    favorites: favorites?.map(row => row.id).sort()
  }
}

function mergedTasks(local: KeywordConfig[], remote: KeywordConfig[], base?: Fingerprint) {
  const left = new Map(local.map(t => [key(t), t]))
  const right = new Map(remote.map(t => [key(t), t]))
  const before = new Map(base?.tasks)
  // Follow the cloud order unless only this computer reordered existing rows.
  const shared = (id: string) => left.has(id) && right.has(id) && before.has(id)
  const order = (items: Map<string, unknown>) => [...items.keys()].filter(shared).join(',')
  const localOrder = order(right) === order(before) && (order(left) !== order(before) ||
    [...left.keys()].some(id => !before.has(id) && !right.has(id)) && !!base)
  const keys = new Set(localOrder ? [...left.keys(), ...right.keys()] : [...right.keys(), ...left.keys()])
  const result: KeywordConfig[] = []
  let conflicts = 0
  for (const id of keys) {
    const l = left.get(id), r = right.get(id), previous = before.get(id)
    const lh = l && value(l), rh = r && value(r)
    // The first join is a union. Subsequently absence means deletion only if
    // that computer has seen this keyword before. Simultaneous edits favor Drive.
    if (lh !== rh && lh !== previous && rh !== previous) conflicts++
    const row = lh !== previous && rh === previous ? l : r
    // A local spelling difference must not cause an upload loop or a spurious conflict.
    if (row) result.push(r && row.keyword !== r.keyword ? { ...row, keyword: r.keyword } : row)
  }
  return { result, conflicts }
}

function mergedFavorites(local: FavoriteItem[], remote: FavoriteItem[], base?: string[]) {
  const previous = new Set(base)
  const here = new Map(local.map(item => [item.id, item]))
  const there = new Map(remote.map(item => [item.id, item]))
  if (there.size !== remote.length) throw new Error('云端收藏有重复项，已停止同步。')
  // Only membership is synchronized. Price changes and checks are local activity.
  return [...local.filter(item => !there.has(item.id) && !previous.has(item.id)),
    ...remote.filter(item => here.has(item.id) || !previous.has(item.id))]
}

export function reconcile(local: BackupData, remote: BackupData | undefined, base?: Fingerprint) {
  const here = syncKeywords(local.keywords)
  const there = remote ? syncKeywords(remote.keywords) : []
  const { result, conflicts } = mergedTasks(here, there, base)
  const favorites = local.favorites
    ? mergedFavorites(local.favorites, remote?.favorites ?? [], base?.favorites)
    : remote?.favorites
  const keywords = serializeKeywords(result)
  const changed = !remote || keywords !== serializeKeywords(there) ||
    JSON.stringify(favorites?.map(f => f.id)) !== JSON.stringify(remote.favorites?.map(f => f.id))
  return { data: { keywords, favorites }, changed, conflicts }
}

export function stageSync(state: PersistedState, data: BackupData, checkpoint: SyncCheckpoint) {
  const names = syncKeywords(data.keywords).map(task => task.keyword.toLowerCase())
  const keep = new Set(names)
  const removed = state.subscriptions.filter(task => !keep.has(task.keyword.toLowerCase()))
  const retained = state.subscriptions.filter(task => keep.has(task.keyword.toLowerCase()))
  // Account for slots released by removals before planning new high-speed tasks.
  const filtered = { ...state, subscriptions: retained }
  const pending = previewKeywords(data.keywords, filtered, '', '')
  const choices = pending.preview.rows.flatMap((row, i) => row.kind === 'conflict' ? [i] : [])
  const { edits, result } = prepareMerge(filtered, pending, pending.preview.token, choices)
  const staged = stageKeywords(filtered, edits)
  const order = (rows: Subscription[]) => {
    const map = new Map(rows.map(row => [row.keyword.toLowerCase(), row]))
    return names.map(name => map.get(name)!)
  }
  const next = staged.next
  next.subscriptions = order(next.subscriptions)
  next.seenBySubscription = { ...state.seenBySubscription }
  next.observedUpdatesBySubscription = { ...state.observedUpdatesBySubscription }
  for (const { id } of removed) {
    delete next.seenBySubscription[id]
    delete next.baselineReadyBySubscription[id]
    delete next.pendingBaselineImages[id]
    delete next.observedUpdatesBySubscription[id]
  }
  const previous = new Map(state.favorites.map(row => [row.id, row]))
  if (checkpoint.include && data.favorites) {
    next.favorites = data.favorites.map(row => previous.get(row.id) ?? row)
  }
  const ids = new Set(next.favorites.map(row => row.id))
  const unfavorited = state.favorites.filter(row => !ids.has(row.id)).map(row => row.id)
  next.googleSync = { ...checkpoint, paused: result.paused.length,
    base: fingerprint(next.subscriptions, checkpoint.include ? next.favorites : undefined) }
  function publish() {
    staged.publish()
    state.subscriptions = order(filtered.subscriptions)
    state.googleSync = next.googleSync
    state.favorites = next.favorites
    for (const { id } of removed) {
      delete state.seenBySubscription[id]
      delete state.baselineReadyBySubscription[id]
      delete state.pendingBaselineImages[id]
      delete state.observedUpdatesBySubscription[id]
    }
  }
  return { ...staged, publish, removed, unfavorited,
    addedFavorites: next.favorites.some(row => !previous.has(row.id)) }
}
