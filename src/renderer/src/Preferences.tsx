import { useEffect, useState, type JSX, type ReactNode } from 'react'
import { Bell, Globe, Palette, Plus, Settings2, Smartphone, X } from 'lucide-react'
import type {
  AppSnapshot,
  BarkConfig,
  BarkDeviceConfig,
  QQBotAccount,
  QQBotConfig,
  QQBotTarget,
  SaveBarkConfigInput
} from '../../shared/types'
import { EmptyState, ThemePicker, type Action } from './Controls'
import { NetworkPreferences } from './NetworkPreferences'
import { IntervalOptions } from './MonitorWorkspace'

function QQBotPanel({
  bot,
  secretConfigured,
  onSave,
  onTest,
  onSyncPanels
}: {
  bot: QQBotAccount
  secretConfigured: boolean
  onSave: (value: { bot: QQBotAccount; appSecret?: string }) => Promise<void>
  onTest: () => Promise<void>
  onSyncPanels: () => Promise<void>
}): JSX.Element {
  const [enabled, setEnabled] = useState(bot.enabled)
  const [appId, setAppId] = useState(bot.appId)
  const [secret, setSecret] = useState('')
  const [targets, setTargets] = useState(bot.targets)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setEnabled(bot.enabled)
    setAppId(bot.appId)
    setTargets(bot.targets)
  }, [bot])

  const changeTarget = (id: string, patch: Partial<QQBotTarget>): void => {
    setTargets((items) => items.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  }
  const addTarget = (): void =>
    setTargets((items) => [
      ...items,
      {
        id: `${bot.id}:${crypto.randomUUID()}`,
        botId: bot.id,
        type: 'group',
        targetId: '',
        label: '',
        enabled: true,
        keywords: []
      }
    ])
  const save = async (): Promise<void> => {
    setBusy(true)
    try {
      await onSave({ bot: { ...bot, enabled, appId, targets }, appSecret: secret || undefined })
      setSecret('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="qq-panel">
      <div className="qq-panel-heading">
        <div>
          <h2>QQ 机器人推送</h2>
          <span>AppSecret 使用 Windows 加密存储，不会显示或上传到 GitHub。</span>
        </div>
        <label className="switch" title={enabled ? '关闭 QQ 推送' : '开启 QQ 推送'}>
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span />
        </label>
      </div>
      <div className="qq-fields">
        <label>
          AppID
          <input
            value={appId}
            onChange={(event) => setAppId(event.target.value)}
            inputMode="numeric"
            placeholder="QQ 开放平台 AppID"
          />
        </label>
        <label>
          AppSecret {secretConfigured && <em>已保存</em>}
          <input
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            type="password"
            autoComplete="new-password"
            placeholder={secretConfigured ? '留空则保留当前密钥' : '仅保存到本机'}
          />
        </label>
      </div>
      <div className="qq-target-heading">
        <div>
          <b>推送目标</b>
          <span>填写 QQ 开放平台提供的 openid / group_openid，不是 QQ 号或群号。</span>
        </div>
        <button className="secondary-button" type="button" onClick={addTarget}>
          <Plus />
          添加目标
        </button>
      </div>
      <div className="qq-targets">
        {targets.map((target) => (
          <div className="qq-target" key={target.id}>
            <label className="switch compact-switch" title={target.enabled ? '停用目标' : '启用目标'}>
              <input
                type="checkbox"
                checked={target.enabled}
                onChange={(event) => changeTarget(target.id, { enabled: event.target.checked })}
              />
              <span />
            </label>
            <select
              value={target.type}
              onChange={(event) => changeTarget(target.id, { type: event.target.value as QQBotTarget['type'] })}
            >
              <option value="group">普通 QQ 群</option>
              <option value="c2c">QQ 私聊</option>
            </select>
            <input
              value={target.label}
              onChange={(event) => changeTarget(target.id, { label: event.target.value })}
              placeholder="备注（可选）"
            />
            <span className="qq-target-nickname" title={target.detectedNickname ?? 'QQ 未在事件中提供昵称'}>
              {target.detectedNickname ? `昵称：${target.detectedNickname}` : '昵称：等待 QQ 提供'}
            </span>
            <input
              value={target.targetId}
              onChange={(event) => changeTarget(target.id, { targetId: event.target.value })}
              placeholder={target.type === 'group' ? 'group_openid' : 'openid'}
            />
            <button
              className="icon-button danger"
              type="button"
              title="移除目标"
              onClick={() => setTargets((items) => items.filter((item) => item.id !== target.id))}
            >
              <X />
            </button>
          </div>
        ))}
        {!targets.length && (
          <div className="qq-empty">保存开启后，私聊机器人或在群内 @ 机器人一次，软件会自动发现并添加对应目标。</div>
        )}
      </div>
      <p className="qq-command-hint">
        机器人指令：<code>/bind</code> 绑定会话、<code>/add</code> 添加监控、<code>/remove</code> 移除监控、
        <code>/list</code> 查看订阅、<code>/clear</code> 清空订阅、<code>/help</code> 查看完整说明。屏蔽词使用{' '}
        <code>/add 关键词 exclude 屏蔽词</code>。
      </p>
      <div className="qq-actions">
        <button className="secondary-button" type="button" disabled={busy} onClick={() => void save()}>
          {busy ? '保存中…' : '保存 QQ 配置'}
        </button>
        <button className="secondary-button" type="button" disabled={busy} onClick={() => void onSyncPanels()}>
          同步 QQ 指令面板
        </button>
        <button className="secondary-button" type="button" disabled={busy} onClick={() => void onTest()}>
          发送 QQ 测试消息
        </button>
      </div>
    </section>
  )
}

export function QQBotSettings({
  config,
  onChange,
  onNotice
}: {
  config: QQBotConfig
  onChange: (config: QQBotConfig) => void
  onNotice: (message: string) => void
}): JSX.Element {
  const addBot = (): void =>
    onChange({
      ...config,
      bots: [
        ...config.bots,
        { id: crypto.randomUUID(), enabled: false, appId: '', targets: [], commandPanelIds: {}, secretConfigured: false }
      ]
    })
  const saveBot = async (value: { bot: QQBotAccount; appSecret?: string }): Promise<void> => {
    try {
      const next = await window.mercariPulse.saveQQBotConfig(value)
      onChange(next)
      onNotice('QQ 机器人配置已保存')
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error))
    }
  }
  return (
    <>
      <header>
        <div>
          <h1>QQ 机器人</h1>
          <p>每个机器人独立保存 AppSecret、推送目标、关键词订阅及指令面板。</p>
        </div>
        <button className="primary" type="button" onClick={addBot}>
          <Plus />
          添加机器人
        </button>
      </header>
      {config.bots.map((bot) => (
        <QQBotPanel
          key={bot.id}
          bot={bot}
          secretConfigured={bot.secretConfigured}
          onSave={saveBot}
          onTest={async () => {
            try {
              const result = await window.mercariPulse.testQQBot(bot.id)
              onNotice(
                result.failed
                  ? `QQ 测试完成：成功 ${result.delivered}，失败 ${result.failed}`
                  : `QQ 测试消息已发送至 ${result.delivered} 个目标`
              )
            } catch (error) {
              onNotice(error instanceof Error ? error.message : String(error))
            }
          }}
          onSyncPanels={async () => {
            try {
              const result = await window.mercariPulse.syncQQCommandPanels(bot.id)
              onNotice(`QQ 指令面板已同步：新建 ${result.created} 个，更新 ${result.updated} 个。`)
            } catch (error) {
              onNotice(error instanceof Error ? error.message : String(error))
            }
          }}
        />
      ))}
      {!config.bots.length && (
        <EmptyState title="连接你的 QQ 机器人" detail="填写 AppID 与 AppSecret，绑定群聊或私聊后即可推送上新消息。">
          <button className="secondary-button" onClick={addBot}>
            <Plus />
            添加机器人
          </button>
        </EmptyState>
      )}
    </>
  )
}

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
  theme: { label: '外观主题', icon: Palette }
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
            <Setting label="极速模式任务数" detail="允许同时运行 0.1 秒轮询的关键词数量；0 表示禁用">
              <input
                className="quota-input"
                type="number"
                min="0"
                max="20"
                value={snapshot.settings.maxUltraFastSubscriptions}
                onChange={(e) =>
                  void action(window.mercariPulse.updateSettings({ maxUltraFastSubscriptions: Number(e.target.value) }))
                }
              />
            </Setting>
            <Setting label="快速模式任务数" detail="允许同时运行 0.5 秒轮询的关键词数量；0 表示禁用">
              <input
                className="quota-input"
                type="number"
                min="0"
                max="20"
                value={snapshot.settings.maxFastSubscriptions}
                onChange={(e) =>
                  void action(window.mercariPulse.updateSettings({ maxFastSubscriptions: Number(e.target.value) }))
                }
              />
            </Setting>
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
