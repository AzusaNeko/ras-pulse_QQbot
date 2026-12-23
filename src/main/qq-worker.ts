import { QQBotNotifier } from './qq-bot-notifier'
import type { QQRequest, QQEvent } from './qq-transport'

// One disposable process per active account. The SDK can still create a socket
// after stop() if a gateway lookup was already in flight.
const port = process.parentPort
const post = (event: QQEvent) => port.postMessage(event)
let seq = 0
const replies = new Map<number, (text?: string) => void>()
let notifier: QQBotNotifier

async function receive(request: QQRequest) {
  switch (request.type) {
    case 'start':
      notifier = new QQBotNotifier({ get: async () => request.secret }, async () => {},
        (target, content, messageId) => new Promise(resolve => {
          const id = ++seq
          replies.set(id, resolve)
          post({ type: 'message', seq: id, messageId, target, content })
        }), (_, status) => post({ type: 'status', status }))
      await notifier.connect(request.bot)
      break
    case 'reply':
      replies.get(request.seq)?.(request.text)
      replies.delete(request.seq)
      break
    case 'removed':
      await notifier.sendKeywordRemovedByAdmin(request.keyword, request.bot.targets, request.bot)
      break
    case 'item':
      await notifier.sendItem(request.item, request.bot)
      break
    case 'test':
    case 'panels':
      post({ type: 'result', seq: request.seq, result: request.type === 'test'
        ? await notifier.sendTest(request.bot) : await notifier.syncCommandPanels(request.bot) })
  }
}

port.on('message', ({ data }: { data: QQRequest }) => {
  void receive(data).catch(() => {
    if (data.type === 'test' || data.type === 'panels') post({ type: 'result', seq: data.seq })
    else post({ type: 'status', status: '请求失败，请检查凭据、网络和开放平台权限' })
  })
})
post({ type: 'loaded' })
