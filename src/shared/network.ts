export type ConnectionMode = 'auto' | 'system' | 'proxy' | 'direct'
export type NetworkRoute = Exclude<ConnectionMode, 'auto'>

export interface NetworkSettings {
  mode: ConnectionMode
  protocol: 'http' | 'socks5'
  host: string
  port: number
}

export interface ConnectionAttempt {
  route: NetworkRoute
  elapsedMs: number
  error?: string
  count?: number
}

export const defaultNetwork: NetworkSettings = {
  mode: 'system', protocol: 'http', host: '127.0.0.1', port: 7897
}

/** Accept one bare host, never a URL, credentials or Chromium proxy rule list. */
export function validateNetwork(value: unknown): NetworkSettings {
  if (!value || typeof value !== 'object') throw new Error('网络设置无效')
  const { mode, protocol, port, host: inputHost } = value as Partial<NetworkSettings>
  if (mode !== 'auto' && mode !== 'system' && mode !== 'proxy' && mode !== 'direct') throw new Error('请选择有效的连接模式')
  if (protocol !== 'http' && protocol !== 'socks5') throw new Error('请选择 HTTP 或 SOCKS5')
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口需为 1 到 65535 的整数')
  const raw = typeof inputHost === 'string' ? inputHost.trim() : ''
  let host: string
  try {
    const address = raw.includes(':') && !raw.startsWith('[') ? '[' + raw + ']' : raw
    if (!/^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])$/i.test(address)) throw new Error()
    host = new URL('http://' + address).hostname
    if (/^[0-9.]+$/.test(host) && host !== raw) throw new Error()
    if (!host.startsWith('[') && (host.length > 253 || !host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)))) throw new Error()
  } catch {
    throw new Error('代理地址请填写 IP 或主机名，不含协议、端口或路径')
  }
  return { mode, protocol, host, port }
}
