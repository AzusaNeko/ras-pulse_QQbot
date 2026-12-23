import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { beijingTime, displayUpdate, estimatedPrice, maxQuoteAge, notificationPrice, rateNote, yuanAmount } from '../shared/exchange-rate'
import { ExchangeRates, parseYenQuote } from './exchange-rate'

const now = Date.parse('2026-12-23T10:18:00Z')
const publishedAt = Date.parse('2026-12-23T10:10:48Z')
const quote = { per100: 4.159, publishedAt, checkedAt: now }
function table(value = '4.159', date = '2026/12/23 18:10:48', time = '18:10:48') {
  return `<table><tr><th>货币名称</th><th>现汇买入价</th><th>现钞买入价</th>
    <th>现汇卖出价</th><th>现钞卖出价</th><th>中行折算价</th><th>发布日期</th><th>发布时间</th></tr>
    <tr><td>美元</td><td>680</td></tr>
    <tr data-currency='日元'><td>日元</td><td>4.1271</td><td>4.1271</td>
      <td>${value}</td><td>4.1728</td><td>4.1493</td><td class="pjrq">${date}</td><td>${time}</td></tr></table>`
}

let dir: string, file: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pulse-rates-'))
  file = join(dir, 'quote.json')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

it('按列名选择现汇卖出价，兼容单独日期和带时间的日期，统一使用北京时间', () => {
  expect(parseYenQuote(table(), now)).toEqual(quote)
  expect(parseYenQuote(table('4.1590', '2026/12/23'), now)).toEqual(quote)
  expect(beijingTime(quote.publishedAt)).toBe('2026-12-23 18:10:48')
  expect(parseYenQuote(table().replace('现汇卖出价', '临时').replace('中行折算价', '现汇卖出价'), now).per100).toBe(4.1493)
})

it('缺失表头、错币种、异常单位、坏数据、过旧和未来的牌价一律不用', () => {
  for (const html of ['<html>网络错误</html>', table().replace('现汇卖出价', '卖出价'),
    table().replace('<td>日元', '<td>韩元'), table('0.0416'), table('400'), table('NaN'), table(''), table('0'),
    table('4.1000', '2026/12/24'), table('4', '2026/12/19'), table('4', '2026/12/23 18:10:48', '18:10:09')]) {
    expect(() => parseYenQuote(html, now)).toThrow()
  }
})

it('按每百日元计算，精确到分，保留原价且不用无效价格或过期汇率', () => {
  expect(yuanAmount(100, quote)).toBe('4.16')
  expect(yuanAmount(1000, quote)).toBe('41.59')
  expect(yuanAmount(12800, quote)).toBe('532.35')
  expect(yuanAmount(500, { ...quote, per100: 4.159 })).toBe('20.80')
  expect(yuanAmount(0, quote)).toBe('0.00')
  expect(yuanAmount(-1, quote)).toBe('')
  expect(yuanAmount(NaN, quote)).toBe('')
  expect(notificationPrice(5000, { quote })).toBe('¥5,000  约 207.95 元')
  expect(notificationPrice(5000)).toBe('¥5,000')
  expect(estimatedPrice(5000, { quote }, publishedAt + maxQuoteAge + 1)).toBe('')
  expect(rateNote({ quote }, Date.parse('2026-12-23T16:01:00Z'))).toBe('12/23')
  expect(rateNote({ quote, failed: true }, now)).toBe('缓存')
})

