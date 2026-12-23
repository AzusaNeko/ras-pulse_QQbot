import { app, ipcMain, type BrowserWindow } from 'electron'
import { dirname } from 'node:path'
import updater from 'electron-updater'
import { ManualUpdate, type UpdateClient } from './app-update'
import { cleanInstalledUpdate } from './update-cache'

function installedClient(): UpdateClient | undefined {
  if (!app.isPackaged || process.platform !== 'win32' || process.env.PORTABLE_EXECUTABLE_FILE) return
  return new updater.NsisUpdater()
}

export function registerUpdateIpc(getWindow: () => BrowserWindow | null, save: () => Promise<void>, client = installedClient(),
  cacheBase = app.isPackaged ? process.env.LOCALAPPDATA : undefined) {
  // Use only the running executable's directory, never a renderer-supplied path.
  if (client) client.installDirectory = dirname(app.getPath('exe'))
  const updates = new ManualUpdate(client, state => {
    const window = getWindow()
    if (window && !window.isDestroyed()) window.webContents.send('app:update-state', state)
  }, save)

  let cleanup: Promise<number> | undefined
  ipcMain.handle('app:update', async (event, action: unknown) => {
    const window = getWindow()
    if (!window || window.isDestroyed() || event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame) throw new Error('请在主窗口操作软件更新')
    if (action === 'status') {
      // The toolbar mounts after the main window has loaded its initial snapshot.
      // Never block first paint, and don't run again when the UI reloads.
      if (client && cacheBase && updates.snapshot().phase === 'idle') {
        cleanup ??= cleanInstalledUpdate(cacheBase, app.getVersion())
      }
      return updates.snapshot()
    }
    if (action !== 'check' && action !== 'download' && action !== 'install') throw new Error('未知的更新操作')
    // A check does not change pending files. A download does.
    if (action === 'download' && cleanup) {
      const offer = updates.snapshot()
      if (offer.phase !== 'available') return
      await cleanup
      if (updates.snapshot() !== offer) return
    }
    return updates.run(action)
  })
}
