import type { SpeedQuota, Subscription } from './types'

export const MAX_QUOTA = 20

export function normalizeSpeedQuota(value: unknown, fallback: SpeedQuota = 0): SpeedQuota {
  if (value === 'unlimited') return value
  const numeric = Number(value)
  return Number.isFinite(numeric) ? Math.max(0, Math.min(MAX_QUOTA, Math.trunc(numeric))) : fallback
}

/** Infinity is only used for capacity calculations, never saved in JSON. */
export function speedLimit(quota: SpeedQuota): number {
  return quota === 'unlimited' ? Infinity : quota
}

export const ULTRA_FAST_INTERVAL_MS = 100
export const FAST_INTERVAL_MS = 500
export const NORMAL_INTERVALS = [1000, 2000, 5000, 10000]

export function speedTier(intervalMs: number): 'ultra' | 'fast' | 'normal' {
  if (intervalMs <= ULTRA_FAST_INTERVAL_MS) return 'ultra'
  return intervalMs <= FAST_INTERVAL_MS ? 'fast' : 'normal'
}

export function countSpeedSlots(tasks: Subscription[], exceptId?: string) {
  const slots = { ultra: 0, fast: 0, normal: 0 }
  for (const task of tasks) {
    if (task.enabled && task.id !== exceptId) slots[speedTier(task.intervalMs)]++
  }
  return slots
}
