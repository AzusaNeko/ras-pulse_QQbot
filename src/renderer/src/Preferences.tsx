import { useEffect, useState, type JSX, type ReactNode } from 'react'
import { Bell, Globe, Palette, Plus, SlidersHorizontal, Settings2, Smartphone, X } from 'lucide-react'
import type {
  AppSnapshot,
  BarkConfig,
  BarkDeviceConfig,
  SaveBarkConfigInput,
  SpeedQuota
} from '../../shared/types'
import { ThemePicker, type Action } from './Controls'
import { NetworkPreferences } from './NetworkPreferences'
import { PriceSelector } from './ExchangeRate'
import { IntervalOptions } from './MonitorWorkspace'
import { MAX_QUOTA } from '../../shared/intervals'

function BarkSettingsPanel({
  config,
  onChange,
  onNotice
}: {
  config: BarkConfig
  onChange: (config: BarkConfig) => void
  onNotice: (message: string) => void
}): JSX.Element {
  const [draft, setDraft] = useState(config)
  const [deviceKeys, setDeviceKeys] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [testingId, setTestingId] = useState<string>()

  useEffect(() => {
    setDraft(config)
    setDeviceKeys({})
  }, [config])

  const changeDevice = (id: string, patch: Partial<BarkDeviceConfig>): void => {
    setDraft((value) => ({
      ...value,
      devices: value.devices.map((device) => (device.id === id ? { ...device, ...patch } : device))
    }))
  }
  const addDevice = (): void =>
    setDraft((value) => ({
      ...value,
      devices: [...value.devices, { id: crypto.randomUUID(), name: '', enabled: true, keyConfigured: false }]
    }))
  const save = async (): Promise<BarkConfig | undefined> => {
    setBusy(true)
    try {
      const input: SaveBarkConfigInput = {
        enabled: draft.enabled,
        serverUrl: draft.serverUrl,
        level: draft.level,
        includeImage: draft.includeImage,
        devices: draft.devices.map(({ keyConfigured: _keyConfigured, ...device }) => ({
          ...device,
          deviceKey: deviceKeys[device.id]?.trim() || undefined
        }))
      }
      const saved = await window.mercariPulse.saveBarkConfig(input)
      onChange(saved)
      onNotice('Bark 手机推送配置已保存')
      return saved
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error))
      return undefined
    } finally {
      setBusy(false)
    }
  }
  const removeDevice = async (deviceId: string): Promise<void> => {
    if (!config.devices.some((device) => device.id === deviceId)) {
      setDraft((value) => ({ ...value, devices: value.devices.filter((device) => device.id !== deviceId) }))
      setDeviceKeys((keys) => {
        const next = { ...keys }
        delete next[deviceId]
        return next
      })
      return
    }
    try {
      const saved = await window.mercariPulse.removeBarkDevice(deviceId)
      onChange(saved)
      onNotice('Bark 设备已删除')
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error))
    }
  }
  const testDevice = async (deviceId: string): Promise<void> => {
    const saved = await save()
    if (!saved?.devices.some((device) => device.id === deviceId && device.keyConfigured)) return
    setTestingId(deviceId)
    try {
      const result = await window.mercariPulse.testBarkDevice(deviceId)
      onNotice(`Bark 测试通知已发送至“${result.deviceName}”`)
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setTestingId(undefined)
    }
  }
  const insecure = draft.serverUrl.trim().toLocaleLowerCase().startsWith('http://')

  return (
    <section className="bark-panel">
      <div className="bark-panel-heading">
        <div>
          <h2>Bark 手机推送</h2>
          <span>向所有启用的 iPhone 广播上新和收藏变化；deviceKey 使用 Windows 加密存储。</span>
        </div>
        <label className="switch" title={draft.enabled ? '关闭 Bark 手机推送' : '开启 Bark 手机推送'}>
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(event) => setDraft((value) => ({ ...value, enabled: event.target.checked }))}
          />
          <span />
        </label>
      </div>
      <div className="bark-global-fields">
        <label>
          Bark Server
          <input
            value={draft.serverUrl}
            onChange={(event) => setDraft((value) => ({ ...value, serverUrl: event.target.value }))}
            placeholder="https://api.day.app"
          />
        </label>
        <label>
          通知等级
          <select
            value={draft.level}
            onChange={(event) => setDraft((value) => ({ ...value, level: event.target.value as BarkConfig['level'] }))}
          >
            <option value="active">普通通知</option>
            <option value="timeSensitive">时效性通知</option>
          </select>
        </label>
        <label className="bark-image-check">
          <input
            type="checkbox"
            checked={draft.includeImage}
            onChange={(event) => setDraft((value) => ({ ...value, includeImage: event.target.checked }))}
          />{' '}
          显示商品图片
        </label>
      </div>
      {insecure && (
        <div className="bark-http-warning">
          <b>明文连接警告</b>
          <span>当前 Server 使用 HTTP，deviceKey 与通知内容会以明文方式传输。</span>
        </div>
      )}
      <div className="bark-device-heading">
        <div>
          <b>Bark 设备</b>
          <span>每台 iPhone 在 Bark App 中复制自己的推送 Key。</span>
        </div>
        <button className="secondary-button" type="button" onClick={addDevice}>
          <Plus />
          添加设备
        </button>
      </div>
      <div className="bark-devices">
        {draft.devices.map((device) => (
          <div className="bark-device" key={device.id}>
            <label className="switch compact-switch" title={device.enabled ? '停用设备' : '启用设备'}>
              <input
                type="checkbox"
                checked={device.enabled}
                onChange={(event) => changeDevice(device.id, { enabled: event.target.checked })}
              />
              <span />
            </label>
            <input
              value={device.name}
              onChange={(event) => changeDevice(device.id, { name: event.target.value })}
              placeholder="设备名称（可选）"
            />
            <label className="bark-key-field">
              <span>deviceKey {device.keyConfigured && <em>已保存</em>}</span>
              <input
                type="password"
                autoComplete="new-password"
                value={deviceKeys[device.id] ?? ''}
                onChange={(event) => setDeviceKeys((keys) => ({ ...keys, [device.id]: event.target.value }))}
                placeholder={device.keyConfigured ? '留空则保留当前 Key' : '粘贴 Bark 推送 Key'}
              />
            </label>
            <button
              className="secondary-button"
              type="button"
              disabled={busy || testingId === device.id}
              onClick={() => void testDevice(device.id)}
            >
              {testingId === device.id ? '测试中…' : '测试'}
            </button>
            <button
              className="icon-button danger"
              type="button"
              title="删除 Bark 设备和本地密钥"
              onClick={() => void removeDevice(device.id)}
            >
              <X />
            </button>
          </div>
        ))}
        {!draft.devices.length && <div className="bark-empty">还没有 Bark 设备。添加设备并保存 Key 后即可测试。</div>}
      </div>
      <div className="bark-actions">
        <button className="primary" type="button" disabled={busy} onClick={() => void save()}>
          {busy ? '保存中…' : '保存 Bark 配置'}
        </button>
        <span>手机声音由各设备的 Bark App 与 iOS 通知设置管理。</span>
      </div>
    </section>
  )
}

