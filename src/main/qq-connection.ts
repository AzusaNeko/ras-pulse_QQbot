import type { MercariItem, QQBotAccount, QQCommandPanelSyncResult } from '../shared/types'
import type { QQDeliveryResult } from './qq-bot-notifier'
import type { QQEvent, QQPort } from './qq-transport'

type Outcome = QQDeliveryResult | QQCommandPanelSyncResult
type Incoming = Extract<QQEvent, { type: 'message' }>

export class QQConnection {
  private port?: QQPort
  private closed = false
  private loaded = false
  private backlog: Array<{ item: MercariItem; bot: QQBotAccount }> = []

  private seq = 0
  private pending = new Map<number, (result?: Outcome) => void>()
  status = '连接中'
  get stopped() { return this.closed }

  constructor(
    private readonly changed: () => void,
    private readonly incoming: (message: Incoming) => Promise<string | undefined>,
    private readonly current?: () => QQBotAccount
  ) {}

  async start(bot: QQBotAccount, read: () => Promise<string | undefined>, launch: () => QQPort) {
    try {
      const secret = await read()
      if (this.closed) return
      if (!secret) throw new Error()
      const port = this.port = launch()
      port.on('exit', () => {
        if (this.closed) return
        this.port = undefined
        this.stop()
        this.update('连接中断，请重新连接')
      })
      port.on('message', event => {
        if (this.closed) return
        switch (event.type) {
          case 'loaded':
            if (this.loaded) return
            port.postMessage({ type: 'start', bot: { ...bot, targets: [] }, secret })
            this.loaded = true
            for (const listing of this.backlog.splice(0)) {
              const account = this.current?.() ?? listing.bot
              const ids = new Set(listing.bot.targets.map(t => t.id))
              this.deliver(listing.item, { ...account, targets: account.targets.filter(t => ids.has(t.id)) })
            }
            break
          case 'message':
            void this.incoming(event).catch(() => '处理失败，请稍后重试').then(text => {
              if (!this.closed) port.postMessage({ type: 'reply', seq: event.seq, text })
            })
            break
          case 'result':
            this.pending.get(event.seq)?.(event.result)
            break
          case 'status':
            this.update(event.status)
        }
      })
    } catch {
      if (this.closed) return
      this.stop()
      this.update('连接失败，请检查本机加密存储并重新保存密钥')
    }
  }

  private update(status: string) {
    this.status = status
    this.changed()
  }

  stop() {
    this.closed = true
    this.backlog = []
    this.port?.kill()
    this.port = undefined
    for (const finish of this.pending.values()) finish()
  }

  removed(keyword: string, bot: QQBotAccount) {
    this.backlog = this.backlog.filter(row => row.item.keyword.toLowerCase() !== keyword.toLowerCase())
    if (this.loaded) this.port?.postMessage({ type: 'removed', keyword, bot })
  }

  deliver(item: MercariItem, bot: QQBotAccount) {
    if (this.closed) return
    if (!this.loaded) {
      this.backlog.push({ item, bot })
      return
    }
    this.port?.postMessage({ type: 'item', item, bot })
  }

  request(type: 'test', bot: QQBotAccount): Promise<QQDeliveryResult>
  request(type: 'panels', bot: QQBotAccount): Promise<QQCommandPanelSyncResult>
  request(type: 'test' | 'panels', bot: QQBotAccount): Promise<Outcome> {
    const port = this.port
    if (!port || this.status === '连接中') throw new Error('请等待机器人连接成功')
    if (this.pending.size) throw new Error('上一次操作尚未结束')
    const seq = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.pending.get(seq)?.(), 30_000)
      this.pending.set(seq, result => {
        clearTimeout(timer)
        this.pending.delete(seq)
        if (result) resolve(result)
        else reject(new Error('QQ 请求未完成，请检查账号状态、网络与开放平台权限'))
      })
      port.postMessage({ type, seq, bot })
    })
  }
}
