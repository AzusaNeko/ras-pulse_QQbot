// Run after npm run dist. Exercise the packaged renderer, preload and updater
// with an isolated profile, simulated GitHub feed and a real loopback download.
const { app, BrowserWindow, dialog, ipcMain } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { dirname, join } = require('node:path')
const { createServer } = require('node:http')
const { setTimeout: delay } = require('node:timers/promises')
const { buildSync } = require('esbuild')

const root = join(__dirname, '..')
const release = process.env.MERCARI_TEST_RELEASE_DIR || join(root, 'release')
const resources = join(release, 'win-unpacked', 'resources')
const asar = join(resources, 'app.asar')
const cache = process.env.MERCARI_UPDATE_TEST_DIR || join(root, 'node_modules', '.cache')
fs.mkdirSync(cache, { recursive: true })
const profile = fs.mkdtempSync(join(cache, 'update-test-'))
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.disableHardwareAcceleration()
console.log('Artifacts:', profile)
const live = process.argv.includes('--live-check')
const target = require(join(asar, 'package.json')).version
const current = live ? target : '5.0.3'
const filename = 'Mercari-Pulse-' + target + '-Setup.exe'
const file = join(release, filename)
const yaml = fs.readFileSync(join(release, 'latest.yml'), 'utf8')
let win, server, requests = 0, downloads = 0, installs = 0, prompts = 0, saves = 0
let releaseDownload
const downloadGate = new Promise(resolve => { releaseDownload = resolve })