const sections = {
  network: { label: '网络连接', icon: Globe },
  general: { label: '常规与轮询', icon: Settings2 },
  desktop: { label: '桌面通知', icon: Bell },
  bark: { label: 'Bark 手机推送', icon: Smartphone },
  theme: { label: '外观主题', icon: Palette },
  personalization: { label: '个性配置', icon: SlidersHorizontal }
}

export function Preferences({
  snapshot,
  action,
  barkConfig,
  setBarkConfig,
  setNotice,
  appVersion
}: {
  snapshot: AppSnapshot
  action: Action
  barkConfig: BarkConfig | null
  setBarkConfig: (config: BarkConfig) => void
  setNotice: (message: string) => void
  appVersion: string
}): JSX.Element {
  const [section, setSection] = useState<keyof typeof sections>('network')
  return (
    <div className="preferences page">
      <header>
        <h1>偏好设置</h1>
      </header>
      <div className="preferences-layout">
        <div role="group" aria-label="偏好设置分类" className="preferences-tabs">
          {(Object.keys(sections) as (keyof typeof sections)[]).map((key) => {
            const { label, icon: Icon } = sections[key]
            return (
              <button key={key} aria-pressed={section === key} onClick={() => setSection(key)}>
                <Icon />
                {label}
              </button>
            )
          })}
        </div>
        <div className="preferences-content">
          <div hidden={section !== 'network'}>
            <NetworkPreferences saved={snapshot.settings.network} />
          </div>
          <section className="settings-panel" hidden={section !== 'general'}>
            <h2>常规与轮询</h2>
            <Setting label="价格显示方式" detail="本机保存，适用于商品、收藏和通知。筛选仍用日元。">
              <PriceSelector action={action} />
            </Setting>
            <Setting label="开机自动启动" detail="登录 Windows 后自动启动 Mercari Pulse；可与“启动时最小化”组合使用">
              <label className="switch">
                <input
                  type="checkbox"
                  checked={snapshot.settings.launchAtStartup}
                  onChange={(e) => void action(window.mercariPulse.updateSettings({ launchAtStartup: e.target.checked }))}
                />
                <span />
              </label>
            </Setting>
            <Setting label="启动时最小化" detail="应用启动后直接驻留系统托盘">
              <label className="switch">
                <input
                  type="checkbox"
                  checked={snapshot.settings.launchMinimized}
                  onChange={(e) => void action(window.mercariPulse.updateSettings({ launchMinimized: e.target.checked }))}
                />
                <span />
              </label>
            </Setting>
            <Setting label="默认检查间隔" detail="0.1 秒与 0.5 秒模式请求频繁，更容易触发限流">
              <select
                value={snapshot.settings.defaultIntervalMs}
                onChange={(e) =>
                  void action(window.mercariPulse.updateSettings({ defaultIntervalMs: Number(e.target.value) }))
                }
              >
                <IntervalOptions />
              </select>
            </Setting>
            <QuotaSetting label="极速模式任务数" interval="0.1" value={snapshot.settings.maxUltraFastSubscriptions}
              onChange={value => void action(window.mercariPulse.updateSettings({ maxUltraFastSubscriptions: value }))} />
            <QuotaSetting label="快速模式任务数" interval="0.5" value={snapshot.settings.maxFastSubscriptions}
              onChange={value => void action(window.mercariPulse.updateSettings({ maxFastSubscriptions: value }))} />
            <Setting label="当前版本" detail="版本号由当前运行的安装包自动读取">
              <span className="app-version-badge">V{appVersion || '读取中'}</span>
            </Setting>
            <p className="help">实际发现延迟取决于搜索索引更新、网络状况及接口限流。遇到访问限制时，监控会暂时冷却。</p>
          </section>
          <section className="settings-panel" hidden={section !== 'desktop'}>
            <h2>桌面通知</h2>
            <Setting label="系统通知" detail="检测到上新时发送桌面通知">
              <label className="switch">
                <input
                  type="checkbox"
                  checked={snapshot.settings.notificationsEnabled}
                  onChange={(e) =>
                    void action(window.mercariPulse.updateSettings({ notificationsEnabled: e.target.checked }))
                  }
                />
                <span />
              </label>
            </Setting>
            <Setting label="通知显示商品图片" detail="通知立即出现，图片按煤炉网络设置加载；不保存到本地">
              <label className="switch">
                <input
                  type="checkbox"
                  checked={snapshot.settings.notificationIncludeImage}
                  onChange={(e) =>
                    void action(window.mercariPulse.updateSettings({ notificationIncludeImage: e.target.checked }))
                  }
                />
                <span />
              </label>
            </Setting>
            <Setting label="通知显示商品名称" detail="在通知正文中包含完整商品名称">
              <label className="switch">
                <input
                  type="checkbox"
                  checked={snapshot.settings.notificationIncludeName}
                  onChange={(e) =>
                    void action(window.mercariPulse.updateSettings({ notificationIncludeName: e.target.checked }))
                  }
                />
                <span />
              </label>
            </Setting>
            <Setting label="通知显示商品价格" detail="在通知正文中包含日元价格">
              <label className="switch">
                <input
                  type="checkbox"
                  checked={snapshot.settings.notificationIncludePrice}
                  onChange={(e) =>
                    void action(window.mercariPulse.updateSettings({ notificationIncludePrice: e.target.checked }))
                  }
                />
                <span />
              </label>
            </Setting>
            <Setting label="测试后台通知" detail="使用最新一条商品动态预览当前通知组合">
              <button
                className="secondary-button"
                onClick={() =>
                  void window.mercariPulse
                    .testNotification()
                    .then((result) => setNotice(result.supported ? '测试通知已发送' : '系统通知不可用，已尝试托盘气泡提醒'))
                    .catch((error) => setNotice(String(error)))
                }
              >
                发送测试通知
              </button>
            </Setting>
            <Setting label="通知声音" detail="使用操作系统的默认提示音">
              <label className="switch">
                <input
                  type="checkbox"
                  checked={snapshot.settings.soundEnabled}
                  onChange={(e) => void action(window.mercariPulse.updateSettings({ soundEnabled: e.target.checked }))}
                />
                <span />
              </label>
            </Setting>
          </section>
          <div hidden={section !== 'bark'}>
            {barkConfig && <BarkSettingsPanel config={barkConfig} onChange={setBarkConfig} onNotice={setNotice} />}
          </div>
          <section className="settings-panel" hidden={section !== 'personalization'}>
            <h2>个性配置</h2>
            <Setting label="QQ 机器人" detail="在顶部显示独立页面。每次打开后需逐个启用账号。关闭会立即断开全部连接，保留本机账号、绑定和订阅。">
              <label className="switch">
                <input type="checkbox" aria-label="QQ 机器人" checked={snapshot.settings.qqFeatureEnabled === true}
                  onChange={event => void action(window.qqBots.toggle(event.target.checked))} />
                <span />
              </label>
            </Setting>
          </section>
          <section className="settings-panel appearance" hidden={section !== 'theme'}>
            <h2>外观主题</h2>
            <p>选择主题后立即应用，重启后保留。</p>
            <ThemePicker
              value={snapshot.settings.theme}
              onChange={(theme) => void action(window.mercariPulse.updateSettings({ theme }))}
            />
          </section>
        </div>
      </div>
    </div>
  )
}

function QuotaSetting({ label, interval, value, onChange }: {
  label: string; interval: string; value: SpeedQuota; onChange: (value: SpeedQuota) => void
}): JSX.Element {
  return (
    <Setting label={label} detail={interval + " 秒轮询可同时启用的关键词数。不限数量时仍遵守访问冷却。"}>
      <select aria-label={label} value={value} onChange={event => {
        const selected = event.target.value
        onChange(selected === 'unlimited' ? selected : Number(selected))
      }}>
        <option value="0">禁用（0）</option>
        <option value="unlimited">不限数量</option>
        {Array.from({ length: MAX_QUOTA }, (_, i) => <option value={i + 1} key={i}>{i + 1} 个</option>)}
      </select>
    </Setting>
  )
}

function Setting({ label, detail, children }: { label: string; detail: string; children: ReactNode }): JSX.Element {
  return (
    <div className="setting-row">
      <div>
        <b>{label}</b>
        <span>{detail}</span>
      </div>
      {children}
    </div>
  )
}
