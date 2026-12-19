import { defaultNetwork, validateNetwork, type ConnectionAttempt, type NetworkRoute, type NetworkSettings } from '../shared/network'
import { MercariClient, MercariTimeoutError, type FetchLike, type ShopsPageReader } from './mercari-client'

type ProxySession = Pick<Electron.Session, 'setProxy' | 'closeAllConnections'>
type NetworkSession = ProxySession & { fetch: FetchLike }

const DIRECT_TIMEOUT = 3000

// Only transport failures qualify. HTTP responses, TLS errors, user cancellation
// and rate limits must follow the normal monitor error/cooldown paths.
function transportFailure(error: unknown): boolean {
  return error instanceof Error && /\b(?:ERR_(?:CONNECTION_(?:CLOSED|REFUSED|RESET|ABORTED|FAILED|TIMED_OUT)|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|TIMED_OUT|NETWORK_CHANGED|INTERNET_DISCONNECTED)|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND)\b/.test(error.message)
}

function initialRoute(settings: NetworkSettings): NetworkRoute {
  return settings.mode === 'auto' ? 'direct' : settings.mode
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  const status = /^Mercari API (\d{3})/.exec(message)?.[1]
  if (status) return `Mercari 返回 HTTP ${status}，请稍后再试`
  if (error instanceof MercariTimeoutError || /TIMED_OUT/.test(message)) return '连接超时'
  if (/PROXY|TUNNEL|SOCKS/.test(message)) return '代理连接失败，请检查代理服务、协议和端口'
  if (/CERT_/.test(message)) return '证书验证失败'
  if (/NAME_NOT_RESOLVED/.test(message)) return '域名解析失败'
  if (transportFailure(error)) return '无法连接到服务器'
  return '未收到有效的商品列表，请检查网络设置'
}

async function configure(session: ProxySession, settings: NetworkSettings, route: NetworkRoute): Promise<void> {
  await session.setProxy(route === 'proxy'
    ? { mode: 'fixed_servers', proxyRules: `${settings.protocol}://${settings.host}:${settings.port}` }
    : { mode: route })
  await session.closeAllConnections()
}

export class MercariNetwork {
  private settings = defaultNetwork
  private current: NetworkRoute = 'system'
  private pending = Promise.resolve()
  private testing = false

  constructor(
    private readonly live: NetworkSession,
    private readonly shops: ProxySession,
    private readonly tester: NetworkSession,
    private readonly onChange?: (route: NetworkRoute) => void
  ) {}

  get route(): NetworkRoute { return this.current }

  async test(input: NetworkSettings): Promise<ConnectionAttempt[]> {
    const settings = validateNetwork(input)
    if (this.testing) throw new Error('已有连接测试正在进行')
    this.testing = true
    const results: ConnectionAttempt[] = []
    const routes: NetworkRoute[] = settings.mode === 'auto' ? ['direct', 'proxy'] : [settings.mode]
    try {
      for (const route of routes) {
        const start = Date.now()
        try {
          await configure(this.tester, settings, route)
          const timeout = settings.mode === 'auto' && route === 'direct' ? DIRECT_TIMEOUT : undefined
          const client = new MercariClient((url, init) => this.tester.fetch(url, init), timeout)
          const count = await client.testSearch()
          results.push({ route, elapsedMs: Date.now() - start, count })
          break
        } catch (error) {
          results.push({ route, elapsedMs: Date.now() - start, error: describeError(error) })
          if (error instanceof Error && /^Mercari API /.test(error.message)) break
          if (!(error instanceof MercariTimeoutError) && !transportFailure(error)) break
        }
      }
      return results
    } finally {
      this.testing = false
    }
  }

  readonly fetch: FetchLike = (url, init) => {
    // Leave time for the second attempt within the 2.5 s thumbnail budget.
    const timeout = new URL(url).hostname === 'api.mercari.jp' ? DIRECT_TIMEOUT : 1100
    return this.routed(init?.signal, timeout, signal => this.live.fetch(url, { ...init, signal }))
  }

  shopsReader(read: ShopsPageReader): ShopsPageReader {
    return (url, signal) => this.routed(signal, 7000, attempt => read(url, attempt))
  }

  private async routed<T>(signal: AbortSignal | null | undefined, timeoutMs: number, request: (signal: AbortSignal) => Promise<T>): Promise<T> {
    await this.pending
    const parent = signal ?? new AbortController().signal
    parent.throwIfAborted()
    const settings = this.settings
    if (settings.mode !== 'auto' || this.current !== 'direct') return request(parent)

    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), timeoutMs)
    try {
      return await request(AbortSignal.any([parent, deadline.signal]))
    } catch (error) {
      if (parent.aborted || (!deadline.signal.aborted && !transportFailure(error))) throw error
      await this.enqueue(async () => {
        if (settings !== this.settings || this.current !== 'direct' || parent.aborted) return
        try {
          await this.switchRoute(settings, 'proxy')
        } catch (failure) {
          await this.switchRoute(settings, 'direct')
          throw failure
        }
        this.current = 'proxy'
        this.onChange?.('proxy')
      })
      parent.throwIfAborted()
      if (settings !== this.settings) throw error
      return request(parent)
    } finally {
      clearTimeout(timer)
    }
  }

  private async switchRoute(settings: NetworkSettings, route: NetworkRoute): Promise<void> {
    const results = await Promise.allSettled([this.live, this.shops].map(s => configure(s, settings, route)))
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  private enqueue(change: () => Promise<void>): Promise<void> {
    const result = this.pending.then(change)
    this.pending = result.catch(() => undefined)
    return result
  }

  apply(input: NetworkSettings, save?: (settings: NetworkSettings) => Promise<void>): Promise<void> {
    const settings = validateNetwork(input)
    return this.enqueue(async () => {
      const route = initialRoute(settings)
      try {
        await this.switchRoute(settings, route)
        await save?.(settings)
      } catch (error) {
        await this.switchRoute(this.settings, this.current)
        throw error
      }
      this.settings = settings
      this.current = route
      this.onChange?.(route)
    })
  }
}
