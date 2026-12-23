import { speedTier } from './intervals'
import type { SearchMode } from './search-mode'

export interface KeywordConfig {
  keyword: string
  excludeKeyword: string
  minPrice?: number
  maxPrice?: number
  searchMode: SearchMode
  categoryId?: number
  wholeCategory: boolean
  intervalMs: number
  initialDisplayCount: number
  monitorUpdates: boolean
  windowsNotificationsEnabled: boolean
  enabled: boolean
}

export type KeywordRow =
  | { kind: 'invalid'; reason: string; keyword?: string }
  | { kind: 'same' | 'new'; incoming: KeywordConfig }
  | { kind: 'conflict'; incoming: KeywordConfig; local: KeywordConfig }

export interface GoogleSyncStatus {
  enabled: boolean
  include: boolean
  phase: 'off' | 'pending' | 'syncing' | 'synced' | 'error'
  lastSync?: number
  error?: string
  paused?: number
  conflicts?: number
}
export type GoogleStatus = { email?: string; revision: number; sync?: GoogleSyncStatus; driveGranted?: boolean }
export type CloudBackup = { id: string; createdTime: string }
type FavoriteChanges = { added: number; skipped: number }

export interface KeywordPreview {
  favorites?: FavoriteChanges
  token: string
  fileName: string
  backupPath: string
  rows: KeywordRow[]
  remaining: { ultra: number; fast: number }
}

export interface KeywordResult {
  favorites?: FavoriteChanges
  added: number
  updated: number
  skipped: number
  paused: string[]
  backupPath?: string
}

export function changedFields(local: KeywordConfig, incoming: KeywordConfig) {
  // A keyword with different casing still identifies the same local task.
  return (Object.keys({ ...local, ...incoming }) as (keyof KeywordConfig)[])
    .filter(key => key !== 'keyword' && local[key] !== incoming[key])
}

function slot(task: KeywordConfig) {
  return task.enabled ? speedTier(task.intervalMs) : 'normal'
}

export function planKeywords(preview: KeywordPreview, adopted: Set<number>) {
  const remaining = { ...preview.remaining }
  const changes = new Map<number, KeywordConfig>()
  const paused = new Set<number>()
  let added = 0
  // Reserve existing slots first, releasing only those actually vacated.
  for (const index of adopted) {
    const row = preview.rows[index]
    if (row?.kind !== 'conflict') throw new Error('冲突选择无效，请重新预览')
    const old = slot(row.local)
    if (old !== 'normal' && old !== slot(row.incoming)) remaining[old]++
  }
  preview.rows.forEach((row, index) => {
    if (row.kind !== 'new' && !(row.kind === 'conflict' && adopted.has(index))) return
    const local = row.kind === 'conflict' ? row.local : undefined
    const task = { ...row.incoming, keyword: local?.keyword ?? row.incoming.keyword }
    const tier = slot(task)
    if (tier !== 'normal' && (!local || slot(local) !== tier)) {
      if (remaining[tier] > 0) remaining[tier]--
      else {
        task.enabled = false
        paused.add(index)
      }
    }
    if (local && !changedFields(local, task).length) return
    if (!local) added++
    changes.set(index, task)
  })
  return { changes, paused, added, updated: changes.size - added }
}
