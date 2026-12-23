// Exercise real Electron hit testing. Calling element.click() would skip the
// layout change between mouse-down and mouse-up that caused missed opens.
const { app, BrowserWindow, ipcMain } = require('electron')
const assert = require('node:assert/strict')
const { mkdirSync } = require('node:fs')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const out = join(__dirname, '..', 'out')
const profile = join(process.env.MERCARI_PREVIEW_DIR || join(__dirname, '..', 'node_modules', '.cache'), 'catalog-test')
mkdirSync(profile, { recursive: true })
app.setPath('userData', profile)

const urls = ['https://jp.mercari.com/item/m12345678901', 'https://jp.mercari.com/shops/product/2JVr3sAQkr9DiWbLhYmymr']
const items = urls.map((url, index) => ({
  id: url.split('/').at(-1), url, name: '商品 ' + index, keyword: '测试', subscriptionId: 'test',
  price: 1000, status: 'ON_SALE', detectedAt: Date.now(),
  timing: { requestAt: 100, responseAt: 200, parsedAt: 250 },
  discoveryType: 'updated', updateSummary: '商品标题已修改',
  thumbnail: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
}))

async function run() {
  const opened = []
  const actions = []
  ipcMain.handle('favorites:add', (_, item) => { actions.push(['favorite', item.id]) })
  ipcMain.handle('monitor:dismiss-item', (_, subscription, id) => { actions.push(['dismiss', subscription, id]) })
  ipcMain.handle('monitor:snapshot', () => ({
    subscriptions: [], recentItems: items, globalRecentItems: items, favorites: [],
    settings: { theme: 'emerald', network: { mode: 'direct' }, qqBots: [], subscriptionVisibleCount: 5 }
  }))
  for (const channel of ['network:route', 'bark:get-config', 'app:get-version']) {
    ipcMain.handle(channel, () => null)
  }
  ipcMain.handle('shell:open-external', (_, url) => { opened.push(url) })
  ipcMain.handle('app:update', (_, action) => { assert.equal(action, 'status'); return { phase: 'idle' } })
  ipcMain.handle('google:status', () => ({ revision: 0 }))
  ipcMain.handle('exchange:read', () => ({ quote: { per100: 4.25, publishedAt: Date.now(), checkedAt: Date.now() } }))
  const win = new BrowserWindow({
    show: false, width: 1180, height: 780,
    webPreferences: { preload: join(out, 'preload/index.cjs'), offscreen: true, backgroundThrottling: false }
  })
  const wc = win.webContents
  await win.loadFile(join(out, 'renderer/index.html'))
  await wc.executeJavaScript('void (window.confirm = () => true)')
  for (let i = 0; i < 100 && !await wc.executeJavaScript('document.querySelectorAll("article img").length === 2'); i++) {
    await delay(20)
  }

  async function click(selector, index = 0) {
    const point = await wc.executeJavaScript(`(() => {
      const r = document.querySelectorAll(${JSON.stringify(selector)})[${index}].getBoundingClientRect()
      window.mouseReleased = new Promise(resolve => {
        window.addEventListener('mouseup', () => setTimeout(() => resolve(true), 0), { once: true })
      })
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })()`)
    wc.sendInputEvent({ type: 'mouseMove', ...point })
    wc.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
    await delay(65)
    wc.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
    // Flush input before reading the requests on the main process side.
    await wc.executeJavaScript('window.mouseReleased')
  }

  for (const view of ['网格视图', '列表视图']) {
    await click(`button[title="${view}"]`)
    assert.equal(await wc.executeJavaScript(`document.querySelector('button[title="${view}"]').ariaPressed`), 'true')
    opened.length = 0
    actions.length = 0
    await click('article .product-title', 0)
    await click('article img', 1)
    await click('article img', 0)
    await click('article img', 1)
    assert.deepEqual(opened, [...urls, ...urls], view)

    opened.length = 0
    await click('article time', 0)
    await click('article .latency', 1)
    await click('article .update-text', 0)
    await click('article strong', 1)
    await click('article .yuan-price', 0)
    assert.deepEqual(opened, [...urls, ...urls, urls[0]], view)

    opened.length = 0
    await click('button[title="收藏并监控状态"]', 0)
    await click('button[title="删除商品动态"]', 1)
    assert.deepEqual(actions, [['favorite', items[0].id], ['dismiss', null, items[1].id]])
    assert.deepEqual(opened, [])
  }
  console.log('Catalog click checks passed')
}

setTimeout(() => { console.error('Catalog test timed out'); app.exit(1) }, 15000).unref()
app.whenReady().then(run).then(() => app.quit(), error => {
  console.error(error)
  app.exit(1)
})
