/** Chinese yuan for 100 Japanese yen, using the bank's FX selling quote. */
export type YenQuote = { per100: number; publishedAt: number; checkedAt: number }
export type RateState = { quote?: YenQuote; failed?: boolean }
const day = 86_400_000
export const maxQuoteAge = 3 * day
const yuan = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

export function beijingTime(time: number) {
  return new Date(time + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')
}

export function currentQuote({ quote }: RateState, now = Date.now()) {
  if (quote && quote.publishedAt <= now + 300_000 && now - quote.publishedAt <= maxQuoteAge) return quote
}

export function rateNote(state: RateState, now = Date.now()) {
  const q = currentQuote(state, now)
  if (!q) return ''
  const date = beijingTime(q.publishedAt)
  if (date.slice(0, 10) !== beijingTime(now).slice(0, 10)) return date.slice(5, 10).replace('-', '/')
  if (state.failed || now - q.checkedAt > 10 * 60_000) return '缓存'
  return ''
}

export function yuanAmount(yen: number, quote: YenQuote) {
  if (!Number.isSafeInteger(yen) || yen < 0) return ''
  // Multiplying by CNY per 100 JPY gives fen. Round once, at the half-fen.
  const fen = (BigInt(yen) * BigInt(Math.round(quote.per100 * 10000)) + 5000n) / 10000n
  return yuan.format(Number(fen) / 100)
}

export function estimatedPrice(yen: number, state: RateState, now = Date.now()) {
  const q = currentQuote(state, now)
  const amount = q && yuanAmount(yen, q)
  if (!amount) return ''
  const note = rateNote(state, now)
  return '约 ' + amount + ' 元' + (note ? '（' + note + '）' : '')
}

export function notificationPrice(yen: number, rate: RateState = {}) {
  const estimate = estimatedPrice(yen, rate)
  return '¥' + yen.toLocaleString('ja-JP') + (estimate ? '  ' + estimate : '')
}
