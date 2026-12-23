import type { GoogleSyncStatus } from '../shared/keyword-config'
import { encryptBackup, openBackup, type Connection } from './google-backup'
import { ConcurrentChange, maxEnvelopeBytes, syncName, type DriveFile } from './google-drive'
import type { MonitorEngine } from './monitor-engine'
import { digest, reconcile } from './sync-config'

const poll = 30_000
const debounce = 1_500
const unavailable = '无法读取同步配置，请检查 Google 授权或稍后重试。'

function canonical(files: DriveFile[]) {
  return files.sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]
}

type SyncAccount = {
  connect(): Promise<Connection>
  syncIdentity?(): Promise<string | undefined>
}

export class GoogleSync {
  private timer?: NodeJS.Timeout
  private running?: Promise<void>
  private stopped = false
  private suspended = false
  private dirty = false
  private failures = 0
  private cache?: { account: Connection; until: number }
  private phase: GoogleSyncStatus['phase'] = 'pending'
  private lastSync?: number
  private error?: string
  private conflicts?: number

  constructor(private readonly engine: MonitorEngine, private readonly google: SyncAccount) {
    engine.on('configChanged', this.changed)
    this.schedule(1000)
  }

  status(): GoogleSyncStatus {
    const cp = this.engine.syncCheckpoint
    if (!cp) return { enabled: false, include: false, phase: 'off' }
    return { enabled: true, include: cp.include, phase: this.phase, error: this.error,
      lastSync: this.lastSync ?? cp.checkedAt, paused: cp.paused, conflicts: this.conflicts }
  }

  private readonly changed = () => {
    if (!this.engine.syncCheckpoint) return
    this.dirty = true
    if (!this.running) {
      this.phase = 'pending'
      this.schedule(debounce)
    }
  }

  private schedule(ms: number) {
    clearTimeout(this.timer)
    if (this.stopped || this.suspended || !this.engine.syncCheckpoint) return
    this.timer = setTimeout(() => { void this.run() }, ms).unref()
  }

  // An account switch waits for the current transaction and prevents new work.
  async suspend() {
    this.suspended = true
    clearTimeout(this.timer)
    await this.running
  }

  resume() {
    this.suspended = false
    this.schedule(this.dirty || this.phase === 'pending' ? debounce : poll)
  }

  stop() {
    this.stopped = true
    clearTimeout(this.timer)
    this.engine.off('configChanged', this.changed)
    this.cache = undefined
  }

  async configure(enabled: boolean, include: boolean) {
    this.cache = undefined
    const sub = enabled ? (this.google.syncIdentity
      ? await this.google.syncIdentity() : (await this.google.connect()).sub) : undefined
    if (enabled && !sub) throw new Error('请先登录 Google 账号。')
    const current = this.engine.syncCheckpoint
    const owner = sub && digest(sub)
    const prior = current && current.owner === owner ? current : undefined
    const base = prior?.base && { tasks: prior.base.tasks,
      favorites: include ? prior.base.favorites : undefined }
    await this.engine.configureSync(owner ? { ...prior, owner, include, base,
      file: prior?.file && { id: prior.file.id, version: '' } } : undefined)
    this.phase = 'pending'
    this.error = undefined
    this.conflicts = undefined
    this.lastSync = undefined
    this.failures = 0
    this.dirty = enabled
    this.schedule(1)
  }

  run(): Promise<void> {
    if (this.running) return this.running
    if (this.stopped || this.suspended || !this.engine.syncCheckpoint) return Promise.resolve()
    clearTimeout(this.timer)
    this.dirty = false
    this.phase = 'syncing'
    this.error = undefined
    this.running = this.exchange().then(() => {
      this.failures = 0
      this.phase = this.dirty ? 'pending' : 'synced'
      if (!this.dirty) this.lastSync = Date.now()
    }).catch(error => {
      this.cache = undefined
      this.failures++
      this.phase = 'error'
      this.error = error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) &&
        !/[\\/]|Bearer|token|secret|@/i.test(error.message) ? error.message.slice(0, 150) : unavailable
    }).finally(() => {
      this.running = undefined
      this.schedule(this.failures ? Math.min(300_000, 5000 * 2 ** (this.failures - 1)) : this.dirty ? debounce : poll)
    })
    return this.running
  }

  private async exchange() {
    const cp = this.engine.syncCheckpoint!
    if (this.google.syncIdentity && digest(await this.google.syncIdentity() ?? '') !== cp.owner)
      throw new Error('本机同步设置属于其他账号，请重新开启同步。')
    if (!this.cache || this.cache.until < Date.now()) {
      const account = await this.google.connect()
      this.cache = { account, until: Date.now() + 5 * 60_000 }
    }
    const { account } = this.cache
    if (digest(account.sub) !== cp.owner) throw new Error('同步账号不匹配，请重新登录。')
    const { drive } = account
    const file = canonical(await drive.list(syncName))
    if (this.stopped) return
    if (cp.file && !file) throw new Error('云端同步文件已移除。请关闭并重新开启同步，以本机数据重新建立。')
    if (file && !file.version) throw new Error(unavailable)
    const before = this.engine.syncFingerprint(cp.include)
    const signature = JSON.stringify(before)
    if (file && cp.file?.id === file.id && cp.file.version === file.version &&
        signature === JSON.stringify(cp.base)) return
    const local = this.engine.backupData(cp.include)
    const remote = file && await openBackup(account, await drive.download(file.id, maxEnvelopeBytes))
    const merged = reconcile(local, remote, cp.base)
    const stale = () => this.stopped || this.dirty ||
      signature !== JSON.stringify(this.engine.syncFingerprint(cp.include))
    if (stale()) { this.dirty = true; return }
    let revision = file?.version
    let id = file?.id
    if (merged.changed) {
      const contents = remote ? remote.cipher.seal(merged.data) : await encryptBackup(account, merged.data)
      if (stale()) { this.dirty = true; return }
      if (file) {
        if (!drive.replace) throw new Error(unavailable)
        revision = await drive.replace(file, contents)
      } else {
        if ((await drive.list(syncName)).length) throw new ConcurrentChange()
        if (stale()) { this.dirty = true; return }
        id = await drive.create(syncName, contents)
        const files = await drive.list(syncName)
        const created = canonical(files)
        const ours = files.find(file => file.id === id)
        if (created && created.id !== id && ours) await drive.undoCreate?.(ours, contents)
        if (created?.id !== id || !created.version || await drive.download(id, maxEnvelopeBytes) !== contents)
          throw new ConcurrentChange()
        revision = created.version
      }
    }
    if (!id || !revision) throw new Error(unavailable)
    if (this.stopped) return
    const committed = await this.engine.applySync(signature, merged.data, {
      ...cp, file: { id, version: revision }, checkedAt: Date.now()
    })
    if (!committed) {
      // A second local edit during upload must be compared against what we sent,
      // not mistaken for a conflict with our own write.
      if (merged.changed && !this.stopped) await this.engine.configureSync({
        ...cp, file: { id, version: '' }, base: before
      })
      this.dirty = true
    } else this.conflicts = merged.conflicts
  }
}
