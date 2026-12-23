import { contextBridge, ipcRenderer } from 'electron'
import type { AppUpdateState, UpdateAction } from '../shared/app-update'
import type { NetworkSettings } from '../shared/network'
import type { PreferencePatch, BulkSubscriptionPatch, MercariItem, MonitorEvent, NewSubscription, SaveBarkConfigInput, Subscription } from '../shared/types'

contextBridge.exposeInMainWorld('qqBots', {
  toggle: enabled => ipcRenderer.invoke('qq:toggle', enabled),
  config: () => ipcRenderer.invoke('qq:config'),
  edit: edit => ipcRenderer.invoke('qq:edit', edit),
  test: id => ipcRenderer.invoke('qq:test', id),
  panels: id => ipcRenderer.invoke('qq:panels', id)
} satisfies import('../shared/types').QQApi)

contextBridge.exposeInMainWorld('mercariPulse', {
  getAppVersion: () => ipcRenderer.invoke('app:get-version'),
  getExchangeRate: (manual = false) => ipcRenderer.invoke('exchange:read', manual),
  getUpdateState: () => ipcRenderer.invoke('app:update', 'status'),
  runUpdate: (action: UpdateAction) => ipcRenderer.invoke('app:update', action),
  onUpdateState: (listener: (state: AppUpdateState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: AppUpdateState) => listener(state)
    ipcRenderer.on('app:update-state', handler)
    return () => ipcRenderer.removeListener('app:update-state', handler)
  },
  getSnapshot: () => ipcRenderer.invoke('monitor:snapshot'),
  googleStatus: () => ipcRenderer.invoke('google:status'),
  googleLogin: () => ipcRenderer.invoke('google:login'),
  cancelGoogleLogin: () => ipcRenderer.invoke('google:cancel'),
  googleLogout: () => ipcRenderer.invoke('google:logout'),
  configureSync: (revision: number, enabled: boolean, favorites: boolean) =>
    ipcRenderer.invoke('google:configure-sync', revision, enabled, favorites),
  syncStatus: (revision: number, now = false) => ipcRenderer.invoke('google:sync', revision, now),
  listBackups: (revision: number) => ipcRenderer.invoke('google:list', revision),
  previewBackup: (revision: number, id: string) => ipcRenderer.invoke('google:preview', revision, id),
  exportKeywordConfig: () => ipcRenderer.invoke('monitor:export-keywords'),
  previewKeywordConfig: () => ipcRenderer.invoke('monitor:preview-keywords'),
  mergeKeywordConfig: (token: string, choices: number[]) => ipcRenderer.invoke('monitor:merge-keywords', token, choices),
  addSubscription: (input: NewSubscription) => ipcRenderer.invoke('monitor:add', input),
  updateSubscription: (id: string, patch: Partial<Subscription>) => ipcRenderer.invoke('monitor:update', id, patch),
  reorderSubscriptions: (ids: string[]) => ipcRenderer.invoke('monitor:reorder', ids),
  updateAllSubscriptions: (patch: BulkSubscriptionPatch) => ipcRenderer.invoke('monitor:update-all', patch),
  removeSubscription: (id: string, removeRelatedItems: boolean) => ipcRenderer.invoke('monitor:remove', id, removeRelatedItems),
  dismissRecentItem: (subscriptionId: string | null, itemId: string) => ipcRenderer.invoke('monitor:dismiss-item', subscriptionId, itemId),
  addFavorite: (item: MercariItem) => ipcRenderer.invoke('favorites:add', item),
  addFavoriteByReference: (value: string) => ipcRenderer.invoke('favorites:add-by-reference', value),
  removeFavorite: (itemId: string) => ipcRenderer.invoke('favorites:remove', itemId),
  checkFavorites: (itemId?: string) => ipcRenderer.invoke('favorites:check', itemId),
  updateSettings: (patch: PreferencePatch) => ipcRenderer.invoke('settings:update', patch),
  getNetworkRoute: () => ipcRenderer.invoke('network:route'),
  saveNetwork: (input: NetworkSettings) => ipcRenderer.invoke('network:save', input),
  testNetwork: (input: NetworkSettings) => ipcRenderer.invoke('network:test', input),
  checkNow: (id: string) => ipcRenderer.invoke('monitor:check-now', id),
  resyncInitialResults: (id: string) => ipcRenderer.invoke('monitor:resync-initial', id),
  checkAllNow: () => ipcRenderer.invoke('monitor:check-all-now'),
  testNotification: () => ipcRenderer.invoke('notifications:test'),
  getBarkConfig: () => ipcRenderer.invoke('bark:get-config'),
  saveBarkConfig: (input: SaveBarkConfigInput) => ipcRenderer.invoke('bark:save-config', input),
  removeBarkDevice: (deviceId: string) => ipcRenderer.invoke('bark:remove-device', deviceId),
  testBarkDevice: (deviceId: string) => ipcRenderer.invoke('bark:test-device', deviceId),
  openExternal: (url: string) => ipcRenderer.invoke('shell:open-external', url),
  onMonitorEvent: (listener: (event: MonitorEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: MonitorEvent): void => listener(value)
    ipcRenderer.on('monitor:event', handler)
    return () => ipcRenderer.removeListener('monitor:event', handler)
  }
})
