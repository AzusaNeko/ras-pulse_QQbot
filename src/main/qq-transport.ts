import type { MercariItem, QQBotAccount, QQBotTarget, QQCommandPanelSyncResult } from '../shared/types'
import type { QQDeliveryResult } from './qq-bot-notifier'

export type QQRequest =
  | { type: 'start'; bot: QQBotAccount; secret: string }
  | { type: 'reply'; seq: number; text?: string }
  | { type: 'removed'; bot: QQBotAccount; keyword: string }
  | { type: 'item'; bot: QQBotAccount; item: MercariItem }
  | { type: 'test' | 'panels'; bot: QQBotAccount; seq: number }

export type QQEvent =
  | { type: 'loaded' }
  | { type: 'status'; status: string }
  | { type: 'message'; seq: number; messageId: string; target: QQBotTarget; content: string }
  | { type: 'result'; seq: number; result?: QQDeliveryResult | QQCommandPanelSyncResult }

export interface QQPort {
  postMessage(request: QQRequest): void
  kill(): boolean
  on(type: 'message', listener: (event: QQEvent) => void): unknown
  on(type: 'exit', listener: () => void): unknown
}
