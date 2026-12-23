/// <reference types="electron-vite/node" />
import { ipcMain, utilityProcess, type BrowserWindow } from 'electron'
import type { MonitorEngine } from './monitor-engine'
import type { SecretStore } from './secret-store'
import type { QQEdit } from '../shared/types'
import { QQService } from './qq-service'
import workerPath from './qq-worker?modulePath'

export function registerQQ(engine: MonitorEngine, secrets: SecretStore, owner: () => BrowserWindow | null, changed: () => void) {
  const service = new QQService(engine, secrets,
    () => utilityProcess.fork(workerPath, [], { stdio: 'ignore', serviceName: 'Mercari Pulse QQ' }), changed)
  function handle<T extends unknown[]>(channel: string, run: (...args: T) => Promise<unknown>) {
    ipcMain.handle(channel, (event, ...args: T) => {
      const window = owner()
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
        throw new Error('请在主窗口操作 QQ 机器人')
      return run(...args)
    })
  }
  handle('qq:toggle', (enabled: boolean) => service.toggle(enabled))
  handle('qq:config', () => service.config())
  handle('qq:edit', (edit: QQEdit) => service.edit(edit))
  handle('qq:test', (id: string) => service.test(id))
  handle('qq:panels', (id: string) => service.panels(id))
  service.start()
  return service
}
