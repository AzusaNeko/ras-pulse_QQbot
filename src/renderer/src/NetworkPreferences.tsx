import { useEffect, useState, type JSX } from 'react'
import { validateNetwork, type ConnectionAttempt, type ConnectionMode, type NetworkRoute, type NetworkSettings } from '../../shared/network'

const names = { auto: '自动选择', system: '系统代理', proxy: '独立代理', direct: '直接连接' }
const hints = {
  auto: '优先直连。遇到连接错误或超时后改用下方代理，重新保存或重启时再试直连。',
  system: '跟随系统网络设置。关闭系统代理后，监控器也会使用系统的直连线路。',
  proxy: '仅煤炉使用下方代理。可关闭系统代理和 TUN，需保持代理服务运行。',
  direct: '忽略系统代理和下方代理设置，直接连接 Mercari。'
}

export function NetworkPreferences({ saved }: { saved: NetworkSettings }): JSX.Element {
  const [mode, setMode] = useState(saved.mode)
  const [protocol, setProtocol] = useState(saved.protocol)
  const [host, setHost] = useState(saved.host)
  const [port, setPort] = useState(String(saved.port))
  const [route, setRoute] = useState<NetworkRoute>()
  const [busy, setBusy] = useState<'test' | 'save'>()
  const [attempts, setAttempts] = useState<ConnectionAttempt[]>([])
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const usesProxy = mode === 'proxy' || mode === 'auto'
  const changed = saved.mode !== mode || (usesProxy && (host !== saved.host || Number(port) !== saved.port || protocol !== saved.protocol))

  useEffect(() => {
    let active = true
    void window.mercariPulse.getNetworkRoute().then(value => { if (active) setRoute(value) })
    const unsubscribe = window.mercariPulse.onMonitorEvent(event => {
      if (event.networkRoute) setRoute(event.networkRoute)
    })
    return () => { active = false; unsubscribe() }
  }, [])

  function clearResult(): void {
    setAttempts([])
    setMessage('')
    setError('')
  }

  async function submit(action: 'test' | 'save'): Promise<void> {
    clearResult()
    setBusy(action)
    try {
      const input = validateNetwork(usesProxy
        ? { mode, protocol, host, port: /^\d+$/.test(port) ? Number(port) : NaN }
        : { ...saved, mode })
      if (action === 'test') {
        setAttempts(await window.mercariPulse.testNetwork(input))
      } else {
        setRoute(await window.mercariPulse.saveNetwork(input))
        setHost(input.host)
        setProtocol(input.protocol)
        setPort(String(input.port))
        setMessage('已保存，新的连接设置已生效')
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message.replace(/^Error invoking remote method .*?: Error: /, '') : String(reason))
    } finally {
      setBusy(undefined)
    }
  }

  return <section className="settings-panel network-panel" aria-labelledby="network-title">
    <div className="network-heading">
      <h2 id="network-title">煤炉网络连接</h2>
      <span>当前线路　<b>{saved.mode === 'auto' && '自动 · '}{route ? names[route] : '读取中'}</b></span>
    </div>
    <fieldset disabled={!!busy} onChange={clearResult}>
      <div className="network-modes" role="radiogroup" aria-label="连接模式">
        {(Object.keys(names) as ConnectionMode[]).map(key => <label key={key}>
          <input type="radio" name="network-mode" value={key} checked={mode === key} onChange={() => setMode(key)} />
          <span>{names[key]}</span>
        </label>)}
      </div>
      <p className="network-hint">{hints[mode]}</p>
      {usesProxy && <div className="network-fields">
        <label>代理协议
          <select value={protocol} onChange={event => setProtocol(event.target.value as NetworkSettings['protocol'])}>
            <option value="http">HTTP</option>
            <option value="socks5">SOCKS5</option>
          </select>
        </label>
        <label>代理地址
          <input value={host} placeholder="127.0.0.1" spellCheck={false} onChange={event => setHost(event.target.value)} />
        </label>
        <label>端口
          <input value={port} placeholder="7897" inputMode="numeric" onChange={event => setPort(event.target.value)} />
        </label>
      </div>}
    </fieldset>
    <div className="network-actions">
      <small>{changed ? '尚未保存，测试不影响当前监控' : '连接测试会请求 Mercari 搜索接口'}</small>
      <button type="button" className="secondary-button" disabled={!!busy} onClick={() => void submit('test')}>
        {busy === 'test' ? '测试中…' : '连接测试'}
      </button>
      <button type="button" className="primary" disabled={!!busy} onClick={() => void submit('save')}>
        {busy === 'save' ? '保存中…' : '保存并应用'}
      </button>
    </div>
    <div className="network-feedback" role="status">
      {attempts.map(attempt => <div key={attempt.route} className={attempt.error ? 'network-error' : ''}>
        <b>{names[attempt.route]}</b>
        <span>{attempt.error || `连接成功，返回 ${attempt.count} 件商品`}</span>
        <time>{attempt.elapsedMs.toLocaleString()} ms</time>
      </div>)}
      {error && <div className="network-error">{error}</div>}
      {message && <div>{message}</div>}
    </div>
  </section>
}
