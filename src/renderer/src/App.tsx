import { useEffect, useState, type CSSProperties, type JSX } from 'react'
import { resolveTheme, themeColors } from '../../shared/themes'
import { createPortal } from 'react-dom'
import {
  Activity,
  Bell,
  BellOff,
  Bot,
  Heart,
  LayoutDashboard,
  Palette,
  Radio,
  ScrollText,
  Search,
  Settings,
  Signal,
  X
} from 'lucide-react'
import type { AppSnapshot, BarkConfig, LogEntry, QQBotConfig } from '../../shared/types'
import type { NetworkRoute } from '../../shared/network'
import { MonitorWorkspace } from './MonitorWorkspace'
import { Favorites } from './Catalog'
import { Preferences, QQBotSettings } from './Preferences'
import { EmptyState, Modal, ThemePicker } from './Controls'
import { SoftwareUpdate } from './SoftwareUpdate'

const pages = {
  dashboard: { label: '监控面板', icon: LayoutDashboard },
  favorites: { label: '我的收藏', icon: Heart },
  logs: { label: '运行日志', icon: ScrollText },
  qqbots: { label: 'QQ 机器人', icon: Bot },
  settings: { label: '偏好设置', icon: Settings }
}

const levels = { all: '全部', info: '信息', warn: '警告', error: '错误', debug: '调试' }
const routes = { proxy: '独立代理', direct: '直接连接', system: '系统代理' }

function LogPanel({ logs }: { logs: LogEntry[] }): JSX.Element {
  const [level, setLevel] = useState<keyof typeof levels>('all')
  const [keyword, setKeyword] = useState('')
  const visible = logs.filter(
    (row) => (level === 'all' || row.level === level) && row.message.toLowerCase().includes(keyword.trim().toLowerCase())
  )
  return (
    <div className="page logs-page">
      <header>
        <div>
          <h1>运行日志</h1>
          <p>保留最近 500 条事件，优先显示最新记录。</p>
        </div>
        <div className="find">
          <Search />
          <input
            type="search"
            aria-label="搜索日志"
            placeholder="搜索日志"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
        </div>
      </header>
      <div className="filters">
        {(Object.keys(levels) as (keyof typeof levels)[]).map((key) => (
          <button key={key} aria-pressed={level === key} onClick={() => setLevel(key)}>
            {levels[key]} <span>{key === 'all' ? logs.length : logs.filter((row) => row.level === key).length}</span>
          </button>
        ))}
      </div>
      <div className="log-list">
        <div className="log-head">
          <span>时间</span>
          <span>级别</span>
          <span>事件详情</span>
        </div>
        {visible.map((row) => (
          <div key={row.id} className={'log-entry ' + row.level}>
            <time>{new Date(row.timestamp).toLocaleString('zh-CN', { hour12: false })}</time>
            <b>{levels[row.level]}</b>
            <span>{row.message}</span>
          </div>
        ))}
        {!visible.length && <EmptyState title="暂无匹配的日志" detail="可以切换日志级别，或更换搜索关键词。" />}
      </div>
    </div>
  )
}

