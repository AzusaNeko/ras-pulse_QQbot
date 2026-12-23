import type { AppSettings, QQBotAccount, QQBotTarget, Subscription } from '../shared/types'
import type { PersistedState } from './store'
import type { BackupData } from './google-backup'
import { project, serializeKeywords, syncKeywords } from './keyword-config'
import { fingerprint, stageSync, type SyncCheckpoint } from './sync-config'

// Explicit task deletion also retires recipient subscriptions. Keep this
// separate from stopping the transport, which must preserve all subscriptions.
export function retireQQSubscriptions(settings: AppSettings, removed: Subscription[]) {
  const recipients: QQBotAccount[] = []
  if (!removed.length) return { settings, recipients }
  const names = new Set(removed.map(task => task.keyword.toLowerCase()))
  function prune(target: QQBotTarget) {
    const keywords = target.keywords.filter(k => !names.has(k.keyword.toLowerCase()))
    return keywords.length === target.keywords.length ? target : { ...target, keywords }
  }
  const qqBots = settings.qqBots.map(bot => {
    const targets = bot.targets.map(prune)
    const affected = bot.targets.filter((target, i) => target !== targets[i] &&
      target.enabled && target.label.trim() && target.targetId.trim())
    if (settings.qqFeatureEnabled && bot.enabled && affected.length) recipients.push({ ...bot, targets: affected })
    return { ...bot, targets }
  })
  return { settings: { ...settings, qqBots, qqBotTargets: settings.qqBotTargets.map(prune) }, recipients }
}

// Drive reconciliation sees only ordinary tasks. Put private searches back before
// staging so their histories, polling slots and running tasks survive a sync.
export function stageWithLocalQQTasks(state: PersistedState, data: BackupData, checkpoint: SyncCheckpoint) {
  const rows = syncKeywords(data.keywords)
  const names = new Set(rows.map(row => row.keyword.toLowerCase()))
  // Leave private tasks at their existing positions without disturbing cloud order.
  state.subscriptions.forEach((task, index) => {
    if (task.qqLocal && !names.has(task.keyword.toLowerCase())) rows.splice(index, 0, project(task))
  })
  const keywords = serializeKeywords(rows)
  const staged = stageSync(state, { ...data, keywords }, checkpoint)
  // If another device independently created the same search, use its ordinary
  // task from now on. No QQ target, binding or exclusions ever enter that task.
  const shared = staged.next.subscriptions.filter(task => names.has(task.keyword.toLowerCase()))
  staged.next.subscriptions = staged.next.subscriptions.map(task =>
    task.qqLocal && names.has(task.keyword.toLowerCase()) ? { ...task, qqLocal: undefined } : task)
  staged.next.googleSync!.base = fingerprint(shared, checkpoint.include ? staged.next.favorites : undefined)
  return { ...staged, publish() {
    staged.publish()
    for (const task of state.subscriptions) if (names.has(task.keyword.toLowerCase())) delete task.qqLocal
  } }
}
