import { app, dialog, ipcMain, type BrowserWindow } from 'electron'
import updater from 'electron-updater'
import { ManualUpdate, type UpdateClient } from './app-update'

function installedClient(): UpdateClient | undefined {
  if (!app.isPackaged || process.platform !== 'win32' || process.env.PORTABLE_EXECUTABLE_FILE) return
  return updater.autoUpdater
}

export function registerUpdateIpc(getWindow: () => BrowserWindow | null, save: () => Promise<void>, client = installedClient()) {
  const updates = new ManualUpdate(client, state => {
    const window = getWindow()
    if (window && !window.isDestroyed()) window.webContents.send('app:update-state', state)
  }, async version => {
    const window = getWindow()
    if (!window || window.isDestroyed()) return false
    const { response } = await dialog.showMessageBox(window, {
      type: 'question', title: '软件更新', message: `现在安装 v${version} 吗？`,
      detail: '应用将退出并启动安装程序，监控会暂时中断。安装完成后重新启动，保留本机设置和历史记录。',
      buttons: ['安装并重启', '稍后再说'], defaultId: 1, cancelId: 1, noLink: true
    })
    return response === 0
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