export function App(): JSX.Element {
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null)
  const [bootError, setBootError] = useState('')
  const [appVersion, setAppVersion] = useState('')
  const [page, setPage] = useState<keyof typeof pages>('dashboard')
  const [notice, setNotice] = useState('')
  const [qqConfig, setQQConfig] = useState<QQBotConfig | null>(null)
  const [barkConfig, setBarkConfig] = useState<BarkConfig | null>(null)
  const [route, setRoute] = useState<NetworkRoute>()
  const [showThemes, setShowThemes] = useState(false)
  const [, forceClock] = useState(0)

  useEffect(() => {
    if (!window.mercariPulse) {
      setBootError('桌面桥接组件未能加载。请安装最新版本后重新启动应用。')
      return
    }
    void window.mercariPulse
      .getNetworkRoute()
      .then(setRoute)
      .catch(() => undefined)
    void Promise.all([
      window.mercariPulse.getSnapshot(),
      window.mercariPulse.getQQBotConfig(),
      window.mercariPulse.getBarkConfig(),
      window.mercariPulse.getAppVersion()
    ])
      .then(([nextSnapshot, nextQQConfig, nextBarkConfig, nextVersion]) => {
        setSnapshot(nextSnapshot)
        setQQConfig(nextQQConfig)
        setBarkConfig(nextBarkConfig)
        setAppVersion(nextVersion)
      })
      .catch((error) => setBootError(String(error)))
    return window.mercariPulse.onMonitorEvent((event) => {
      if (event.networkRoute) setRoute(event.networkRoute)
      if (event.favoriteSnapshot) {
        const favorites = event.favoriteSnapshot
        setSnapshot(current => current && { ...current, ...favorites })
      }
      if (event.subscriptions) {
        const updates = new Map(event.subscriptions.map((task) => [task.id, task]))
        setSnapshot(
          (current) =>
            current && {
              ...current,
              subscriptions: current.subscriptions.map((task) => updates.get(task.id) ?? task)
            }
        )
      }
      if (event.snapshot) {
        setSnapshot(event.snapshot)
      }
      if (event.type === 'qq-config') {
        void window.mercariPulse
          .getQQBotConfig()
          .then(setQQConfig)
          .catch(() => undefined)
      }
      if (event.item) setNotice(`${event.item.discoveryType === 'updated' ? '旧商品更新' : '发现上新'}：${event.item.name}`)
    })
  }, [])

  useEffect(() => {
    const timer = setInterval(() => forceClock((value) => value + 1), 1_000)
    return () => clearInterval(timer)
  }, [])

  const theme = resolveTheme(snapshot?.settings.theme)
  useEffect(() => {
    document.body.dataset.theme = theme
  }, [theme])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 4_000)
    return () => clearTimeout(timer)
  }, [notice])

  async function action(work: Promise<AppSnapshot | void>): Promise<boolean> {
    try {
      const result = await work
      if (result) setSnapshot(result)
      return true
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
      return false
    }
  }

  if (bootError)
    return (
      <main className="loading">
        <Activity />
        <p>{bootError}</p>
      </main>
    )
  if (!snapshot)
    return (
      <main className="loading">
        <Activity />
        <p>正在启动监控引擎…</p>
      </main>
    )

  const activeCount = snapshot.subscriptions.filter((row) => row.enabled).length
  const problems = snapshot.subscriptions.filter((row) => row.enabled && row.error).length
  const { settings } = snapshot
  const toast = notice && (
    <div className="toast" role="status">
      <span>{notice.replace(/^(?:Error: )?Error invoking remote method '[^']+': (?:Error: )?/, '')}</span>
      <button aria-label="关闭消息" onClick={() => setNotice('')}>
        <X />
      </button>
    </div>
  )
  const dialog = document.querySelector('dialog[open]')
  return (
    <div className={`app-shell theme-${theme}`} style={themeColors(theme) as CSSProperties}>
      <div className="topbar">
        <div className="brand">
          <svg viewBox="0 0 36 36" fill="none" aria-hidden="true">
            <rect width="36" height="36" rx="11" fill="var(--accent)" />
            <path
              d="M5 20h5l4-11 6 18 4-13 3 6h4"
              stroke="var(--on-accent)"
              strokeWidth="3.1"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          </svg>
          <strong>
            Mercari<span>Pulse</span>
          </strong>
        </div>
        <nav aria-label="主导航">
          {(Object.keys(pages) as (keyof typeof pages)[]).map((key) => {
            const { icon: Icon, label } = pages[key]
            return (
              <button key={key} aria-current={page === key ? 'page' : undefined} onClick={() => setPage(key)}>
                <Icon />
                {label}
              </button>
            )
          })}
        </nav>
        <div className="utilities">
          <SoftwareUpdate version={appVersion} />
          <button className="icon-button" title="切换主题" aria-label="切换主题" onClick={() => setShowThemes(true)}>
            <Palette />
          </button>
          <button
            className="icon-button"
            aria-pressed={settings.notificationsEnabled}
            title={settings.notificationsEnabled ? '关闭桌面通知' : '开启桌面通知'}
            onClick={async () => {
              if (
                await action(window.mercariPulse.updateSettings({ notificationsEnabled: !settings.notificationsEnabled }))
              ) {
                setNotice(settings.notificationsEnabled ? '已关闭桌面通知' : '已开启桌面通知')
              }
            }}
          >
            {settings.notificationsEnabled ? <Bell /> : <BellOff />}
          </button>
        </div>
      </div>
      <main className={'content ' + page} key={page}>
        {page === 'dashboard' && <MonitorWorkspace snapshot={snapshot} action={action} setNotice={setNotice} />}
        {page === 'favorites' && <Favorites snapshot={snapshot} action={action} />}
        {page === 'logs' && <LogPanel logs={snapshot.logs} />}
        {page === 'qqbots' && qqConfig && (
          <div className="page qq-page">
            <QQBotSettings config={qqConfig} onChange={setQQConfig} onNotice={setNotice} />
          </div>
        )}
        {page === 'settings' && (
          <Preferences
            snapshot={snapshot}
            action={action}
            barkConfig={barkConfig}
            setBarkConfig={setBarkConfig}
            setNotice={setNotice}
            appVersion={appVersion}
          />
        )}
      </main>
      <footer className="statusbar">
        <span className="online">
          <Radio />
          引擎在线
        </span>
        <span>{activeCount} 个已启用</span>
        {!!problems && (
          <button className="warning" onClick={() => setPage('logs')}>
            {problems} 个任务异常
          </button>
        )}
        <button className="route" title="网络连接设置" onClick={() => setPage('settings')}>
          <Signal />
          {settings.network.mode === 'auto' ? '自动 · ' : ''}
          {route ? routes[route] : '读取线路中'}
        </button>
        <span>v{appVersion}</span>
      </footer>
      {showThemes && (
        <Modal title="切换主题" onClose={() => setShowThemes(false)}>
          <ThemePicker
            value={theme}
            onChange={(theme) => void action(window.mercariPulse.updateSettings({ theme }))}
          />
        </Modal>
      )}
      {dialog && toast ? createPortal(toast, dialog) : toast}
    </div>
  )
}
