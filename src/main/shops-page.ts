import { WebContentsView } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'
import type { ShopsPage, ShopsPageReader } from './mercari-client'

export const SHOPS_PARTITION = 'shops-public'

// Shops adds Product JSON-LD after hydration. Read public metadata in a
// sandbox with a separate in-memory session and no preload or user cookies.
const readMetadata = `(() => {
  const root = document.querySelector('[data-testid="product-detail-container"]')
  const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'), node => node.textContent)
  const lines = root?.innerText.split('商品の説明')[0].split('\\n').map(line => line.trim()) || []
  return {
    scripts,
    stockLabel: lines.find(line => line === '在庫切れ' || line === '売り切れ')
  }
})()`

export const readShopsPage: ShopsPageReader = async (url, signal) => {
  if (!/^https:\/\/jp\.mercari\.com\/shops\/product\/[a-zA-Z0-9_-]+$/.test(url)) throw new Error('无效的店铺商品链接')
  signal.throwIfAborted()
  const view = new WebContentsView({
    webPreferences: { partition: SHOPS_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  })
  const wc = view.webContents
  const close = () => { if (!wc.isDestroyed()) wc.close() }
  signal.addEventListener('abort', close, { once: true })
  try {
    wc.session.setPermissionCheckHandler(() => false)
    wc.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-navigate', event => event.preventDefault())
    wc.on('will-redirect', (event, target) => { if (target !== url) event.preventDefault() })
    let status = 0
    wc.on('did-navigate', (_event, _url, code) => { status = code })
    await wc.loadURL(url)
    if (status >= 400) throw new Error(`Mercari Shops page ${status}`)
    if (wc.getURL() !== url) throw new Error('店铺商品链接已变化')
    while (!signal.aborted) {
      const metadata: ShopsPage = await wc.executeJavaScript(readMetadata)
      if (metadata.scripts.some(script => /"@type"\s*:\s*"Product"/i.test(script))) return metadata
      await delay(250, undefined, { signal })
    }
    throw new Error('读取店铺商品超时')
  } catch (error) {
    if (signal.aborted) throw new Error('店铺库存查询超时，将自动重试')
    throw error
  } finally {
    signal.removeEventListener('abort', close)
    close()
  }
}
