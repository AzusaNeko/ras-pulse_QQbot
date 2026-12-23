// Run after electron-vite build: electron scripts/smoke-preview.cjs
// Never load the production main entry (single-instance lock, credentials, notifications).
const { app, BrowserWindow, dialog, ipcMain, session } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { buildSync } = require('esbuild')

const root = join(__dirname, '..')
const cache = process.env.MERCARI_PREVIEW_DIR || join(root, 'node_modules', '.cache')
fs.mkdirSync(cache, { recursive: true })
const runDir = fs.mkdtempSync(join(cache, 'preview-'))
const profile = join(runDir, 'profile')
fs.mkdirSync(profile)
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.disableHardwareAcceleration()
console.log('Artifacts:', runDir)

function mainModules() {
  const { outputFiles } = buildSync({
    stdin: {
      resolveDir: root,
      contents: `
        export { MonitorEngine } from './src/main/monitor-engine'
        export { ExchangeRates } from './src/main/exchange-rate'
        export { yuanAmount } from './src/shared/exchange-rate'
        export { SecretStore } from './src/main/secret-store'
        export { JsonStore } from './src/main/store'
        export { encryptBackup, openBackup } from './src/main/google-backup'
        export { registerKeywordIpc } from './src/main/keyword-ipc'
      `
    },
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], write: false
  })
  const mod = { exports: {} }
  new Function('require', 'module', outputFiles[0].text)(require, mod)
  return mod.exports
}

let win, engine
const blocked = [], opened = [], checks = [], requests = []
const exported = join(runDir, 'export.json')
const incoming = join(runDir, 'import.json')
const backups = join(profile, 'keyword-backups')
const modules = mainModules()
const cloud = []
const account = {
  sub: 'preview', email: 'demo@example.test',
  drive: {
    list: async name => cloud.filter(file => file.name === name)
      .map(({ id, createdTime, version }) => ({ id, createdTime, version })),
    replace: async (file, contents) => {
      const target = cloud.find(row => row.id === file.id)
      assert.equal(target.version, file.version)
      target.contents = contents
      return target.version = String(Number(target.version) + 1)
    },
    download: async id => cloud.find(file => file.id === id).contents,
    create: async (name, contents) => {
      const id = 'file-' + cloud.length
      cloud.push({ name, contents, id, createdTime: new Date().toISOString(), version: '1' })
      return id
    }
  }
}
let signedIn = false
const read = async path => {
  const text = fs.readFileSync(path, 'utf8')
  assert.doesNotMatch(text, /胶片相机|手动镜头|private|preview|example.test/)
  return JSON.parse((await modules.openBackup(account, text)).keywords)
}
const js = expression => win.webContents.executeJavaScript(expression)
const query = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
const has = (selector, text) => js(query(selector) + '?.innerText.includes(' + JSON.stringify(text) + ')')

async function until(test, description) {
  const end = Date.now() + 4000
  do {
    if (await test()) return
    await delay(35)
  } while (Date.now() < end)
  throw Error('Timed out: ' + description)
}

async function point(selector, text) {
  const pos = await js(`(() => {
    const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find(b =>
      !${JSON.stringify(text)} || b.innerText.trim() === ${JSON.stringify(text)})
    if (!b || b.disabled) return
    b.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    const r = b.getBoundingClientRect()
    const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2)
    if (b.contains(document.elementFromPoint(x, y))) return {x,y}
  })()`)
  assert.ok(pos, 'Unreachable control: ' + (text || selector))
  return pos
}

async function click(selector, text) {
  const pos = await point(selector, text)
  const send = event => win.webContents.sendInputEvent({ ...pos, ...event })
  send({ type: 'mouseMove' })
  send({ type: 'mouseDown', button: 'left', clickCount: 1 })
  await delay(50)
  send({ type: 'mouseUp', button: 'left', clickCount: 1 })
  await delay(65)
}

async function capture(name) {
  await delay(160)
  const image = await win.webContents.capturePage()
  assert.ok(!image.isEmpty())
  fs.writeFileSync(join(runDir, name + '.png'), image.toPNG())
}