async function simulate(client) {
  const base = '/AzusaNeko/ras-pulse_QQbot/releases'
  const tag = 'v' + target
  const atom = '<feed><entry><title>' + tag + '</title><link href="https://github.com' + base +
    '/tag/' + tag + '"/><content>&lt;p&gt;安装后可直接登录 Google 账号。&lt;/p&gt;</content></entry></feed>'
  const executor = client.httpExecutor
  executor.request = async options => {
    requests++
    assert.equal(options.hostname, 'github.com')
    if (options.path === base + '.atom') return atom
    if (options.path === base + '/latest') return JSON.stringify({ tag_name: target.includes('-') ? 'v0.4.86' : tag })
    if (options.path === base + '/download/v0.4.86/latest.yml') throw Object.assign(new Error(), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' })
    if (options.path === base + '/download/' + tag + '/preview.yml') throw new Error('use latest.yml')
    assert.equal(options.path, base + '/download/' + tag + '/latest.yml')
    return yaml
  }
  server = createServer((req, res) => {
    if (req.url !== '/' + filename) return res.writeHead(404).end()
    const size = fs.statSync(file).size
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size })
    fs.createReadStream(file).pipe(res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const download = executor.download.bind(executor)
  executor.download = async (url, destination, options) => {
    downloads++
    assert.equal(url.href, 'https://github.com' + base + '/download/' + tag + '/' + filename)
    assert.ok(destination.startsWith(profile))
    await downloadGate
    return download(new URL('http://127.0.0.1:' + server.address().port + '/' + filename), destination, options)
  }
  client.disableDifferentialDownload = true
}

const js = expression => win.webContents.executeJavaScript(expression)
async function waitFor(test, description) {
  const until = Date.now() + 20000
  while (Date.now() < until) {
    if (await test()) return
    await delay(50)
  }
  throw Error('Timeout: ' + description + ' ' + await js('document.body.innerText.slice(-500)'))
}
const contains = text => js('document.body.innerText.includes(' + JSON.stringify(text) + ')')
async function click(text) {
  await waitFor(() => js(`(() => {
    const button = [...document.querySelectorAll('button')].find(b => b.offsetWidth && !b.disabled && b.innerText.trim() === ${JSON.stringify(text)})
    if (!button) return false
    button.click()
    return true
  })()`), text)
}
async function capture(name) {
  await delay(120)
  fs.writeFileSync(join(profile, name + '.png'), (await win.webContents.capturePage()).toPNG())
}

async function run() {
  const { NsisUpdater } = require(join(asar, 'node_modules/electron-updater'))
  app.getVersion = () => current
  const client = new NsisUpdater()
  client.forceDevUpdateConfig = true
  client.updateConfigPath = join(resources, 'app-update.yml')
  Object.defineProperty(client.app, 'baseCachePath', { value: profile })
  // Exercise the real NSIS argument builder. Never launch the installer or quit the test runner.
  let command, args, quits = 0
  client.spawnLog = async (exe, options) => {
    installs++
    command = exe
    args = options
    return true
  }
  client.app.quit = () => { quits++ }
  client.logger = null
  client.on('error', error => console.log('Updater event:', error.code || error.message.split('\n')[0].slice(0, 160)))
  if (!live) await simulate(client)
  const { outputFiles } = buildSync({
    entryPoints: [join(root, 'src/main/update-ipc.ts')], bundle: true, platform: 'node',
    format: 'cjs', external: ['electron', 'electron-updater'], write: false
  })
  const mod = { exports: {} }
  new Function('require', 'module', outputFiles[0].text)(require, mod)
  mod.exports.registerUpdateIpc(() => win, async () => { saves++ }, client, profile)
  dialog.showMessageBox = async () => { prompts++; return { response: 1 } }
  ipcMain.handle('monitor:snapshot', () => ({
    subscriptions: [], initialSyncingSubscriptionIds: [], recentItems: [], globalRecentItems: [], favorites: [],
    settings: { theme: 'porcelain', network: { mode: 'system' }, defaultIntervalMs: 1000,
      maxFastSubscriptions: 1, maxUltraFastSubscriptions: 1, qqBots: [], subscriptionVisibleCount: 5 }
  }))
  ipcMain.handle('app:get-version', () => app.getVersion())
  ipcMain.handle('google:status', () => ({ revision: 0 }))
  ipcMain.handle('network:route', () => 'system')
  ipcMain.handle('exchange:read', () => ({ failed: true }))
  for (const name of ['bark:get-config']) ipcMain.handle(name, () => null)
  const compact = process.argv.includes('--compact')
  const options = { show: false, width: compact ? 940 : 1180, height: compact ? 640 : 780, useContentSize: true, webPreferences: {
    preload: join(asar, 'out/preload/index.cjs'), sandbox: true, offscreen: true, backgroundThrottling: false
  } }
  win = new BrowserWindow(options)
  const other = new BrowserWindow(options)
  await other.loadURL('about:blank')
  const denied = await other.webContents.executeJavaScript('window.mercariPulse.runUpdate("install").then(() => "allowed", e => e.message)')
  assert.match(denied, /请在主窗口/)
  other.destroy()
  await win.loadFile(join(asar, 'out/renderer/index.html'))
  const opened = () => js('!!document.querySelector(\'dialog[aria-label="软件更新"][open]\')')
  await waitFor(() => contains('检查更新'), 'top right button')
  assert.ok(await js(`(() => {
    const b = document.querySelector('.topbar .utilities .update-trigger')
    const r = b.getBoundingClientRect()
    return r.left > innerWidth * 0.6 && r.top < 64 && r.right <= innerWidth &&
      b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
  })()`))
  assert.equal(await opened(), false)
  assert.equal(requests, 0)
  assert.equal(client.autoDownload, false)
  assert.equal(client.autoInstallOnAppQuit, false)
  await capture('idle')
  await click('检查更新')
  await waitFor(opened, 'update popup')
  if (live) {
    await waitFor(() => js('window.mercariPulse.getUpdateState().then(s => !["idle","checking"].includes(s.phase))'), 'live check')
    console.log('GitHub check only', await js('window.mercariPulse.getUpdateState()'))
    await capture('live')
    return
  }
  await waitFor(() => contains('安装后可直接登录 Google 账号'), 'release notes')
  assert.ok(await js('document.documentElement.scrollWidth <= innerWidth && document.querySelector(".software-update").scrollWidth <= document.querySelector(".software-update").clientWidth'))
  const offer = await js('window.mercariPulse.getUpdateState()')
  assert.equal(offer.version, target)
  assert.equal(offer.phase, 'available')
  if (!target.includes('-')) assert.equal(client.allowPrerelease, false)
  assert.equal(downloads, 0)
  await capture('available')
  const checks = requests
  await click('稍后再说')
  await waitFor(async () => !await opened(), 'deferred')
  await click('我的收藏')
  await click('查看更新')
  await waitFor(opened, 'resume')
  assert.equal(requests, checks)
  assert.equal(downloads, 0)
  await click('下载更新')
  await click('后台下载')
  await waitFor(async () => !await opened(), 'download in background')
  await click('监控面板')
  await click('下载中')
  await waitFor(opened, 'download progress popup')
  assert.ok(await js('!!document.querySelector("dialog progress")'))
  releaseDownload()
  await waitFor(() => contains('安装并重启'), 'verified installer')
  assert.equal(downloads, 1)
  assert.equal(installs, 0)
  assert.equal(fs.statSync(client.installerPath).size, fs.statSync(file).size)
  await click('稍后再说')
  await click('偏好设置')
  await click('安装更新')
  await waitFor(opened, 'ready popup')
  assert.equal(requests, checks)
  assert.equal(installs, 0)
  assert.equal(saves, 0)
  await capture('ready')
  await click('安装并重启')
  await waitFor(() => installs === 1 && quits === 1, 'intercepted silent installer and quit')
  assert.equal(prompts, 0)
  assert.equal(saves, 1)
  assert.equal(command, client.installerPath)
  assert.deepEqual(args, ['--updated', '/S', '--force-run', '/D=' + dirname(app.getPath('exe'))])
  console.log('Passed: manual download and silent in-place restart', { current, target, requests, downloads, prompts, saves, installs, quits, args })

  // Keep the real updater receipt and download, but simulate NSIS copying
  // the installer into a private cache. Never touch the installed application.
  const pending = dirname(client.installerPath)
  const cacheDir = join(profile, 'mercari-pulse-updater')
  assert.equal(pending, join(cacheDir, 'pending'))
  const receipt = join(pending, 'update-info.json')
  const base = join(cacheDir, 'installer.exe')
  const map = join(cacheDir, 'current.blockmap')
  const extraMap = join(pending, 'current.blockmap')
  fs.copyFileSync(client.installerPath, base)
  fs.copyFileSync(file + '.blockmap', map)
  fs.copyFileSync(map, extraMap)
  const bytes = path => fs.statSync(path).size
  const freed = bytes(client.installerPath) + bytes(receipt) + bytes(extraMap)
  function restart(version) {
    ipcMain.removeHandler('app:update')
    app.getVersion = () => version
    const next = new NsisUpdater()
    Object.defineProperty(next.app, 'baseCachePath', { value: profile })
    mod.exports.registerUpdateIpc(() => win, async () => { throw Error('unexpected save') }, next, profile)
    return win.loadFile(join(asar, 'out/renderer/index.html'))
  }
  await restart(current)
  await waitFor(() => contains('检查更新'), 'old version loaded')
  assert.ok(fs.existsSync(receipt) && fs.existsSync(client.installerPath))
  await restart(target)
  await waitFor(() => contains('检查更新'), 'updated version loaded')
  await waitFor(() => !fs.existsSync(receipt), 'post-update cleanup')
  assert.ok(!fs.existsSync(client.installerPath) && !fs.existsSync(extraMap))
  assert.equal(bytes(base), bytes(file))
  assert.deepEqual(fs.readFileSync(map), fs.readFileSync(file + '.blockmap'))
  assert.equal(requests, checks)
  console.log('Passed: old version retained download, new version removed pending duplicates and retained incremental base', { freed })
}

setTimeout(() => { console.error('Update smoke timed out'); app.exit(1) }, 90000).unref()
app.whenReady().then(run).then(() => { server?.close(); app.quit() }, async error => {
  console.error(error)
  if (win && !win.isDestroyed()) await capture('failure').catch(() => {})
  app.exit(1)
})
