// Run with Electron after electron-vite build. Never launch the production main entry.
const { app, BrowserWindow, ipcMain, session, utilityProcess } = require('electron')
const { buildSync } = require('esbuild')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const root = join(__dirname, '..')
const cache = join(root, 'node_modules', '.cache')
fs.mkdirSync(cache, { recursive: true })
const dir = fs.mkdtempSync(join(cache, 'qq-test-'))
app.setPath('userData', dir)
app.setPath('sessionData', dir)
app.disableHardwareAcceleration()
let win, engine, service
const js = code => win.webContents.executeJavaScript(code)
async function until(code) {
  for (let i = 0; i < 100; i++) {
    if (await js(code)) return
    await delay(40)
  }
  throw Error('Timed out waiting for ' + code)
}
async function click(text, selector = 'button') {
  const elem = '[...document.querySelectorAll(' + JSON.stringify(selector) + ')].find(b => b.innerText.trim() === ' + JSON.stringify(text) + ' && !b.disabled)'
  await until('!!' + elem)
  await js(elem + '.click()')
  await delay(75)
}

async function packagedWorker() {
  const asar = await import('@electron/asar')
  const main = fs.readFileSync(join(root, 'out/main/index.js'), 'utf8')
  const worker = main.match(/"\.\/(qq-worker-[^"]+\.js)"/)?.[1]
  assert.ok(worker && !main.includes('@tencent-connect/qqbot-nodejs'))
  const folder = join(dir, 'package')
  const output = join(folder, 'out/main')
  fs.mkdirSync(output, { recursive: true })
  fs.copyFileSync(join(root, 'package.json'), join(folder, 'package.json'))
  for (const name of ['@tencent-connect/qqbot-nodejs', 'ws']) {
    assert.ok(!require('../package-lock.json').packages['node_modules/' + name].dev)
    fs.cpSync(join(root, 'node_modules', name), join(folder, 'node_modules', name), { recursive: true })
  }
  const built = fs.readFileSync(join(root, 'out/main', worker), 'utf8')
  fs.writeFileSync(join(output, worker), built)
  // Remove the SDK import from the mock entry entirely. Only this entry receives a start command.
  const mock = built.replace('from "@tencent-connect/qqbot-nodejs"', 'from "./mock.js"')
  assert.ok(!mock.includes('@tencent-connect'))
  fs.writeFileSync(join(output, 'mock-worker.js'), mock)
  fs.writeFileSync(join(output, 'mock.js'), `
    import { EventEmitter } from 'node:events'
    export class QQBot extends EventEmitter {
      async start() {
        this.emit('ready')
        this.emit('message', {}, { messageId: 'm', content: '/bind 离屏群',
          replyTarget: { scope: 'group', targetId: 'fake-group' } })
      }
      stop() {}
      async sendText(target) { if (target.targetId !== 'fake-group') throw Error() }
      api = { post: async () => ({panel_id:'mock-id'}), put: async () => ({}) }
    }
  `)
  const archive = join(dir, 'app.asar')
  process.noAsar = true
  try { await asar.createPackage(folder, archive) } finally { process.noAsar = false }
  const real = utilityProcess.fork(join(archive, 'out/main', worker))
  const [event] = await Promise.race([once(real, 'message'), once(real, 'exit')])
  real.kill()
  assert.equal(event.type, 'loaded')
  console.log('Packaged QQ SDK loaded without credentials or network startup')
  return join(archive, 'out/main/mock-worker.js')
}