function setupIpc(registerKeywordIpc) {
  dialog.showSaveDialog = async owner => {
    assert.equal(owner, win)
    return { canceled: false, filePath: exported }
  }
  dialog.showOpenDialog = async owner => {
    assert.equal(owner, win)
    return { canceled: false, filePaths: [incoming] }
  }
  let driveGranted = false
  registerKeywordIpc(engine, () => win, {
    status: async () => ({ email: signedIn ? account.email : undefined, driveGranted: signedIn ? driveGranted : undefined }),
    login: async () => {
      if (signedIn && driveGranted) {
        account.email = 'second@example.test'
        account.sub = 'second'
      }
      driveGranted = signedIn
      signedIn = true
      return { email: account.email, driveGranted }
    },
    logout: async () => { signedIn = false },
    connect: async () => { assert.ok(signedIn); return account }
  })
  ipcMain.handle('app:update', (_, action) => { assert.equal(action, 'status'); return { phase: 'idle' } })
  ipcMain.handle('monitor:snapshot', () => engine.snapshot())
  ipcMain.handle('settings:update', (_, patch) => engine.updatePreferences(patch))
  ipcMain.handle('monitor:dismiss-item', (_, task, id) => engine.dismissRecentItem(task, id))
  ipcMain.handle('favorites:check', (_, id) => {
    checks.push(id)
    return engine.checkFavorites(id)
  })
  ipcMain.handle('shell:open-external', (_, url) => { opened.push(url) })
  ipcMain.handle('network:route', () => 'system')
  const liveRates = process.argv.includes('--live-rates')
  const rates = new modules.ExchangeRates((url, init) => require('electron').net.fetch(url, init),
    join(profile, 'jpy-cny.json'))
  let simulatedRate = 4.25
  ipcMain.handle('exchange:read', async (_, manual) => {
    if (liveRates) return rates.read(manual)
    if (manual) simulatedRate = 4.1
    return { quote: { per100: simulatedRate, checkedAt: Date.now(), publishedAt: Date.now() } }
  })
  ipcMain.handle('bark:get-config', () => null)
  ipcMain.handle('app:get-version', () => require('../package.json').version)
  const send = data => win.webContents.send('monitor:event', data)
  engine.on('snapshot', snapshot => send({ type: 'snapshot', snapshot }))
  engine.on('favoriteProgress', favoriteSnapshot => send({ type: 'favorite-progress', favoriteSnapshot }))
}

async function themes(store) {
  const selected = '.theme-options button[aria-pressed=true]'
  const scheme = () => js('getComputedStyle(document.querySelector(".app-shell")).colorScheme')
  assert.equal(await scheme(), 'light')
  await click('button[title="切换主题"]')
  assert.ok(await has(selected, '极简白'))
  for (const [name, theme, mode] of [['翡翠绿', 'emerald', 'dark'], ['极简白', 'porcelain', 'light']]) {
    await click('.theme-options button', name)
    await until(() => has(selected, name), name)
    assert.equal(await scheme(), mode)
    assert.equal((await store.load()).settings.theme, theme)
  }
  await click('dialog[aria-label="切换主题"] [aria-label="关闭"]')
  console.log('Default light theme, switch to dark and save back to porcelain passed')
}

async function settings(store) {
  assert.equal(await js('document.querySelector("nav").innerText.includes("QQ")'), false)
  assert.deepEqual(await js('Object.keys(window.mercariPulse).filter(name => /qq/i.test(name))'), [])
  await click('nav button', '偏好设置')
  await click('.preferences-tabs button', '常规与轮询')
  const selected = '.preferences .price-selector button[aria-pressed=true]'
  assert.ok(await has(selected, '双币显示'))
  for (const [name, mode] of [['仅日元', 'jpy'], ['仅人民币', 'cny'], ['双币显示', 'dual']]) {
    await click('.preferences .price-selector button', name)
    await until(() => has(selected, name), 'price preference ' + mode)
    assert.equal((await store.load()).settings.priceDisplay, mode)
  }
  await capture('price-preferences')
  for (const [label, key] of [['极速模式任务数', 'maxUltraFastSubscriptions'], ['快速模式任务数', 'maxFastSubscriptions']]) {
    const selector = 'select[aria-label="' + label + '"]'
    for (const value of ['0', 'unlimited']) {
      await js(`(() => {
        const control = ${query(selector)}
        control.value = "${value}"
        control.dispatchEvent(new Event('change', { bubbles: true }))
      })()`)
      await until(() => String(engine.settings()[key]) === value, 'save quota ' + value)
      assert.equal(String((await store.load()).settings[key]), value)
    }
  }
  await capture('speed-quotas')
  await click('nav button', '监控面板')
  await capture('task-actions')
  console.log('QQ navigation and bridge removed, independent disabled/unlimited quotas persisted')
}

