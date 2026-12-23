import { app, ipcMain, type BrowserWindow } from 'electron'
import { dirname } from 'node:path'
import updater from 'electron-updater'
import { ManualUpdate, type UpdateClient } from './app-update'

function installedClient(): UpdateClient | undefined {
  if (!app.isPackaged || process.platform !== 'win32' || process.env.PORTABLE_EXECUTABLE_FILE) return
  return new updater.NsisUpdater()
}

export function registerUpdateIpc(getWindow: () => BrowserWindow | null, save: () => Promise<void>, client = installedClient()) {
  // Use only the running executable's directory, never a renderer-supplied path.
  if (client) client.installDirectory = dirname(app.getPath('exe'))
  const updates = new ManualUpdate(client, state => {
    const window = getWindow()
    if (window && !window.isDestroyed()) window.webContents.send('app:update-state', state)
  }, save)

  ipcMain.handle('app:update', (event, action: unknown) => {
    const window = getWindow()
    if (!window || window.isDestroyed() || event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame) throw new Error('请在主窗口操作软件更新')
    if (action === 'status') return updates.snapshot()
    if (action !== 'check' && action !== 'download' && action !== 'install') throw new Error('未知的更新操作')
    return updates.run(action)
  })
}