async function run() {
  const mockPath = await packagedWorker()
  const mod = { exports: {} }
  const { outputFiles } = buildSync({
    stdin: { resolveDir: root, contents: `
      export { MonitorEngine } from './src/main/monitor-engine'
      export { JsonStore } from './src/main/store'
      export { SecretStore } from './src/main/secret-store'
      export { registerQQ } from './src/main/qq-ipc'
    ` },
    platform: 'node', bundle: true, format: 'cjs', external: ['electron', '*?modulePath'], write: false
  })
  new Function('module', 'require', outputFiles[0].text)(mod, name => name.endsWith('?modulePath') ? mockPath : require(name))
  const { MonitorEngine, JsonStore, SecretStore, registerQQ } = mod.exports
  const stateFile = join(dir, 'state.json')
  const secretFile = join(dir, 'qqbot-secret.dat')
  const store = new JsonStore(stateFile)
  fs.writeFileSync(stateFile, JSON.stringify({ settings: { qqBotEnabled: true, qqBotAppId: '123456', qqBotTargets: [] } }))
  const secrets = new SecretStore(secretFile)
  engine = new MonitorEngine({ search: async () => [] }, store)
  await engine.start()
  const isolated = session.fromPartition('qq-offscreen')
  isolated.webRequest.onBeforeRequest((details, done) => done({ cancel: /^https?:/.test(details.url) }))
  const options = { show: false, width: 940, height: 640, useContentSize: true,
    webPreferences: { session: isolated, offscreen: true, contextIsolation: true, sandbox: true,
      backgroundThrottling: false, preload: join(root, 'out/preload/index.cjs') } }
  win = new BrowserWindow(options)
  const send = event => win.webContents.send('monitor:event', event)
  engine.on('snapshot', snapshot => send({ type: 'snapshot', snapshot }))
  service = registerQQ(engine, secrets, () => win, () => send({ type: 'qq-config' }))
  ipcMain.handle('monitor:snapshot', () => engine.snapshot())
  ipcMain.handle('app:get-version', () => 'test')
  ipcMain.handle('bark:get-config', () => null)
  ipcMain.handle('network:route', () => 'system')
  ipcMain.handle('exchange:read', () => ({}))
  ipcMain.handle('google:status', () => ({ revision: 0 }))
  ipcMain.handle('app:update', () => ({ phase: 'idle' }))
  await win.loadFile(join(root, 'out/renderer/index.html'))
  await until('!!document.querySelector("nav")')
  const visible = 'document.querySelector("nav").innerText.includes("QQ")'
  assert.equal(await js(visible), false)
  assert.deepEqual(await js('window.qqBots.config()'), { bots: [] })
  async function toggle() {
    await click('偏好设置', 'nav button')
    await click('个性配置', '.preferences-tabs button')
    await js('document.querySelector(\'input[aria-label="QQ 机器人"]\').click()')
  }
  await toggle()
  await click('QQ 机器人', 'nav button')
  await until('!!document.querySelector(".qq-credentials")')
  assert.equal((await service.config()).bots[0].enabled, false)
  const other = new BrowserWindow(options)
  await other.loadURL('about:blank')
  for (const call of ['config()', 'toggle(false)', 'test("legacy-default")', 'panels("legacy-default")',
    'edit({kind:"account", appId:"987"})']) {
    const result = await other.webContents.executeJavaScript('window.qqBots.' + call + '.catch(e => e.message)')
    assert.match(result, /请在主窗口/)
  }
  other.destroy()
  await js('document.querySelector("[name=secret]").value = "test-only-encrypted-key"')
  await click('保存账号')
  await click('启用账号')
  assert.equal((await service.config()).bots[0].enabled, false)
  await click('确认', 'dialog button')
  await until('document.querySelector(".qq-target")?.innerText.includes("离屏群")')
  assert.equal(await js('document.querySelector(".qq-page").scrollWidth <= document.querySelector("main").clientWidth'), true)
  const screenshot = await win.webContents.capturePage()
  fs.writeFileSync(join(dir, 'qq.png'), screenshot.toPNG())
  console.log('Screenshot', join(dir, 'qq.png'))
  assert.deepEqual(await service.test('legacy-default'), { delivered: 1, failed: 0 })
  assert.equal((await service.panels('legacy-default')).created, 1)
  assert.equal((await service.panels('legacy-default')).updated, 1)
  await click('停用账号')
  await click('保存账号')
  assert.equal(await secrets.get('legacy-default'), 'test-only-encrypted-key')
  for (const path of [stateFile, secretFile]) assert.ok(!fs.readFileSync(path, 'utf8').includes('test-only-encrypted-key'))
  await click('启用账号')
  await click('确认', 'dialog button')
  await until('document.querySelector(".qq-online")?.innerText === "已连接"')
  await toggle()
  await until('!' + visible)
  assert.deepEqual(await js('window.qqBots.config()'), { bots: [] })
  const saved = (await store.load()).settings
  assert.equal(saved.qqFeatureEnabled, false)
  assert.equal(saved.qqBots[0].enabled, false)
  assert.equal(saved.qqBots[0].targets.length, 1)
  assert.deepEqual(engine.snapshot().settings.qqBots, [])
  console.log('QQ offscreen and mock ASAR smoke passed')
}

setTimeout(() => app.exit(1), 40000).unref()
app.whenReady().then(run).then(() => {
  service.stop()
  engine.stop()
  app.quit()
}, error => {
  console.error(error)
  service?.stop()
  engine?.stop()
  app.exit(1)
})
