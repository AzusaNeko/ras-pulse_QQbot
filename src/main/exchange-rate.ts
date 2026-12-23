import { readFile, writeFile } from 'node:fs/promises'
import { beijingTime, currentQuote, type RateState, type YenQuote } from '../shared/exchange-rate'

const endpoints = ['https://www.boc.cn/sourcedb/whpj/', 'https://www.bankofchina.com/sourcedb/whpj/']
const maxBytes = 512 * 1024
type Sender = (url: string, init: RequestInit) => Promise<Response>

function valid(q: YenQuote, now: number) {
  return q && Number.isFinite(q.per100) && q.per100 >= 0.1 && q.per100 <= 50 &&
    Number.isSafeInteger(q.publishedAt) && Number.isSafeInteger(q.checkedAt) &&
    q.checkedAt <= now + 300_000 && q.publishedAt <= q.checkedAt + 300_000 &&
    !!currentQuote({ quote: q }, now)
}

function cells(row: string) {
  return Array.from(row.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi),
    match => match[1].replace(/<[^>]*>/g, '').replace(/&nbsp;|\s+/g, ' ').trim())
}

export function parseYenQuote(html: string, now: number): YenQuote {
  let header: string[] = []
  for (const [row] of html.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)) {
    const columns = cells(row)
    if (columns.includes('货币名称')) { header = columns; continue }
    if (columns[header.indexOf('货币名称')] !== '日元' || columns.length !== header.length) continue
    const raw = columns[header.indexOf('现汇卖出价')] ?? ''
    const date = columns[header.indexOf('发布日期')]?.replaceAll('/', '-')
    const time = columns[header.indexOf('发布时间')]
    if (!/^\d{1,2}(?:\.\d{1,4})?$/.test(raw) || !date ||
        !/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?$/.test(date) ||
        !/^\d{2}:\d{2}:\d{2}$/.test(time) || (date.length > 10 && date.slice(11) !== time)) continue
    const stamp = date.slice(0, 10) + ' ' + time
    const quote = { per100: Number(raw), publishedAt: Date.parse(stamp.replace(' ', 'T') + '+08:00'), checkedAt: now }
    if (valid(quote, now) && beijingTime(quote.publishedAt) === stamp) return quote
  }
  throw new Error('未找到有效的日元现汇卖出价')
}

async function loadQuote(send: Sender, url: string) {
  const response = await send(url, {
    credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(6000)
  })
  if (!response.ok || !response.body) throw new Error('牌价暂不可用')
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.byteLength
    if (length > maxBytes) throw new Error('牌价响应过大')
    chunks.push(chunk)
  }
  return parseYenQuote(Buffer.concat(chunks).toString('utf8'), Date.now())
}

export class ExchangeRates {
  private state: RateState = {}
  private lastAttempt = -Infinity
  private pending?: Promise<RateState>
  private loaded = false

  constructor(private readonly send: Sender, private readonly cacheFile: string) {}

  snapshot(): RateState {
    return { quote: currentQuote(this.state), failed: this.state.failed }
  }

  read(manual = false, hidden = false): Promise<RateState> {
    if (this.pending) return this.pending
    const elapsed = Date.now() - this.lastAttempt
    const delay = manual ? 5000 : hidden ? 295_000 : 55_000
    if (elapsed >= 0 && elapsed < delay) return Promise.resolve(this.snapshot())
    this.lastAttempt = Date.now()
    this.pending = this.refresh().finally(() => { this.pending = undefined })
    return this.pending
  }

  private async refresh() {
    if (!this.loaded) {
      this.loaded = true
      try {
        const q = JSON.parse(await readFile(this.cacheFile, 'utf8'))
        if (valid(q, Date.now())) this.state.quote = { per100: q.per100, publishedAt: q.publishedAt, checkedAt: q.checkedAt }
      } catch { /* First run or unusable cache. */ }
    }
    for (const url of endpoints) {
      try {
        const quote = await loadQuote(this.send, url)
        if (quote.publishedAt < (this.state.quote?.publishedAt ?? 0)) continue
        this.state = { quote }
        await writeFile(this.cacheFile, JSON.stringify(quote), 'utf8').catch(() => undefined)
        return this.snapshot()
      } catch { /* Try the bank's alternate domain before falling back to the cache. */ }
    }
    this.state.failed = true
    return this.snapshot()
  }
}
