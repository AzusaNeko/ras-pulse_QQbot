import { randomUUID } from 'node:crypto'
import type { BarkConfig, BarkSettings, SaveBarkConfigInput } from '../shared/types'
import { exposeBarkConfig, prepareBarkConfig } from './bark-config'
import type { SecretStore } from './secret-store'

/** The state file is the commit point. Never overwrite a secret used by an
 * active server, even temporarily or if the process exits between writes. */
export class BarkSettingsManager {
  private queue = Promise.resolve()

  constructor(
    private readonly keys: Pick<SecretStore, 'get' | 'set' | 'delete' | 'has'>,
    private readonly current: () => BarkSettings,
    private readonly commit: (settings: BarkSettings) => Promise<void>
  ) {}

  read(): Promise<BarkConfig> {
    return exposeBarkConfig(this.current(), id => this.keys.has(id))
  }

  private enqueue(work: () => Promise<BarkConfig>): Promise<BarkConfig> {
    const operation = this.queue.then(work)
    this.queue = operation.then(() => undefined, () => undefined)
    return operation
  }

  private async discard(ids: string[]): Promise<void> {
    const results = await Promise.allSettled(ids.map(id => this.keys.delete(id)))
    if (results.some(result => result.status === 'rejected')) console.warn('未能清理部分已停用的 Bark 密钥')
  }

  save(input: SaveBarkConfigInput): Promise<BarkConfig> {
    return this.enqueue(async () => {
      const previous = new Map(this.current().devices.map(d => [d.id, d.keyId ?? d.id]))
      const { settings, keysToStore } = await prepareBarkConfig(input, async id => {
        const key = previous.get(id)
        return key ? this.keys.get(key) : undefined
      })
      const staged: string[] = []
      try {
        for (const device of settings.devices) {
          const replacement = keysToStore.find(row => row.deviceId === device.id)
          if (replacement) {
            const key = randomUUID()
            await this.keys.set(key, replacement.deviceKey)
            staged.push(key)
            device.keyId = key
          } else {
            device.keyId = previous.get(device.id)
          }
        }
        await this.commit(settings)
      } catch (error) {
        await this.discard(staged)
        throw error
      }
      const retained = new Set(settings.devices.map(d => d.keyId ?? d.id))
      await this.discard([...previous.values()].filter(key => !retained.has(key)))
      return this.read()
    })
  }

  remove(id: string): Promise<BarkConfig> {
    return this.enqueue(async () => {
      const previous = this.current()
      const device = previous.devices.find(d => d.id === id)
      if (!device) throw new Error('未找到 Bark 设备')
      const devices = previous.devices.filter(d => d.id !== id)
      await this.commit({ ...previous, devices, enabled: previous.enabled && devices.some(d => d.enabled) })
      await this.keys.delete(device.keyId ?? device.id)
      return this.read()
    })
  }
}
