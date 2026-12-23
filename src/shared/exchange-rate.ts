/** Chinese yuan for 100 Japanese yen, using the bank's FX selling quote. */
export type YenQuote = { per100: number; publishedAt: number; checkedAt: number }
export type RateState = { quote?: YenQuote; failed?: boolean }
export const priceDisplays = { dual: '双币显示', jpy: '仅日元', cny: '仅人民币' } as const
export type PriceDisplay = keyof typeof priceDisplays
export const defaultPriceDisplay: PriceDisplay = 'dual'
export type PriceView = RateState & { display?: PriceDisplay }

export function isPriceDisplay(value: unknown): value is PriceDisplay {
  return typeof value === 'string' && Object.hasOwn(priceDisplays, value)
}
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

export function yenPrice(yen: number) {
  return '¥' + yen.toLocaleString('ja-JP')
}

export function primaryPrice(yen: number, view: PriceView) {
  if (view.display !== 'cny') return yenPrice(yen)
  const quote = currentQuote(view)
  const amount = quote && yuanAmount(yen, quote)
  if (!amount) return '暂无人民币估价'
  const note = rateNote(view)
  return '￥' + amount + (note ? '（' + note + '）' : '')
}

export function notificationPrice(yen: number, rate: PriceView = {}) {
  const estimate = (rate.display ?? defaultPriceDisplay) === 'dual' && estimatedPrice(yen, rate)
  return primaryPrice(yen, rate) + (estimate ? '  ' + estimate : '')
}

// Some stored listing summaries predate the currency selector. Convert only
// the engine's own price clause, leaving titles, IDs and stored logs untouched.
export function displayUpdate(summary: string, rate: PriceView, showPrice = true) {
  if (showPrice && rate.display !== 'cny') return summary
  return summary.replace(/^价格 ¥([\d,]+) → ¥([\d,]+)(?=；|$)/, (_, old: string, next: string) => {
    if (!showPrice || !currentQuote(rate)) return '价格已变化'
    const format = (text: string) => primaryPrice(Number(text.replaceAll(',', '')), rate)
    return '价格 ' + format(old) + ' → ' + format(next)
  })
}