it('请求合并，前台每分钟、后台每五分钟最多一次，手动刷新有短冷却', async () => {
  const send = vi.fn(async () => new Response(table()))
  const rates = new ExchangeRates(send, file)
  const [a, b] = await Promise.all([rates.read(), rates.read(true)])
  expect(a).toEqual({ quote }); expect(b).toEqual(a)
  expect(send).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledWith('https://www.boc.cn/sourcedb/whpj/',
    expect.objectContaining({ credentials: 'omit', cache: 'no-store', redirect: 'error' }))
  await rates.read(true)
  expect(send).toHaveBeenCalledTimes(1)
  vi.setSystemTime(now + 6000)
  await rates.read(); await rates.read(true)
  expect(send).toHaveBeenCalledTimes(2)
  vi.setSystemTime(now + 66000)
  await rates.read(false, true)
  expect(send).toHaveBeenCalledTimes(2)
  await rates.read()
  expect(send).toHaveBeenCalledTimes(3)
  vi.setSystemTime(now + 366000)
  await rates.read(false, true)
  expect(send).toHaveBeenCalledTimes(4)
})

it('三种价格显示共用一份日元报价，丢失或过期时不把原价冒充人民币', () => {
  expect(notificationPrice(5000, { quote })).toBe('¥5,000  约 207.95 元')
  expect(notificationPrice(5000, { quote, display: 'dual' })).toBe('¥5,000  约 207.95 元')
  expect(notificationPrice(5000, { quote, display: 'jpy' })).toBe('¥5,000')
  expect(notificationPrice(5000, { quote, display: 'cny' })).toBe('￥207.95')
  expect(notificationPrice(5000, { quote, failed: true, display: 'cny' })).toBe('￥207.95（缓存）')
  expect(notificationPrice(5000, { failed: true, display: 'cny' })).toBe('暂无人民币估价')
  vi.setSystemTime(now + maxQuoteAge)
  expect(notificationPrice(5000, { quote, display: 'cny' })).toBe('暂无人民币估价')
  expect(notificationPrice(5000, { quote, display: 'dual' })).toBe('¥5,000')
})

it('按当前选择转换存量商品价差摘要，隐藏价格时移除金额', () => {
  const text = '价格 ¥5,000 → ¥1,000；商品标题已修改'
  expect(displayUpdate(text, { quote, display: 'cny' })).toBe('价格 ￥207.95 → ￥41.59；商品标题已修改')
  expect(displayUpdate(text, { quote, display: 'jpy' })).toBe(text)
  expect(displayUpdate(text, { quote }, false)).toBe('价格已变化；商品标题已修改')
  expect(displayUpdate(text, { display: 'cny' })).toBe('价格已变化；商品标题已修改')
})

it('主站失败用中行备用域名，重启后断网展示带标记缓存，过期后只显示日元', async () => {
  const send = vi.fn().mockResolvedValueOnce(new Response('blocked', { status: 503 }))
    .mockResolvedValueOnce(new Response(table()))
  expect(await new ExchangeRates(send, file).read()).toEqual({ quote })
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(quote)
  expect(send.mock.calls[1][0]).toBe('https://www.bankofchina.com/sourcedb/whpj/')
  const offline = new ExchangeRates(vi.fn().mockRejectedValue(new Error('offline')), file)
  expect(await offline.read()).toEqual({ quote, failed: true })
  vi.setSystemTime(now + maxQuoteAge)
  expect(offline.snapshot().quote).toBeUndefined()
})

it('无法读取缓存时价格留空，恢复网络重新显示，防止回退到更早报价', async () => {
  await writeFile(file, '{"checkedAt":"x"}')
  const send = vi.fn().mockResolvedValueOnce(new Response('x'.repeat(525000)))
    .mockResolvedValueOnce(new Response('invalid'))
    .mockResolvedValueOnce(new Response(table()))
    .mockImplementation(async () => new Response(table('4.13', '2026/12/22')))
  const service = new ExchangeRates(send, file)
  expect((await service.read()).quote).toBeUndefined()
  vi.setSystemTime(now + 60_000)
  expect((await service.read()).quote?.per100).toBe(4.159)
  vi.setSystemTime(now + 120_000)
  const old = await service.read()
  expect(old.failed).toBe(true)
  expect(old.quote?.publishedAt).toEqual(publishedAt)
})
