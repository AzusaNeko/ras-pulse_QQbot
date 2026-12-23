// After electron-vite build, run electron scripts/smoke-layout.cjs.
// Only the compiled renderer and preload run. IPC uses in-memory fixtures.
const { app, BrowserWindow, ipcMain, session } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const root = join(__dirname, '..')
const cache = join(root, 'node_modules', '.cache')
fs.mkdirSync(cache, { recursive: true })
const dir = fs.mkdtempSync(join(cache, 'layout-'))
const profile = join(dir, 'profile')
fs.mkdirSync(profile)
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.commandLine.appendSwitch('force-device-scale-factor', '1')
app.disableHardwareAcceleration()
console.log('Artifacts:', dir)

const tasks = Array.from({ length: 60 }, (_, i) => ({
  id: String(i), keyword: ['胶片相机', '手动镜头', '闪光灯', '取景器', '滤镜', '摄影包', '三脚架'][i] || '相机配件 ' + i,
  excludeKeyword: '故障、仅盒', intervalMs: 1000, enabled: true, monitorUpdates: true, status: 'watching',
  lastSuccessAt: Date.now()
}))
const thumbnail = 'data:image/svg+xml;base64,' + fs.readFileSync(join(root, 'docs/site/camera.svg')).toString('base64')
const items = Array.from({ length: 100 }, (_, i) => ({
  id: 'm' + (80000000000 + i), keyword: tasks[i % 7].keyword, subscriptionId: tasks[i % 7].id,
  name: '胶片相机与手动镜头套装 ' + (i + 1), price: 5000 + i * 100, status: 'ON_SALE',
  detectedAt: Date.now(), thumbnail, discoveryType: 'new'
}))
const state = {
  subscriptions: tasks.slice(0, 7), recentItems: items, globalRecentItems: items,
  favorites: items.map(({ id, name, price, status, thumbnail }) => ({
    id: 'f' + id, name, price, status, thumbnail, addedAt: Date.now(), lastCheckedAt: Date.now()
  })),
  initialSyncingSubscriptionIds: [], logs: items.map(({ id, name }) => ({
    id, message: '已收藏商品 ' + name, level: 'info', timestamp: Date.now()
  })),
  settings: {
    subscriptionHeightMode: 'auto', subscriptionVisibleCount: 5, theme: 'porcelain',
    network: { mode: 'direct' }, defaultIntervalMs: 1000, maxFastSubscriptions: 1, maxUltraFastSubscriptions: 1
  }
}

const results = []
let win
const js = code => win.webContents.executeJavaScript(code)
const wait = async code => {
  for (let i = 0; i < 100; i++) {
    if (await js(code)) return
    await delay(35)
  }
  throw Error('Timeout: ' + code)
}
const click = selector => js(`(() => {
  const el = document.querySelector('${selector}')
  el.scrollIntoView({ block: 'nearest' })
  const r = el.getBoundingClientRect()
  if (el.disabled || !el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2)))
    throw Error('Unreachable: ${selector}')
  el.click()
})()`)
async function capture(name) {
  await delay(180)
  const image = await win.webContents.capturePage()
  assert.ok(!image.isEmpty())
  fs.writeFileSync(join(dir, name + '.png'), image.toPNG())
}

async function resize(width, height, zoom) {
  win.setContentSize(width, height)
  win.webContents.setZoomFactor(zoom)
  await wait(`Math.abs(innerWidth - ${width / zoom}) <= 1 && Math.abs(innerHeight - ${height / zoom}) <= 1`)
}

async function layout(count, limit) {
  const result = await js(`(() => {
    const q = selector => document.querySelector(selector)
    const grid = q('.subscription-grid')
    const rect = grid.getBoundingClientRect()
    const rows = [...document.querySelectorAll('.task-row')].map(el => el.getBoundingClientRect())
    const gap = q('footer').getBoundingClientRect().top - rect.bottom
    return {
      w: innerWidth, h: innerHeight, rows: rows.length, gap, height: rect.height,
      visible: rows.filter(r => r.top >= rect.top - 1 && r.bottom <= rect.bottom + 1).length,
      overflow: grid.scrollHeight > grid.clientHeight + 1,
      rowHeight: rows[0]?.height,
      clipped: ['.app-shell','.topbar','.content','.tasks','.subscription-grid','.catalog-scroll','footer']
        .filter(s => q(s).scrollWidth > q(s).clientWidth + 1),
      pageScroll: q('.content').scrollHeight - q('.content').clientHeight
    }
  })()`)
  results.push({ theme: state.settings.theme, zoom: win.webContents.getZoomFactor(), limit, ...result })
  assert.equal(result.rows, count)
  assert.deepEqual(result.clipped, [])
  assert.ok(result.pageScroll <= 1 && result.gap >= 0)
  assert.ok(Math.abs(result.rowHeight - 74) < 1)
  if (!limit && count === 7 && result.h >= 820) assert.equal(result.visible, 7)
  if (!limit) assert.ok(result.gap <= 10)
  else assert.ok(Math.abs(result.height - Math.min(limit * 78 - 4, result.height + result.gap - 8)) <= 2)
  if (result.height >= count * 78 - 4) {
    assert.equal(result.visible, count)
    assert.equal(result.overflow, false)
  } else {
    assert.equal(result.overflow, true)
    assert.equal(result.visible, Math.floor((result.height + 4) / 78))
    await js("document.querySelector('.subscription-grid').scrollTop = 10000")
    assert.ok(await js("document.querySelector('.subscription-card:last-child').getBoundingClientRect().bottom <= document.querySelector('footer').getBoundingClientRect().top"))
    await js("document.querySelector('.subscription-grid').scrollTop = 0")
  }
}

