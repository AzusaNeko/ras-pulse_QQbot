import { randomUUID } from 'node:crypto'
import type { MercariItem, QQApi, QQBotAccount, QQBotKeyword, QQBotTarget, QQEdit } from '../shared/types'
import type { MonitorEngine } from './monitor-engine'
import type { SecretStore } from './secret-store'
import type { QQEvent, QQPort } from './qq-transport'
import { QQConnection } from './qq-connection'
import { parseQQKeywordCommand, qqKeywordHelp } from './qq-keyword-command'

type Vault = Pick<SecretStore, 'get' | 'has' | 'delete' | 'replaceWithRollback'>
type Incoming = Extract<QQEvent, { type: 'message' }>
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
const findTarget = (bot: QQBotAccount, target: Pick<QQBotTarget, 'type' | 'targetId'>) =>
  bot.targets.find(t => t.type === target.type && t.targetId.trim() === target.targetId.trim())

function subscription(input: QQBotKeyword) {
  const keyword = input.keyword.trim()
  if (!keyword || keyword.length > 512 || /[\x00-\x1f]/.test(keyword)) throw new Error('请填写有效关键词')
  const excludeKeywords = [...new Set(input.excludeKeywords.map(term => term.trim()).filter(Boolean))]
  return { keyword, excludeKeywords }
}

export class QQService implements QQApi {
  private active = false
  private epoch = 0
  private connections = new Map<string, QQConnection>()
  private seen = new Set<string>()
  private writes = Promise.resolve()

  constructor(private engine: MonitorEngine, private secrets: Vault, private launch: () => QQPort,
    private changed: () => void) {
    engine.on('qqRemoved', (keyword, recipients) => {
      if (!this.active) return
      this.changed()
      if (!keyword) return // Drive deletions must never send administrator notices.
      for (const bot of recipients ?? []) this.connections.get(bot.id)?.removed(keyword, bot)
    })
  }

  start() {
    const settings = this.engine.settings()
    this.active = settings.qqFeatureEnabled === true
    if (this.active) for (const bot of settings.qqBots) if (bot.enabled) this.connect(bot)
  }

  stop() {
    this.active = false
    this.epoch++
    for (const connection of this.connections.values()) connection.stop()
    this.connections.clear()
  }

  // Serialize read-modify-write operations only. No gateway request holds this queue.
  private queue<T>(fn: () => Promise<T>) {
    const work = this.writes.then(fn)
    this.writes = work.then(() => {}, () => {})
    return work
  }

  toggle(enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new Error('无效的开关状态')
    if (!enabled) this.stop()
    const epoch = this.epoch
    return this.queue(async () => {
      const snapshot = await this.engine.setQQFeature(enabled)
      if (this.epoch === epoch) this.active = enabled
      return snapshot
    })
  }

  async config() {
    if (!this.active) return { bots: [] }
    const epoch = this.epoch
    const bots = await Promise.all(this.engine.settings().qqBots.map(async bot => ({
      ...bot, secretConfigured: await this.secrets.has(bot.id),
      status: this.connections.get(bot.id)?.status ?? '已停用'
    })))
    return { bots: this.epoch === epoch ? bots : [] }
  }

  private account(id: string) {
    const bot = this.engine.settings().qqBots.find(b => b.id === id)
    if (!this.active || !bot) throw new Error('请先开启 QQ 机器人并保存账号')
    return bot
  }

  private connect(bot: QQBotAccount) {
    this.connections.get(bot.id)?.stop()
    const connection = new QQConnection(this.changed, message => {
      const valid = () => this.active && !connection.stopped && this.connections.get(bot.id) === connection
      return this.queue(async () => {
        if (!valid()) return
        const reply = await this.receive(this.account(bot.id), message, valid)
        if (valid()) return reply
      })
    }, () => this.account(bot.id))
    this.connections.set(bot.id, connection)
    void connection.start(bot, () => this.secrets.get(bot.id), this.launch)
  }

