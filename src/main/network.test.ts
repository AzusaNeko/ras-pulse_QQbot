import { describe, expect, it, vi } from 'vitest'
import { defaultNetwork, validateNetwork } from '../shared/network'
import { MercariNetwork } from './network'

const proxy = { ...defaultNetwork, mode: 'proxy' as const }

function fixture() {
  const makeSession = () => ({
    setProxy: vi.fn(async (_config: Electron.ProxyConfig) => {}),
    closeAllConnections: vi.fn(async () => {}),
    fetch: vi.fn(async (_url: string, _options?: RequestInit) => Response.json({ items: [] }))
  })
  const live = makeSession(), shops = makeSession(), test = makeSession()
  const network = new MercariNetwork(live, shops, test)
  return { network, live, shops, test }
}

describe('Mercari connections', () => {
  it('uses the saved route on both Mercari sessions without changing unrelated system settings', async () => {
    const { network, live, shops } = fixture()
    await network.apply(defaultNetwork)
    await network.apply({ ...proxy, mode: 'direct' })
    await network.apply(proxy)
    await network.apply({ ...proxy, protocol: 'socks5', host: 'localhost', port: 1080 })
    for (const session of [live, shops]) {
      expect(session.setProxy.mock.calls.map(([config]) => config)).toEqual([
        { mode: 'system' }, { mode: 'direct' },
        { mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:7897' },
        { mode: 'fixed_servers', proxyRules: 'socks5://localhost:1080' }
      ])
      expect(session.closeAllConnections).toHaveBeenCalledTimes(4)
    }
    expect(network.route).toBe('proxy')
  })

  it('validates endpoint syntax and rejects malformed IPC values', () => {
    expect(validateNetwork({ ...proxy, host: ' 192.168.1.9 ' }).host).toBe('192.168.1.9')
    expect(validateNetwork({ ...proxy, host: '::1' }).host).toBe('[::1]')
    for (const host of ['', 'http://user:pw@host', 'a/path', 'a?x=1', 'a:123', 'localhost;direct://', 'a b', '999.1.1.1']) {
      expect(() => validateNetwork({ ...proxy, host })).toThrow()
    }
    for (const port of [0, 65536, 2.3, NaN, '7897']) {
      expect(() => validateNetwork({ ...proxy, port })).toThrow()
    }
    expect(() => validateNetwork({ ...proxy, mode: 'other' })).toThrow()
    expect(() => validateNetwork({ ...proxy, protocol: 'ftp' })).toThrow()
  })
})

it('switches both sessions once for concurrent transport failures, then reuses the proxy', async () => {
  const { network, live, shops } = fixture()
  await network.apply({ ...proxy, mode: 'auto' })
  live.fetch.mockRejectedValueOnce(new Error('net::ERR_CONNECTION_TIMED_OUT'))
    .mockRejectedValueOnce(new Error('net::ERR_NAME_NOT_RESOLVED'))
  const responses = await Promise.all([network.fetch('https://api.mercari.jp/'), network.fetch('https://api.mercari.jp/')])
  expect(responses.every(response => response.ok)).toBe(true)
  expect(network.route).toBe('proxy')
  expect(shops.setProxy.mock.calls.map(([config]) => config.mode)).toEqual(['direct', 'fixed_servers'])
  await network.fetch('https://api.mercari.jp/')
  expect(live.fetch).toHaveBeenCalledTimes(5)
})

it('never retries an HTTP refusal, certificate error or caller cancellation via a proxy', async () => {
  const { network, live } = fixture()
  await network.apply({ ...proxy, mode: 'auto' })
  for (const status of [401, 403, 429, 500]) {
    live.fetch.mockResolvedValueOnce(new Response('', { status }))
    expect((await network.fetch('https://api.mercari.jp/')).status).toBe(status)
  }
  live.fetch.mockRejectedValueOnce(new Error('net::ERR_CERT_AUTHORITY_INVALID'))
  await expect(network.fetch('https://api.mercari.jp/')).rejects.toThrow('ERR_CERT')
  await expect(network.fetch('https://api.mercari.jp/', { signal: AbortSignal.abort() })).rejects.toThrow()
  expect(network.route).toBe('direct')
  expect(live.fetch).toHaveBeenCalledTimes(5)
})

it('restores the previous active proxy if a settings write fails', async () => {
  const { network, live } = fixture()
  await network.apply(proxy)
  await expect(network.apply({ ...proxy, mode: 'direct' }, async () => { throw new Error('disk full') })).rejects.toThrow('disk full')
  expect(network.route).toBe('proxy')
  expect(live.setProxy.mock.lastCall?.[0].proxyRules).toBe('http://127.0.0.1:7897')
})

it('tests unsaved auto settings against Mercari search in isolation with timings for each attempt', async () => {
  const { network, live, test } = fixture()
  await network.apply(defaultNetwork)
  test.fetch.mockRejectedValueOnce(new Error('net::ERR_CONNECTION_RESET'))
    .mockResolvedValueOnce(Response.json({ items: [{ id: 'm1', name: 'test', price: 100 }] }))
  const results = await network.test({ ...proxy, mode: 'auto', port: 9999 })
  expect(results).toMatchObject([
    { route: 'direct', elapsedMs: expect.any(Number), error: expect.any(String) },
    { route: 'proxy', elapsedMs: expect.any(Number), count: 1 }
  ])
  expect(test.fetch.mock.calls[0][0]).toBe('https://api.mercari.jp/v2/entities:search')
  expect(test.setProxy.mock.lastCall?.[0].proxyRules).toBe('http://127.0.0.1:9999')
  expect(network.route).toBe('system')
  expect(live.setProxy).toHaveBeenCalledOnce()
  expect(live.fetch).not.toHaveBeenCalled()
})

it('fails a connection test on an invalid response and does not switch routes on 429', async () => {
  const { network, test } = fixture()
  test.fetch.mockResolvedValueOnce(Response.json({ error: 'invalid response' }))
    .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
  expect(await network.test(defaultNetwork)).toMatchObject([{ route: 'system', error: expect.any(String) }])
  expect(await network.test({ ...proxy, mode: 'auto' })).toMatchObject([{ route: 'direct', error: expect.stringContaining('429') }])
  expect(test.fetch).toHaveBeenCalledTimes(2)
})

it('falls back on a direct timeout inside the parent request budget', async () => {
  vi.useFakeTimers()
  try {
    const { network, live } = fixture()
    await network.apply({ ...proxy, mode: 'auto' })
    live.fetch.mockImplementationOnce(async (_url, init) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Timeout', 'AbortError')))
    }))
    const response = network.fetch('https://api.mercari.jp/v2/entities:search')
    await vi.advanceTimersByTimeAsync(3000)
    expect((await response).ok).toBe(true)
    expect(network.route).toBe('proxy')
    await network.apply({ ...proxy, mode: 'auto' })
    expect(network.route).toBe('direct')
  } finally { vi.useRealTimers() }
})

it('shares the active route with Shops but never falls back from an explicit proxy', async () => {
  const { network, live } = fixture()
  const page = { scripts: ['offer'] }
  const read = vi.fn().mockRejectedValueOnce(new Error('net::ERR_CONNECTION_REFUSED')).mockResolvedValueOnce(page)
  await network.apply({ ...proxy, mode: 'auto' })
  expect(await network.shopsReader(read)('https://jp.mercari.com/shops/product/test', new AbortController().signal)).toEqual(page)
  expect(network.route).toBe('proxy')
  await network.apply(proxy)
  live.fetch.mockRejectedValueOnce(new Error('net::ERR_PROXY_CONNECTION_FAILED'))
  await expect(network.fetch('https://api.mercari.jp/')).rejects.toThrow('PROXY_CONNECTION_FAILED')
  expect(network.route).toBe('proxy')
  expect(live.fetch).toHaveBeenCalledOnce()
})