async function choose(index, value) {
  const control = `document.querySelectorAll(".task-height-control select")[${index}]`
  await js(`${control}.value = "${value}"; ${control}.dispatchEvent(new Event("change", { bubbles: true }))`)
  await wait(`${control}.value === "${value}"`)
}

async function run() {
  const blocked = []
  session.defaultSession.webRequest.onBeforeRequest(({ url }, done) => {
    const cancel = !/^(file|data|blob):/.test(url)
    if (cancel) blocked.push(url)
    done({ cancel })
  })
  ipcMain.handle('monitor:snapshot', () => state)
  ipcMain.handle('settings:update', (_, patch) => { Object.assign(state.settings, patch); return state })
  ipcMain.handle('monitor:reorder', (_, ids) => { state.subscriptions = ids.map(id => tasks[Number(id)]); return state })
  ipcMain.handle('network:route', () => 'direct')
  ipcMain.handle('app:get-version', () => 'test')
  ipcMain.handle('bark:get-config', () => null)
  ipcMain.handle('google:status', () => ({ revision: 0 }))
  ipcMain.handle('app:update', () => ({ phase: 'idle' }))
  ipcMain.handle('exchange:read', () => ({ quote: { per100: 4.25, publishedAt: Date.now(), checkedAt: Date.now() } }))
  win = new BrowserWindow({
    width: 1920, height: 1080, frame: false, show: false, enableLargerThanScreen: true,
    webPreferences: { preload: join(root, 'out/preload/index.cjs'), offscreen: true, backgroundThrottling: false }
  })
  const wc = win.webContents
  const refresh = () => wc.send('monitor:event', { snapshot: state })
  await win.loadFile(join(root, 'out/renderer/index.html'))
  await wait('document.querySelectorAll(".task-row").length === 7')
  for (const width of [1920, 2560, 3840]) {
    for (const zoom of [1, 1.25, 1.5, 1.75, 2]) {
      await resize(width, width * 9 / 16, zoom)
      await layout(7)
      if (zoom === 1 || width === 3840) await capture(width + '-' + zoom * 100)
    }
  }
  for (const theme of ['emerald', 'sapphire', 'violet', 'amber', 'obsidian', 'rose', 'porcelain']) {
    state.settings.theme = theme
    refresh()
    await wait(`document.body.dataset.theme === "${theme}"`)
    await layout(7)
    if (theme === 'rose') await capture('rose')
  }
  state.subscriptions = tasks
  refresh()
  await wait('document.querySelectorAll(".task-row").length === 60')
  await resize(3840, 2160, 1)
  await layout(60)
  await capture('long')
  await click('.subscription-card:nth-child(24) .details-toggle')
  await wait('!!document.querySelector(".task-actions")')
  assert.ok(await js("document.querySelector('.task-actions').getBoundingClientRect().bottom <= document.querySelector('footer').getBoundingClientRect().top"))
  await capture('long-expanded')
  await click('.subscription-card:nth-child(24) .details-toggle')
  await js("document.querySelector('.subscription-grid').scrollTop = 0")
  await resize(960, 540, 1)
  await layout(60)
  const last = '.subscription-card:last-child '
  await click(last + '.details-toggle')
  await wait('!!document.querySelector(".subscription-details")')
  await click(last + '.mode-label')
  await wait('!!document.querySelector(".mode-editor")')
  await click(last + '[title="添加屏蔽词"]')
  await wait('!!document.querySelector(".exclude-editor")')
  await capture('expanded')
  await click(last + '.details-toggle')
  await js("document.querySelector('.subscription-grid').scrollTop = 0")
  await js(`(async () => {
    const transfer = new DataTransfer()
    const send = (selector, type) => document.querySelector(selector).dispatchEvent(
      new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }))
    send('.drag-handle', 'dragstart')
    await new Promise(resolve => setTimeout(resolve, 50))
    for (const type of ['dragenter', 'dragover', 'drop']) send('.subscription-card:nth-child(2)', type)
  })()`)
  await wait('document.querySelector(".task-title strong").innerText === "手动镜头"')
  assert.equal(state.subscriptions[1].id, '0')
  await click('[aria-label="关闭消息"]')

  const manage = '[title="统一管理"]'
  const close = 'dialog [aria-label="关闭"]'
  await resize(1920, 1080, 1)
  await click(manage)
  await wait('!!document.querySelector(".task-height-control")')
  await capture('auto')
  await choose(0, 'fixed')
  await capture('custom')
  await click(close)
  await layout(60, 5)
  for (const limit of [1, 10]) {
    await click(manage)
    await choose(1, limit)
    await click(close)
    await layout(60, limit)
    if (limit === 1) {
      await click('.details-toggle')
      await click('.task-actions [title="添加屏蔽词"]')
      await click('.details-toggle')
      await layout(60, 1)
    }
  }
  await resize(960, 540, 1)
  await layout(60, 10)
  await click(manage)
  await choose(0, 'auto')
  await click(close)
  await resize(3840, 2160, 1.5)
  await layout(60)
  for (const [index, selector] of [[2, '.favorite-check'], [3, '.log-entry'], [4, '.preferences-tabs']]) {
    await click(`nav button:nth-child(${index})`)
    await wait(`!!document.querySelector('${selector}')`)
    assert.ok(await js(`document.querySelector('.content').scrollWidth <= innerWidth`))
    await capture(['', '', 'favorites', 'logs', 'settings'][index])
  }
  assert.deepEqual(blocked, [])
  fs.writeFileSync(join(dir, 'results.json'), JSON.stringify(results, null, 2))
  console.log('Layout smoke passed')
}

setTimeout(() => { console.error('Layout smoke timeout'); app.exit(1) }, 90000).unref()
app.whenReady().then(run).then(() => app.quit(), error => {
  console.error(error)
  app.exit(1)
})