  edit(edit: QQEdit) {
    const epoch = this.epoch
    const valid = () => this.active && epoch === this.epoch
    if (edit.kind === 'enable' && !edit.enabled) {
      this.connections.get(edit.id)?.stop()
      this.connections.delete(edit.id)
    }
    return this.queue(async () => {
      if (!valid()) throw new Error('QQ 机器人已停用')
      if (edit.kind === 'account') {
        const appId = edit.appId.trim()
        const bot: QQBotAccount = edit.id ? this.account(edit.id) :
          { id: randomUUID(), appId, enabled: false, targets: [], commandPanelIds: {} }
        if (bot.enabled) throw new Error('请先停用账号再修改凭据')
        if (!/^\d+$/.test(appId)) throw new Error('请填写数字 AppID')
        if (bot.appId && bot.appId !== appId) throw new Error('不同 AppID 请添加新账号')
        if (this.engine.settings().qqBots.some(row => row.id !== bot.id && row.appId === appId))
          throw new Error('此 AppID 已存在')
        const secret = edit.appSecret?.trim()
        const save = () => this.engine.saveQQBot({ ...bot, appId }, valid)
        if (secret) await this.secrets.replaceWithRollback(bot.id, secret, save)
        else await save()
      } else {
        const bot = this.account(edit.id)
        switch (edit.kind) {
          case 'delete': {
            if (bot.enabled) throw new Error('请先停用账号')
            await this.engine.removeQQBot(bot.id, valid)
            await this.secrets.delete(bot.id)
            break
          }
          case 'enable':
            if (typeof edit.enabled !== 'boolean') throw new Error('无效的开关状态')
            if (edit.enabled && (!bot.appId || !await this.secrets.has(bot.id))) throw new Error('请先保存 AppID 和密钥')
            bot.enabled = edit.enabled
            await this.engine.saveQQBot(bot, valid)
            if (valid() && bot.enabled) this.connect(bot)
            else {
              this.connections.get(bot.id)?.stop()
              this.connections.delete(bot.id)
            }
            break
          case 'target': {
            const targetId = edit.targetId.trim()
            if (!targetId || !['group', 'c2c'].includes(edit.type) || typeof edit.enabled !== 'boolean')
              throw new Error('请填写目标 openid')
            const target = findTarget(bot, edit)
            if (edit.target && target?.id !== edit.target) throw new Error('目标已变更，请刷新后重试')
            if (!edit.target && target) throw new Error('此目标已存在，请在下方编辑')
            const fields = { label: edit.label.trim(), enabled: edit.enabled }
            if (target) Object.assign(target, fields)
            else bot.targets.push({ id: randomUUID(), botId: bot.id, targetId, type: edit.type, keywords: [], ...fields })
            await this.engine.saveQQBot(bot, valid)
            break
          }
          case 'removeTarget':
            bot.targets = bot.targets.filter(row => row.id !== edit.target)
            await this.engine.saveQQBot(bot, valid)
            break
          case 'subscribe':
          case 'unsubscribe': {
            const target = bot.targets.find(row => row.id === edit.target)
            if (!target) throw new Error('目标已失效')
            if (edit.kind === 'subscribe') {
              await this.engine.subscribeQQ(target, subscription(edit), valid, true)
            } else {
              target.keywords = target.keywords.filter(k => !same(k.keyword, edit.keyword))
              await this.engine.saveQQBot(bot, valid)
            }
            break
          }
        }
      }
      if (valid()) this.changed()
    })
  }

  private async receive(bot: QQBotAccount, message: Incoming, valid: () => boolean) {
    const { target: source, content, messageId } = message
    if (!bot.enabled || source.botId !== bot.id || !source.targetId.trim()) return
    if (messageId) {
      const key = JSON.stringify([bot.id, source.type, source.targetId, messageId])
      if (this.seen.has(key)) return
      this.seen.add(key)
      if (this.seen.size > 4096) this.seen.delete(this.seen.values().next().value!)
    }
    let target = findTarget(bot, source)
    if (target && !target.enabled) return
    if (!target) {
      target = { ...source, id: randomUUID(), label: '', keywords: [], enabled: true }
      bot.targets.push(target)
      await this.engine.saveQQBot(bot, valid)
      if (!valid()) return
      this.changed()
    }
    const command = parseQQKeywordCommand(content)
    if (!command) return
    if (command.type === 'help') return qqKeywordHelp()
    if (command.type !== 'bind' && !target.label.trim()) return '请先发送 /bind 名称 绑定当前会话'
    const save = async (reply: string) => {
      await this.engine.saveQQBot(bot, valid)
      if (valid()) this.changed()
      return reply
    }
    switch (command.type) {
      case 'bind':
        target.label = command.name
        return save('已绑定当前会话：' + command.name)
      case 'list':
        return target.keywords.map(entry => entry.keyword +
          (entry.excludeKeywords.length ? '（屏蔽：' + entry.excludeKeywords.join('、') + '）' : '')).join('\n') || '当前会话暂无订阅'
      case 'clear':
        if (!command.confirmed) return '发送 /clear confirm 清空当前会话的全部订阅'
        target.keywords = []
        return save('已清空当前会话的订阅')
      case 'add': {
        const added = await this.engine.subscribeQQ(target, subscription(command), valid)
        if (added && valid()) this.changed()
        return added ? '已订阅：' + command.keyword : '已订阅该关键词'
      }
      case 'add-exclude':
      case 'remove': {
        const entry = target.keywords.find(k => same(k.keyword, command.keyword))
        if (!entry) return '当前会话未订阅该关键词'
        if (command.type === 'remove') {
          target.keywords = target.keywords.filter(k => k !== entry)
          return save('已移除当前会话的订阅：' + entry.keyword)
        }
        entry.excludeKeywords = [...new Set([...entry.excludeKeywords, ...command.excludeKeywords])]
        return save('当前会话已更新屏蔽词：' + entry.excludeKeywords.join('、'))
      }
    }
  }

  deliver(item: MercariItem, bots: QQBotAccount[]) {
    if (!this.active) return
    for (const bot of bots) this.connections.get(bot.id)?.deliver(item, bot)
  }

  private connected(id: string) {
    const bot = this.account(id)
    const connection = this.connections.get(id)
    if (!bot.enabled || !connection) throw new Error('请先启用账号')
    if (!bot.targets.some(t => t.enabled && t.targetId.trim() && t.label.trim()))
      throw new Error('请先绑定并启用至少一个目标')
    return { bot, connection }
  }

  async test(id: string) {
    const { bot, connection } = this.connected(id)
    return connection.request('test', bot)
  }

  async panels(id: string) {
    const { bot, connection } = this.connected(id)
    const result = await connection.request('panels', bot)
    return this.queue(async () => {
      const valid = () => this.active && !connection.stopped && this.connections.get(id) === connection
      await this.engine.saveQQBot({ ...this.account(id), commandPanelIds: result.panelIds }, valid)
      return result
    })
  }
}