async function keywords(store) {
  const task = keyword => ({
    keyword, excludeKeyword: '', intervalMs: 2000, initialDisplayCount: 5, enabled: false,
    wholeCategory: false, windowsNotificationsEnabled: false, monitorUpdates: true, searchMode: 'normal'
  })
  const seed = ['胶片相机', '手动镜头', '闪光灯'].map(task)
  const file = { format: 'mercari-pulse-keywords', version: 1, tasks: seed }
  const preview = async data => {
    fs.writeFileSync(incoming, await modules.encryptBackup(account, { keywords: JSON.stringify(data) }))
    await click('.keyword-buttons button', '导入并预览')
    await until(() => js('!!document.querySelector(".keyword-preview")'), 'import preview')
  }
  const merge = async expected => {
    await click('.keyword-preview .primary')
    await until(() => has('.keyword-result', expected), expected)
    await click('.keyword-result .primary')
  }

  assert.equal(engine.snapshot().subscriptions.length, 0)
  await click('.task-buttons button', '导入 / 导出')
  await capture('keyword-transfer')
  await preview(file)
  assert.equal(engine.snapshot().subscriptions.length, 0)
  await merge('新增 3 · 更新 0 · 跳过 0')
  const ids = engine.snapshot().subscriptions.map(t => t.id)
  await click('.keyword-buttons button', '导出加密文件')
  await until(() => has('.keyword-transfer [role=status]', '已导出 3 项'), 'export')
  assert.deepEqual(await read(exported), file)
  await click('dialog[aria-label="导入 / 导出"] [aria-label="关闭"]')
  await click('button[title="统一管理"]')
  const previous = fs.readdirSync(backups)
  assert.equal(previous.length, 1)
  assert.deepEqual((await read(join(backups, previous[0]))).tasks, [])

  const extra = Array.from({ length: 42 }, (_, i) => task('测试配件 ' + (i + 1)))
  const changed = [{ ...seed[0], minPrice: 1200, excludeKeyword: '故障' }, { ...seed[1], maxPrice: 5000 }]
  await preview({ ...file, tasks: [...changed, seed[2], { keyword: '无效示例' }, ...extra] })
  assert.equal(await js('document.querySelectorAll(".keyword-row").length'), 40)
  // The offscreen compositor may still be showing the previous dialog when
  // the new list first enters the DOM. Retry real input until it scrolls.
  await delay(200)
  await until(async () => {
    const list = await point('.keyword-list')
    win.webContents.sendInputEvent({ type: 'mouseWheel', ...list, deltaX: 0, deltaY: -480, canScroll: true })
    await delay(150)
    return js('document.querySelector(".keyword-list").scrollTop > 0')
  }, 'wheel scroll')
  await click('.keyword-tools button', '下一页')
  await until(() => has('.keyword-list', '测试配件 42'), 'page 2')
  await click('.keyword-tabs button', '冲突 2')
  const choices = () => js('[...document.querySelectorAll(".keyword-heading select")].map(s => s.value)')
  assert.deepEqual(await choices(), ['local', 'local'])
  await click('.keyword-tools button', '全部采用导入')
  assert.deepEqual(await choices(), ['import', 'import'])
  await click('.keyword-tools button', '全部保留本机')
  assert.deepEqual(await choices(), ['local', 'local'])
  // Keyboard selection avoids opening a native popup outside the offscreen surface.
  await js('document.querySelector(".keyword-heading select").focus()')
  for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Down' })
  await until(async () => (await choices())[0] === 'import', 'individual choice')
  assert.deepEqual(await choices(), ['import', 'local'])
  await capture('keywords')
  assert.deepEqual(fs.readdirSync(backups), previous)
  assert.deepEqual((await store.load()).subscriptions.map(t => t.id), ids)
  await merge('新增 42 · 更新 1 · 跳过 3')
  const next = fs.readdirSync(backups).filter(name => !previous.includes(name))
  assert.equal(next.length, 1)
  assert.deepEqual(await read(join(backups, next[0])), file)
  const saved = (await store.load()).subscriptions
  assert.deepEqual(saved.slice(0, 3).map(t => t.id), ids)
  assert.deepEqual(JSON.parse(engine.exportKeywordConfig().contents).tasks, [changed[0], seed[1], seed[2], ...extra])
  assert.equal(saved.length, 45)
  assert.equal(saved[0].minPrice, 1200)
  assert.equal(saved[1].maxPrice, undefined)
  await click('dialog[aria-label="统一管理"] [aria-label="关闭"]')
  console.log('Keyword import, export, scroll, choices, merge and backups passed')
}

