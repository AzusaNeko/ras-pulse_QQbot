import { app, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { basename } from 'node:path'
import type { Connection } from './google-backup'
import { encryptBackup, openBackup } from './google-backup'
import { backupName, maxEnvelopeBytes } from './google-drive'
import { GoogleSync } from './google-sync'
import { keywordBackupPath, keywordFileName, readKeywordFile, saveKeywordFile } from './keyword-files'
import type { MonitorEngine } from './monitor-engine'

interface Accounts {
  status(): Promise<{ email?: string; driveGranted?: boolean }>
  login(): Promise<{ email: string; driveGranted?: boolean }>
  logout(): Promise<void>
  cancel(): void
  connect(): Promise<Connection>
  syncIdentity?(): Promise<string | undefined>
}

export function registerKeywordIpc(engine: MonitorEngine, getWindow: () => BrowserWindow | null, google: Accounts) {
  const filters = [{ name: '账号加密配置', extensions: ['json'] }]
  const userData = app.getPath('userData')
  const sync = new GoogleSync(engine, google)
  let revision = 0
  let busy = false
  let pending: { token: string; sub: string; text: string } | undefined

  function owner(event: IpcMainInvokeEvent) {
    const window = getWindow()
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error('请在主窗口操作关键词配置')
    return window
  }

  // Never queue a write behind a login or allow an account change during I/O.
  function handle<T extends unknown[]>(channel: string, run: (win: BrowserWindow, ...args: T) => Promise<unknown>) {
    ipcMain.handle(channel, async (event, ...args: T) => {
      const win = owner(event)
      if (busy) throw new Error('其他账号或备份操作正在进行，请稍后重试。')
      busy = true
      try {
        await sync.suspend()
        return await run(win, ...args)
      } finally { busy = false; sync.resume() }
    })
  }

  function checkRevision(expected: number) {
    if (expected !== revision) throw new Error('账号已切换，请重新打开 Google 账号。')
  }

  async function preview(account: Connection, text: string, label: string) {
    pending = undefined
    const data = await openBackup(account, text)
    const result = await engine.previewKeywordConfig(data.keywords, label + ' · ' + account.email,
      keywordBackupPath(userData), data.favorites)
    pending = { token: result.token, sub: account.sub, text }
    return result
  }

  ipcMain.handle('google:cancel', event => { owner(event); google.cancel() })
  ipcMain.handle('google:status', async event => {
    owner(event)
    const current = revision
    const { email, driveGranted } = await google.status()
    return { email, driveGranted, revision: current, sync: sync.status() }
  })
  handle('google:login', async () => {
    pending = undefined
    const { email, driveGranted } = await google.login()
    revision++
    if (engine.syncCheckpoint) await sync.configure(false, false)
    return { email, driveGranted, revision, sync: sync.status() }
  })
  handle('google:logout', async () => {
    pending = undefined
    if (engine.syncCheckpoint) await sync.configure(false, false)
    await google.logout()
    return { revision: ++revision }
  })
  handle('google:configure-sync', async (_, expected: number, enabled: boolean, includeFavorites: boolean) => {
    checkRevision(expected)
    if (typeof includeFavorites !== 'boolean' || typeof enabled !== 'boolean') throw new Error('同步设置无效。')
    await sync.configure(enabled, includeFavorites)
    return sync.status()
  })
  ipcMain.handle('google:sync', async (event, expected: number, now: boolean) => {
    owner(event)
    checkRevision(expected)
    if (now === true) {
      if (busy) throw new Error('其他账号操作正在进行，请稍后重试。')
      await sync.run()
      checkRevision(expected)
    }
    return sync.status()
  })
  handle('google:list', async (_, expected: number) => {
    checkRevision(expected)
    return (await google.connect()).drive.list(backupName)
  })
  handle('google:preview', async (_, expected: number, id: string) => {
    checkRevision(expected)
    const account = await google.connect()
    const file = (await account.drive.list(backupName)).find(file => file.id === id)
    if (!file) throw new Error('当前账号没有该备份，请刷新列表。')
    const text = await account.drive.download(id, maxEnvelopeBytes)
    return preview(account, text, 'Drive · ' + new Date(file.createdTime).toLocaleString())
  })
  handle('monitor:export-keywords', async win => {
    const { filePath, canceled } = await dialog.showSaveDialog(win, {
      title: '导出账号加密配置', defaultPath: keywordFileName(), filters
    })
    if (canceled || !filePath) return
    const account = await google.connect()
    const { contents, count } = engine.exportKeywordConfig()
    const text = await encryptBackup(account, { keywords: contents })
    await saveKeywordFile(filePath, text, userData)
    return { filePath, count }
  })
  handle('monitor:preview-keywords', async win => {
    const { filePaths, canceled } = await dialog.showOpenDialog(win, {
      title: '导入账号加密配置', properties: ['openFile'], filters
    })
    if (canceled || !filePaths.length) return
    const path = filePaths[0]
    return preview(await google.connect(), await readKeywordFile(path), basename(path))
  })
  handle('monitor:merge-keywords', async (_, token: string, choices: number[]) => {
    if (!pending || token !== pending.token) throw new Error('预览已过期，请重新选择备份。')
    const { sub, text } = pending
    pending = undefined
    const account = await google.connect()
    if (account.sub !== sub) throw new Error('账号已切换，请重新预览。')
    // Re-fetch the original key and authenticate the exact preview again.
    const { cipher } = await openBackup(account, text)
    return engine.mergeKeywordConfig(token, choices, cipher)
  })
  return () => sync.stop()
}
