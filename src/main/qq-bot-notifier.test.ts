import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { QQBotNotifier } from './qq-bot-notifier'

const clients: EventEmitter[] = []
const replies: string[] = []
vi.mock('@tencent-connect/qqbot-nodejs', () => ({
  QQBot: class extends EventEmitter {
    async start() { clients.push(this) }
    stop() { /* The SDK stops transport but retains all listeners. */ }
    async sendText(_target: unknown, body: string) { replies.push(body) }
  }
}))

it('replies exactly once after disabling and re-enabling the same QQ account', async () => {
  const notifier = new QQBotNotifier({ get: async () => 'test-only' }, async () => {}, async () => 'ok')
  const account = { id: 'bot', enabled: true, appId: '100', targets: [], commandPanelIds: {} }
  await notifier.connect(account)
  await notifier.connect({ ...account, enabled: false })
  await notifier.connect(account)
  clients.at(-1)!.emit('message', {}, { replyTarget: { scope: 'group', targetId: 'chat' }, content: '/list' })
  await new Promise(resolve => setImmediate(resolve))
  expect(replies).toEqual(['ok'])
  notifier.stop()
})
