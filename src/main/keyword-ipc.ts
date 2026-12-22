import { app, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { basename } from 'node:path'
import { keywordBackupPath, keywordFileName, readKeywordFile, saveKeywordFile } from './keyword-files'
import type { MonitorEngine } from './monitor-engine'

export function registerKeywordIpc(engine: MonitorEngine, getWindow: () => BrowserWindow | null) {
  const filters = [{ name: '关键词配置', extensions: ['json'] }]
  const userData = app.getPath('userData')
  function owner(event: IpcMainInvokeEvent) {
    const window = getWindow()
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error('请在主窗口操作关键词配置')
    return window
  }

  ipcMain.handle('monitor:export-keywords', async event => {
    const { filePath, canceled } = await dialog.showSaveDialog(owner(event), {
      title: '导出本地关键词配置', defaultPath: keywordFileName(), filters
    })
    if (canceled || !filePath) return
    const { contents, count } = engine.exportKeywordConfig()
    await saveKeywordFile(filePath, contents, userData)
    return { filePath, count }
  })
  ipcMain.handle('monitor:preview-keywords', async event => {
    const { filePaths, canceled } = await dialog.showOpenDialog(owner(event), {
      title: '导入本地关键词配置', properties: ['openFile'], filters
    })
    if (canceled || !filePaths.length) return
    const path = filePaths[0]
    return engine.previewKeywordConfig(await readKeywordFile(path), basename(path), keywordBackupPath(userData))
  })
  ipcMain.handle('monitor:merge-keywords', (event, token: string, choices: number[]) => {
    owner(event)
    return engine.mergeKeywordConfig(token, choices)
  })
}
