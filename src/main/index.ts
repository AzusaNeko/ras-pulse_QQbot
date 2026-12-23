import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, screen, session, shell, Tray } from 'electron'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AppSettings, PreferencePatch, BarkTestResult, BulkSubscriptionPatch, FavoriteUpdate, MercariItem, NewSubscription, SaveBarkConfigInput, Subscription } from '../shared/types'
import { BarkSettingsManager } from './bark-settings'
import { BarkNotifier } from './bark-notifier'
import { MercariClient } from './mercari-client'
import { resolveTheme, themes } from '../shared/themes'
import { readShopsPage, SHOPS_PARTITION } from './shops-page'
import { MercariNetwork } from './network'
import type { NetworkSettings } from '../shared/network'
import { isSupportedMercariImageUrl, parseMercariItemReference } from './mercari-item-url'
import { MonitorEngine } from './monitor-engine'
import { GoogleAccount } from './google-auth'
import { clientLoader } from './google-client'
import { googleSystemFetch } from './google-network'
import { registerQQ } from './qq-ipc'
import { registerKeywordIpc } from './keyword-ipc'
import { ExchangeRates } from './exchange-rate'
import { displayUpdate, notificationPrice } from '../shared/exchange-rate'
import { registerUpdateIpc } from './update-ipc'
import { listenForInstaller } from './installer-exit'
import { JsonStore } from './store'
import { SecretStore } from './secret-store'

const currentDir = fileURLToPath(new URL('.', import.meta.url))
let window: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
let engine: MonitorEngine
const MARKET_PARTITION = 'mercari-monitor'
let network: MercariNetwork
let barkSecretStore: SecretStore
let barkNotifier: BarkNotifier
let exchange: ExchangeRates
const activeNotifications = new Set<Notification>()
const imageToastWindows = new Set<BrowserWindow>()

app.setAppUserModelId('com.mercari-pulse.desktop')

// Keep the monitor and its background polling engine in one process. When the
// user starts the app again, Electron routes that launch to this process.
const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) app.quit()

function showTrayFallback(title: string, body: string, silent: boolean): void {
  if (process.platform !== 'win32' || !tray) return
  tray.displayBalloon({
    title,
    content: body,
    iconType: 'info',
    noSound: silent,
    respectQuietTime: false
  })
}

function showNativeNotification(
  title: string,
  body: string,
  silent: boolean,
  options?: { id?: string; groupId?: string; onClick?: () => void }
): boolean {
  if (!Notification.isSupported()) {
    showTrayFallback(title, body, silent)
    return false
  }

  const notification = new Notification({
    id: options?.id,
    ...(options?.groupId ? {
      groupId: options.groupId,
      groupTitle: 'Mercari Pulse 商品上新'
    } : {}),
    title,
    body,
    silent,
    timeoutType: 'default'
  })
  activeNotifications.add(notification)
  const release = (): void => { activeNotifications.delete(notification) }
  const retentionTimer = setTimeout(release, 60_000)
  retentionTimer.unref()
  notification.once('show', () => console.info(`Notification shown: ${title}`))
  notification.once('close', release)
  notification.once('failed', (_event, error) => {
    console.error(`Notification failed: ${error}`)
    release()
    showTrayFallback(title, body, silent)
  })
  if (options?.onClick) notification.on('click', options.onClick)
  notification.show()
  return true
}

function priceView(settings: AppSettings) {
  return { ...exchange.snapshot(), display: settings.priceDisplay }
}

async function showProductNotification(item: MercariItem, settings: AppSettings, isTest = false): Promise<boolean> {
  const imageUrl = settings.notificationIncludeImage && isSupportedMercariImageUrl(item.thumbnail)
    ? item.thumbnail
    : undefined
  showImageToast(item, settings, imageUrl, isTest)
  return true
}