async function sharedListings(state) {
  const tasks = state.subscriptions.slice(0, 2)
  const ids = ['m80000000001', 'm80000000002']
  const thumbnail = 'data:image/svg+xml;base64,' + fs.readFileSync(join(root, 'docs/site/camera.svg')).toString('base64')
  state.recentItems = ids.flatMap((id, index) => tasks.map(task => ({
    id, name: '胶片相机与手动镜头套装 ' + (index + 1), price: 5000 + index * 100, status: 'ON_SALE',
    detectedAt: Date.now(), keyword: task.keyword, subscriptionId: task.id,
    url: 'https://jp.mercari.com/item/' + id, thumbnail, discoveryType: 'new'
  })))
  win.webContents.send('monitor:event', { type: 'snapshot', snapshot: engine.snapshot() })
  const cards = () => js('document.querySelectorAll(".product").length')
  const labels = () => js('[...document.querySelectorAll(".product .match-labels")].map(row => [...row.children].map(tag => tag.innerText))')
  const dismiss = '.product .dismiss'
  await until(async () => (await cards()) === 2, 'merged cards')
  await until(() => has('.rate-trigger', '100 日元'), 'rate loaded')
  const original = await js(query('.product-price strong') + '.innerText')
  assert.equal(original, '¥5,000')
  const liveRates = process.argv.includes('--live-rates')
  const expected = () => liveRates ? JSON.parse(fs.readFileSync(join(profile, 'jpy-cny.json'), 'utf8')) : { per100: 4.25 }
  assert.ok(await has('.product-price > .yuan-price', modules.yuanAmount(5000, expected()) + ' 元'))
  assert.ok(await js('document.querySelector(".statusbar").scrollWidth <= document.querySelector(".statusbar").clientWidth'))
  await click('.rate-trigger')
  const selector = '.rate-panel .price-selector button'
  assert.ok(await has(selector + '[aria-pressed=true]', '双币显示'))
  await click(selector, '仅日元')
  await until(() => has(selector + '[aria-pressed=true]', '仅日元'), 'select JPY')
  assert.equal(await js('document.querySelectorAll(".product-price .yuan-price").length'), 0)
  assert.equal(await js(query('.product-price strong') + '.innerText'), original)
  await click('dialog[aria-label="日元换算"] [aria-label="关闭"]')
  await capture('prices-jpy')
  await click('.rate-trigger')
  await click(selector, '仅人民币')
  await until(() => has(selector + '[aria-pressed=true]', '仅人民币'), 'select CNY')
  assert.equal(await js(query('.product-price strong') + '.innerText'), '￥' + modules.yuanAmount(5000, expected()))
  assert.equal(await js('document.querySelector(".products").innerText.includes("¥")'), false)
  await click('dialog[aria-label="日元换算"] [aria-label="关闭"]')
  await capture('prices-cny')
  await click('.rate-trigger')
  await click(selector, '双币显示')
  await until(() => has('.product-price > .yuan-price', '元'), 'restore dual')
  await until(() => has('.rate-result output', modules.yuanAmount(1000, expected()) + ' 元'), 'calculator default')
  await js(`(() => {
    const el = document.querySelector('#yen-input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'12,800')
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await until(() => has('.rate-result output', modules.yuanAmount(12800, expected()) + ' 元'), 'JPY input')
  await capture('yen-calculator')
  if (!liveRates) {
    await click('.rate-panel .secondary-button')
    await until(() => has('.rate-result output', '524.80 元'), 'manual rate refresh')
    assert.ok(await has('.product-price > .yuan-price', '205.00 元'))
    assert.ok(await has('.product-price strong', original))
  } else console.log('Live CNY quote from Bank of China:', expected())
  await click('dialog[aria-label="日元换算"] [aria-label="关闭"]')
  await click('.new-task')
  await js(`(() => {
    const inputs = document.querySelectorAll('.add-monitor .field-grid input[type=number]')
    for (let i = 0; i < 2; i++) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inputs[i], (i+1)*1000)
      inputs[i].dispatchEvent(new Event('input', { bubbles: true }))
    }
  })()`)
  await until(() => js('document.querySelectorAll(".add-monitor .yuan-price").length === 2'), 'price filter estimates')
  assert.deepEqual(await js('[...document.querySelectorAll(".add-monitor .field-grid input[type=number]")].slice(0,2).map(el => el.value)'), ['1000','2000'])
  await capture('price-filter')
  await click('dialog[aria-label="新增监控"] [aria-label="关闭"]')
  console.log('Yen rate, CNY price and calculator passed')
  const names = tasks.map(task => task.keyword)
  assert.deepEqual(await labels(), [names, names])
  await capture('dedup-grid')
  await js('void (window.confirm = message => { window.promptText = message; return false })')
  await click(dismiss)
  assert.match(await js('window.promptText'), /所有关键词/)
  assert.equal(state.recentItems.length, 4)
  await js('void (window.confirm = message => { window.promptText = message; return true })')
  await click('.task-pick')
  await until(() => has('.catalog-bar h2', names[0]), 'keyword filter')
  await click(dismiss)
  await until(async () => (await cards()) === 1, 'remove only one keyword')
  assert.ok((await js('window.promptText')).includes(names[0]))
  assert.deepEqual(state.recentItems.filter(row => row.id === ids[0]).map(row => row.keyword), [names[1]])
  await click('.all-tasks')
  await click('button[title="列表视图"]')
  assert.equal(await cards(), 2)
  assert.ok(await has('.list .yuan-price', '元'))
  assert.deepEqual(await labels(), [names])
  await capture('dedup-list')
  await click('.product:nth-child(2) .dismiss')
  await until(async () => (await cards()) === 1, 'remove across both keywords')
  assert.match(await js('window.promptText'), /所有关键词/)
  assert.deepEqual(state.recentItems.map(row => row.id), [ids[0]])
  assert.deepEqual(opened, [])
  console.log('Cross-keyword cards, labels, cancellation, filtered and global deletion passed')
}

async function favorites(state) {
  // Seed after startup so automatic initial checks don't consume the manual cases.
  const now = Date.now()
  const rows = ['拍卖相机', '已售镜头', '测光表', '闪光灯', '胶卷', '镜头盖', '三脚架'].map((name, index) => ({
    id: 'm9000000000' + index, name, price: 1000, isAuction: index === 0,
    status: index === 1 ? 'SOLD_OUT' : 'ON_SALE', addedAt: now - 180000,
    thumbnail: '', url: 'https://jp.mercari.com/item/m9000000000' + index,
    lastCheckedAt: index === 0 ? now - 120000 : index === 2 ? undefined : now
  }))
  state.favorites.push(...rows)
  win.webContents.send('monitor:event', { type: 'snapshot', snapshot: engine.snapshot() })
  await click('nav button', '我的收藏')
  const summary = text => has('.favorite-summary', text)
  const all = '.favorite-summary button'
  const first = '.product.auction .favorite-check'
  await until(() => summary('已过期 1'), 'stale')
  assert.ok(await summary('待首检 1'))
  assert.ok(await has('.auction .badge', '结果已过期'))
  assert.ok(await has('.product.sold .badge', '已售出'))
  assert.equal(await js('document.querySelector(".product.sold .favorite-check")'), null)
  await click(first)
  await until(() => has(first, '检查中'), 'single check')
  assert.deepEqual(checks, [rows[0].id])
  assert.equal(requests.length, 1)
  assert.ok(await js(query(first) + '.disabled'))
  requests[0].resolve({ ...requests[0].item, price: 1500 })
  await until(() => has('.auction .product-price', '涨价'), 'auction price change')
  assert.ok(await has('.auction .product-price > .yuan-price', '元'))
  assert.ok(await has('.auction .increase .yuan-price', '元'))
  assert.ok(await has('.auction small .yuan-price', '元'))
  await capture('favorite-yuan')
  await click('.rate-trigger')
  await click('.rate-panel .price-selector button', '仅人民币')
  await until(() => has('.auction .product-price strong', '￥'), 'favorite CNY')
  assert.equal(await js('document.querySelector(".auction .product-copy").innerText.includes("¥")'), false)
  await click('dialog[aria-label="日元换算"] [aria-label="关闭"]')
  await capture('favorite-cny')
  await click('.rate-trigger')
  await click('.rate-panel .price-selector button', '双币显示')
  await until(() => has('.auction .product-price .yuan-price', '元'), 'favorite dual')
  await click('dialog[aria-label="日元换算"] [aria-label="关闭"]')
  assert.ok(await summary('已过期 0'))
  assert.equal(engine.snapshot().favorites[0].price, 1500)

  await click('button[title="列表视图"]')
  await click(all)
  await until(() => summary('检查中 3 · 排队 3'), 'queue')
  assert.deepEqual(checks, [rows[0].id, undefined])
  assert.ok(await js(query(all) + '.disabled'))
  assert.equal(requests.length, 4)
  assert.ok(await has(first, '优先检查'))
  await click(first)
  await until(() => checks.length === 3, 'prioritize queued favorite')
  assert.equal(checks[2], rows[0].id)
  requests[1].resolve({ ...requests[1].item, status: 'SOLD_OUT' })
  await until(() => summary('已检查 1/6'), 'progress')
  assert.equal(requests[4].item.id, rows[0].id)
  await capture('favorites')
  for (let i = 2; i <= 6; i++) {
    await until(() => requests.length > i, 'next request')
    requests[i].resolve(requests[i].item)
  }
  await until(() => summary('监控 5 件'), 'finished')
  assert.equal(await js('document.querySelectorAll(".product.sold").length'), 2)
  assert.deepEqual(requests.slice(1).map(r => r.item.id).sort(), rows.filter((_, i) => i !== 1).map(r => r.id).sort())
  await click(first)
  await until(() => requests.length === 8, 'simulated block')
  requests[7].reject(new Error('Mercari item API 429'))
  await until(() => summary('访问受限'), 'cooldown')
  assert.ok(await js(query(all) + '.disabled'))
  assert.equal(await js('document.querySelectorAll(".favorite-check:disabled").length'), 5)
  assert.ok(engine.snapshot().favoritesCooldownUntil > Date.now() + 890000)
  await capture('cooldown')
  assert.deepEqual(opened, [])
  console.log('Favorites freshness, grid/list clicks, queue, auction price, sold and cooldown passed')
}

async function login() {
  await click('.task-buttons button', '导入 / 导出')
  assert.equal(await js('document.querySelectorAll(".keyword-buttons button:disabled").length'), 2)
  await click('dialog[aria-label="导入 / 导出"] [aria-label="关闭"]')
  await click('.google-trigger')
  await capture('google-login')
  await click('.google-panel .primary')
  await until(() => has('.google-user', account.email), 'signed in')
  await until(() => has('.google-storage', '尚未授权 Google Drive'), 'partial grant')
  assert.equal(cloud.length, 0)
  assert.equal(await js('document.querySelectorAll(".google-storage input").length'), 0)
  await capture('google-partial-grant')
  await click('.google-panel button', '授权 Google Drive')
  await until(() => has('.google-storage', '跨电脑自动同步'), 'drive reauthorization')
  assert.equal(cloud.length, 0)
  await click('dialog[aria-label="Google 账号与备份"] [aria-label="关闭"]')
}

async function cloudRestore(state, store) {
  const row = { id: 'm10000000000', name: '模拟收藏', status: 'SOLD_OUT', price: 12,
    thumbnail: '', url: '', addedAt: Date.now() }
  state.favorites.push(row)
  win.webContents.send('monitor:event', { type: 'snapshot', snapshot: engine.snapshot() })
  await click('.google-trigger')
  await click('.google-storage input')
  await capture('google-backup')
  await click('.google-panel button', '确认合并并开启同步')
  assert.equal(cloud.length, 1)
  await capture('google-confirm')
  await until(() => has('.sync-status', '已同步'), 'initial Drive sync')
  await capture('google-synced')
  assert.equal(cloud.length, 2)
  const synced = cloud.find(file => file.name === 'mercari-sync-v1.json')
  const data = await modules.openBackup(account, synced.contents)
  assert.equal(JSON.parse(data.keywords).tasks.length, 45)
  assert.equal(data.favorites.length, 1)
  await click('.google-panel button', '立即同步')
  assert.equal(synced.version, '1')
  await click('.google-panel button', '关闭同步')
  await account.drive.create('mercari-backup-v2.json', synced.contents)
  state.favorites.pop()
  await click('.google-panel button', '查看旧版手动备份')
  await until(() => has('.google-files', '预览'), 'list cloud files')
  await click('.google-files button')
  await until(() => has('.keyword-preview', '收藏将新增 1 件'), 'cloud preview')
  assert.equal(state.favorites.length, 0)
  await capture('google-restore')
  await click('.keyword-preview .primary')
  await until(() => has('.keyword-result', '收藏新增 1 件'), 'restore only favorites')
  assert.equal((await store.load()).favorites[0].name, row.name)
  await click('.keyword-result .primary')
  await click('.google-user button', '切换账号')
  await until(() => js('!document.querySelector(".google-storage input").checked'), 'reset upload selection')
  assert.equal(cloud.length, 3)
  assert.ok(await has('.google-user', 'second@example.test'))
  await click('.google-user button', '退出')
  assert.equal(signedIn, false)
  assert.equal(state.subscriptions.length, 45)
  assert.equal(cloud.length, 3)
  await click('dialog[aria-label="Google 账号与备份"] [aria-label="关闭"]')
  await engine.removeFavorite(row.id)
  console.log('Mock Google sign-in, automatic encrypted sync, legacy restore and logout passed')
}

async function run() {
  const { MonitorEngine, JsonStore, SecretStore, registerKeywordIpc } = modules
  if (process.platform === 'win32') {
    const secretPath = join(profile, 'google-session.dat')
    const secrets = new SecretStore(secretPath, 'Google 登录信息')
    const marker = 'synthetic-refresh-for-offline-test'
    await secrets.set('google', marker)
    const raw = JSON.parse(fs.readFileSync(secretPath, 'utf8'))
    assert.ok(!Buffer.from(raw.google, 'base64').toString().includes(marker))
    assert.equal(await new SecretStore(secretPath).get('google'), marker)
    await secrets.delete('google')
    assert.equal(await secrets.get('google'), undefined)
    console.log('Windows safeStorage encrypted, reopened and deleted a synthetic credential')
  }
  const isolated = session.fromPartition('preview-smoke', { cache: false })
  isolated.webRequest.onBeforeRequest(({ url }, done) => {
    const cancel = !/^(file|data|blob|about):/.test(url)
    if (cancel) blocked.push(new URL(url).protocol)
    done({ cancel })
  })
  const compact = process.argv.includes('--compact')
  const options = {
    show: false, width: compact ? 940 : 1180, height: compact ? 640 : 780, useContentSize: true,
    webPreferences: {
      preload: join(root, 'out/preload/index.cjs'), offscreen: true,
      backgroundThrottling: false, session: isolated, contextIsolation: true, nodeIntegration: false
    }
  }
  const store = new JsonStore(join(profile, 'state.json'))
  const state = await store.load()
  state.settings.qqBots = [{ id: 'preserved', appId: 'test', enabled: true, targets: [], commandPanelIds: {} }]
  engine = new MonitorEngine({
    search: async () => [],
    getItem: item => new Promise((resolve, reject) => requests.push({ item, resolve, reject }))
  }, { load: async () => state, save: value => store.save(value) })
  await engine.start()
  win = new BrowserWindow(options)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  setupIpc(registerKeywordIpc)
  const other = new BrowserWindow(options)
  await other.loadURL('about:blank')
  const result = await other.webContents.executeJavaScript(
    'window.mercariPulse.exportKeywordConfig().then(() => "allowed", error => error.message)')
  assert.match(result, /请在主窗口/)
  assert.equal(fs.existsSync(exported), false)
  other.destroy()
  console.log('Secondary window rejected as expected')
  await win.loadFile(join(root, 'out/renderer/index.html'))
  await until(() => js('!!document.querySelector(\'button[title="统一管理"]\')'), 'dashboard')
  await themes(store)
  await settings(store)
  await login()
  await keywords(store)
  await cloudRestore(state, store)
  await sharedListings(state)
  await favorites(state)
  assert.equal((await store.load()).settings.qqBots[0].id, 'preserved')
  assert.deepEqual(engine.snapshot().settings.qqBots, [])
  assert.deepEqual(blocked, [])
  console.log('Preview smoke passed')
}

setTimeout(() => { console.error('Preview test timed out'); app.exit(1) }, 60000).unref()
app.whenReady().then(run).then(() => {
  engine.stop()
  app.quit()
}, async error => {
  console.error(error)
  engine?.stop()
  if (win && !win.isDestroyed()) await capture('failure').catch(() => {})
  app.exit(1)
})
