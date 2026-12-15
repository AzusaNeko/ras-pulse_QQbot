import type { Subscription } from './types'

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