function showFavoriteNotification(update: FavoriteUpdate, settings: AppSettings): void {
  const details = [
    update.sold ? '商品已售出' : '',
    update.stockChange === 'outOfStock' ? '暂时缺货' : update.stockChange === 'restocked' ? '恢复在售' : '',
    update.priceChanged ? (settings.notificationIncludePrice
      ? '价格变为 ' + notificationPrice(update.favorite.price, priceView(settings)) : '商品价格已变化') : ''
  ].filter(Boolean).join(' · ')
  const item: MercariItem = { ...update.favorite, detectedAt: Date.now(), subscriptionId: 'favorite', keyword: '收藏' }
  if (settings.notificationIncludeImage && isSupportedMercariImageUrl(item.thumbnail)) showImageToast(item, settings, item.thumbnail, false, details)
  else showNativeNotification('收藏商品状态变化', `${item.name}\n${details}`, !settings.soundEnabled, { id: `favorite-${item.id}-${Date.now()}`, onClick: () => void shell.openExternal(item.url) })
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character] ?? character)
}

function showImageToast(item: MercariItem, settings: AppSettings, imageUrl: string | undefined, isTest = false, favoriteDetails?: string): void {
  const display = screen.getPrimaryDisplay().workArea
  const width = 390
  const hasImage = Boolean(imageUrl)
  const isUpdated = item.discoveryType === 'updated'
  const height = hasImage ? 158 : 128
  const offset = imageToastWindows.size
  const toast = new BrowserWindow({
    width,
    height,
    x: Math.round(display.x + display.width - width - 22),
    y: Math.round(display.y + display.height - height - 22 - offset * (height + 10)),
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: { partition: MARKET_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  imageToastWindows.add(toast)
  const title = escapeHtml(favoriteDetails ? '收藏变化 · ' + favoriteDetails : `${isTest ? '测试通知' : isUpdated ? '旧商品更新' : '发现上新'} · ${item.keyword}`)
  const name = escapeHtml(settings.notificationIncludeName ? item.name : '检测到新商品')
  const rate = priceView(settings)
  const priceText = settings.notificationIncludePrice ? escapeHtml(notificationPrice(item.price, rate)) : ''
  const url = escapeHtml(item.url)
  const thumbnail = imageUrl ? escapeHtml(imageUrl) : ''
  const updateSummary = isUpdated ? escapeHtml(displayUpdate(item.updateSummary ?? '卖家编辑了商品信息', rate, settings.notificationIncludePrice)) : ''
  const theme = resolveTheme(settings.theme)
  const { accent, tint } = themes[theme]
  const light = theme === 'porcelain'
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}
    body{margin:0;font:13px "Segoe UI","Microsoft YaHei UI",sans-serif;color:${light ? '#1c2432' : '#f1f5f7'}}
    .toast{height:${height}px;display:flex;align-items:center;gap:14px;padding:15px;background:${light ? '#fff' : tint};border:1px solid ${accent}66;border-radius:16px;cursor:pointer}
    .media{width:108px;height:108px;object-fit:cover;border-radius:11px}
    .copy{min-width:0;flex:1}
    .tag,.update{font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .tag,.price{color:${accent};font-weight:600}
    .tag{padding-right:20px}
    .name{font-size:14px;font-weight:600;line-height:1.4;margin:7px 0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .update{color:${light ? '#a35c0d' : '#ffc070'};margin-bottom:5px}
    .bottom{display:flex;align-items:center;justify-content:space-between}
    .price{font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .hint{opacity:.75;font-size:12px;flex:none}
    button{position:absolute;top:10px;right:10px;background:transparent;border:none;border-radius:50%;width:25px;height:25px;color:inherit;cursor:pointer;font-size:18px}
    button:hover{background:#81909c30}
  </style></head><body>
    <div class="toast" data-target="${url}" onclick="window.open(this.dataset.target,'_blank')">
      ${hasImage ? `<img class="media" src="${thumbnail}" alt="商品图片" onerror="this.hidden=true">` : ''}
      <div class="copy">
        <div class="tag">${title}</div>
        <div class="name">${name}</div>
        ${updateSummary ? `<div class="update">${updateSummary}</div>` : ''}
        <div class="bottom"><b class="price">${priceText}</b><span class="hint">打开商品 ↗</span></div>
      </div>
    </div>
    <button aria-label="关闭通知" onclick="window.close()">×</button>
  </body></html>`
  toast.webContents.setWindowOpenHandler(({ url: target }) => {
    try {
      const parsed = new URL(target)
      if (parsed.protocol === 'https:' && parsed.hostname === 'jp.mercari.com') void shell.openExternal(target)
    } catch { /* Ignore malformed links from the isolated toast. */ }
    return { action: 'deny' }
  })
  toast.webContents.once('dom-ready', () => { if (!toast.isDestroyed()) toast.showInactive() })
  toast.webContents.on('did-fail-load', () => toast.close())
  toast.on('closed', () => imageToastWindows.delete(toast))
  void toast.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
  const timer = setTimeout(() => { if (!toast.isDestroyed()) toast.close() }, 8_000)
  timer.unref()
}

function broadcast(event: unknown): void {
  if (window && !window.isDestroyed()) window.webContents.send('monitor:event', event)
}

function showWindow(): void {
  if (window?.isMinimized()) window.restore()
  window?.show()
  window?.focus()
}

function syncWindowsStartup(settings: Pick<AppSettings, 'launchAtStartup' | 'launchMinimized'>): void {
  if (process.platform !== 'win32') return
  app.setLoginItemSettings({
    openAtLogin: settings.launchAtStartup,
    openAsHidden: settings.launchMinimized
  })
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 940,
    minHeight: 640,
    show: false,
    backgroundColor: engine.settings().theme === 'porcelain' ? '#f5f6f8' : '#08110e',
    title: 'Mercari Pulse',
    autoHideMenuBar: true,
    webPreferences: {
      partition: MARKET_PARTITION,
      preload: join(currentDir, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.once('ready-to-show', () => {
    if (!engine.settings().launchMinimized) window?.show()
  })
  window.webContents.on('did-fail-load', (_event, code, description) => {
    console.error(`Renderer failed to load (${code}): ${description}`)
    window?.show()
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    console.error('Renderer process exited', details)
  })
  window.on('close', (event) => {
    if (!quitting) {
      event.preventDefault()
      window?.hide()
    }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void window.loadFile(join(currentDir, '../renderer/index.html'))
  }
}

let savingForExit = false
async function saveAndQuit(): Promise<void> {
  if (quitting || savingForExit) return
  savingForExit = true
  try {
    await engine.saveBeforeUpdate()
    app.quit()
  } catch {
    dialog.showErrorBox('暂未退出', '无法保存当前存档，请检查磁盘空间和目录权限后重试。')
  } finally {
    savingForExit = false
  }
}

function createTray(): void {
  // Windows' notification-area image decoder does not consistently accept SVG
  // data URLs. Use an opaque 32px PNG to avoid the blank tray placeholder.
  const icon = nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAYUlEQVR4nGNgGAVQYLav7j898eB1QOSzBTTFow4YdQDJDmCVE4FjYi3Bp4ciB6BjUtRQLQTwWYZNDU2igJQQoVkawBfUow4YdcCoA0YdMLwcQG086oBRBwz+jsmAOWDEAgDUtn3qgdAdowAAAABJRU5ErkJggg=='
  )
  icon.setTemplateImage(false)
  tray = new Tray(icon.resize({ width: 32, height: 32 }))
  tray.setToolTip('Mercari Pulse 正在后台监控')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 Mercari Pulse', click: showWindow },
    { type: 'separator' },
    { label: '退出', click: () => void saveAndQuit() }
  ]))
  tray.on('double-click', showWindow)
  tray.on('balloon-click', showWindow)
}

function registerIpc(): void {
  ipcMain.handle('app:get-version', () => app.getVersion())
  ipcMain.handle('exchange:read', (event, manual: unknown) => {
    if (!window || window.isDestroyed() || event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame) throw new Error('请在主窗口查看汇率')
    return exchange.read(manual === true, !window.isVisible() || window.isMinimized())
  })
  registerUpdateIpc(() => window, () => engine.saveBeforeUpdate())
  ipcMain.handle('monitor:snapshot', () => engine.snapshot())
  const google = new GoogleAccount(
    new SecretStore(join(app.getPath('userData'), 'google-session.dat'), 'Google 登录信息'),
    url => shell.openExternal(url),
    clientLoader(app.isPackaged ? app.getAppPath() : undefined),
    googleSystemFetch(session.fromPartition('mercari-google', { cache: false }))
  )
  const stopSync = registerKeywordIpc(engine, () => window, google)
  app.once('before-quit', stopSync)
  app.once('before-quit', () => google.cancel())
  ipcMain.handle('monitor:add', (_event, input: NewSubscription) => engine.add(input))
  ipcMain.handle('monitor:update', (_event, id: string, patch: Partial<Subscription>) => engine.update(id, patch))
  ipcMain.handle('monitor:reorder', (_event, ids: string[]) => engine.reorder(ids))
  ipcMain.handle('monitor:update-all', (_event, patch: BulkSubscriptionPatch) => engine.updateAll(patch))
  ipcMain.handle('monitor:remove', (_event, id: string, removeRelatedItems: boolean) => engine.remove(id, removeRelatedItems))
  ipcMain.handle('monitor:dismiss-item', (_event, subscriptionId: string | null, itemId: string) => engine.dismissRecentItem(subscriptionId, itemId))
  ipcMain.handle('favorites:add', (_event, item: MercariItem) => engine.addFavorite(item))
  ipcMain.handle('favorites:check', (_event, itemId?: string) => engine.checkFavorites(itemId))
  ipcMain.handle('favorites:add-by-reference', async (_event, value: string) => {
    const reference = parseMercariItemReference(value)
    const item = await engine.lookupFavorite({
      id: reference.id,
      name: '',
      price: 0,
      thumbnail: '',
      url: reference.url,
      status: 'ITEM_STATUS_UNSPECIFIED',
      itemType: reference.itemType,
      detectedAt: Date.now(),
      subscriptionId: 'favorite',
      keyword: '收藏'
    })
    if (!item?.name || !Number.isFinite(item.price)) throw new Error('未找到该商品：链接可能已失效、商品不存在，或不是 Mercari 商品。')
    return engine.addFavorite(item, true)
  })
  ipcMain.handle('favorites:remove', (_event, itemId: string) => engine.removeFavorite(itemId))
  ipcMain.handle('monitor:check-now', (_event, id: string) => engine.checkNow(id))
  ipcMain.handle('monitor:resync-initial', (_event, id: string) => engine.resyncInitialResults(id))
  ipcMain.handle('monitor:check-all-now', () => engine.checkAllNow())
  ipcMain.handle('notifications:test', async () => {
    const snapshot = engine.snapshot()
    const latestItem = snapshot.globalRecentItems[0]
    if (latestItem) {
      return { supported: await showProductNotification(latestItem, snapshot.settings, true) }
    }
    return {
      supported: showNativeNotification(
        'Mercari Pulse 测试通知',
        '后台通知工作正常。添加商品动态后，可在这里预览名称、价格和图片组合。',
        false,
        { id: `test-${Date.now()}`, onClick: showWindow }
      )
    }
  })
  const bark = new BarkSettingsManager(barkSecretStore, () => engine.settings().bark, async settings => {
    await engine.updateSettings({ bark: settings })
  })
  ipcMain.handle('bark:get-config', () => bark.read())
  ipcMain.handle('bark:save-config', (_event, input: SaveBarkConfigInput) => bark.save(input))
  ipcMain.handle('bark:remove-device', (_event, deviceId: string) => bark.remove(deviceId))
  ipcMain.handle('bark:test-device', async (_event, deviceId: string): Promise<BarkTestResult> => {
    const snapshot = engine.snapshot()
    const device = snapshot.settings.bark.devices.find((entry) => entry.id === deviceId)
    if (!device) throw new Error('未找到 Bark 设备')
    await barkNotifier.sendTest(device, snapshot.settings.bark, snapshot.globalRecentItems[0], priceView(snapshot.settings))
    return { deviceId: device.id, deviceName: device.name }
  })
  ipcMain.handle('network:route', () => network.route)
  ipcMain.handle('network:test', (_event, input: NetworkSettings) => network.test(input))
  ipcMain.handle('network:save', async (_event, input: NetworkSettings) => {
    await network.apply(input, async settings => { await engine.updateSettings({ network: settings }) })
    return network.route
  })
  ipcMain.handle('settings:update', async (_event, patch: PreferencePatch) => {
    const snapshot = await engine.updatePreferences(patch)
    if (patch.launchAtStartup !== undefined || patch.launchMinimized !== undefined) syncWindowsStartup(snapshot.settings)
    return snapshot
  })
  ipcMain.handle('shell:open-external', async (_event, url: string) => {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || !['jp.mercari.com', 'www.mercari.com'].includes(parsed.hostname)) {
      throw new Error('不允许打开该链接')
    }
    await shell.openExternal(url)
  })
}

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return
  const userData = app.getPath('userData')
  exchange = new ExchangeRates((url, init) => net.fetch(url, init), join(userData, 'jpy-cny.json'))
  barkSecretStore = new SecretStore(join(userData, 'bark-device-keys.dat'), 'Bark 设备密钥')
  network = new MercariNetwork(
    session.fromPartition(MARKET_PARTITION),
    session.fromPartition(SHOPS_PARTITION),
    session.fromPartition('mercari-connection-test', { cache: false }),
    networkRoute => broadcast({ type: 'network', networkRoute })
  )
  const mercariClient = new MercariClient(network.fetch, undefined, network.shopsReader(readShopsPage))
  engine = new MonitorEngine(mercariClient, new JsonStore(join(userData, 'state.json')))
  try {
    await engine.start(settings => network.apply(settings.network))
  } catch (error) {
    dialog.showErrorBox('监控启动失败', error instanceof Error ? error.message : String(error))
    app.quit()
    return
  }
  barkNotifier = new BarkNotifier(
    barkSecretStore,
    (input, init) => net.fetch(input, init),
    (level, message) => void engine.recordDiagnostic(level, message).catch((error) => console.error(`Bark 诊断日志写入失败：${error}`))
  )
  syncWindowsStartup(engine.settings())
  // Coalesce idle task timestamps. A full snapshot supersedes every queued
  // heartbeat, so an old task can never replace a just-edited one.
  const progress = new Map<string, Subscription>()
  let progressTimer: NodeJS.Timeout | undefined
  engine.on('progress', subscription => {
    progress.set(subscription.id, subscription)
    progressTimer ??= setTimeout(() => {
      progressTimer = undefined
      if (progress.size) broadcast({ type: 'progress', subscriptions: [...progress.values()] })
      progress.clear()
    }, 250)
  })
  engine.on('snapshot', snapshot => {
    progress.clear()
    broadcast({ type: 'snapshot', snapshot })
  })
  engine.on('newItem', item => broadcast({ type: 'new-item', item }))
  const qq = registerQQ(engine, new SecretStore(join(userData, 'qqbot-secret.dat')), () => window,
    () => broadcast({ type: 'qq-config' }))
  app.once('before-quit', () => qq.stop())
  engine.on('delivery', (item, plan) => {
    const settings = engine.settings()
    if (plan.desktop) void showProductNotification(item, settings)
    if (plan.bots.length) qq.deliver(item, plan.bots)
    if (plan.devices.length) {
      void barkNotifier.sendItem(item, { ...settings.bark, devices: plan.devices }, priceView(settings)).catch(() => {
        void engine.recordDiagnostic('warn', 'Bark 手机推送发生未预期错误，已停止本次发送。')
      })
    }
  })
  engine.on('favoriteProgress', favoriteSnapshot => broadcast({ type: 'favorite-progress', favoriteSnapshot }))
  engine.on('favoriteUpdate', (favoriteUpdate) => {
    broadcast({ type: 'favorite-update', favoriteUpdate })
    const settings = engine.settings()
    if (settings.notificationsEnabled) showFavoriteNotification(favoriteUpdate, settings)
    void barkNotifier.sendFavoriteUpdate(favoriteUpdate, settings.bark, priceView(settings)).catch(() => {
      void engine.recordDiagnostic('warn', 'Bark 手机推送发生未预期错误，已停止本次发送。')
    })
  })
  registerIpc()
  createWindow()
  createTray()
  if (app.isPackaged && process.platform === 'win32') {
    app.once('before-quit', listenForInstaller(userData, app.getPath('exe'), () => void saveAndQuit()))
  }

  app.on('activate', () => window ? showWindow() : createWindow())
})

app.on('second-instance', () => {
  showWindow()
})

app.on('before-quit', () => {
  quitting = true
  engine?.stop()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') window = null
})
