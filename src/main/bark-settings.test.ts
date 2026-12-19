import { expect, it } from 'vitest'
import { BarkSettingsManager } from './bark-settings'
import { defaultState } from './store'
import type { BarkSettings } from '../shared/types'

it('keeps all old Bark keys with their server on partial failures and rotates only after commit', async () => {
  const keys = new Map([['a', 'old1'], ['b', 'old2']])
  let active: BarkSettings = { ...defaultState.settings.bark, enabled: true,
    devices: ['a', 'b'].map(id => ({ id, name: id, enabled: true })) }
  let failure = 'key'
  const manager = new BarkSettingsManager({
    get: async id => keys.get(id!),
    has: async id => keys.has(id!),
    set: async (id, value) => {
      if (failure === 'key' && value === 'new2') throw new Error('second key failed')
      keys.set(id, value)
    },
    delete: async id => { keys.delete(id) }
  }, () => active, async next => {
    if (active.serverUrl === 'https://api.day.app') expect(keys.get('a')).toBe('old1')
    if (failure === 'settings') throw new Error('disk full')
    active = next
  })
  const draft = { ...active, serverUrl: 'https://new.example', devices: active.devices.map((d, i) => ({ ...d, deviceKey: 'new' + (i + 1) })) }
  for (failure of ['key', 'settings']) {
    await expect(manager.save(draft)).rejects.toThrow()
    expect(active.serverUrl).toBe('https://api.day.app')
    expect([...keys]).toEqual([['a', 'old1'], ['b', 'old2']])
  }
  failure = ''
  const result = await manager.save(draft)
  expect(result.devices).toEqual([{ id: 'a', name: 'a', enabled: true, keyConfigured: true }, { id: 'b', name: 'b', enabled: true, keyConfigured: true }])
  expect(active.serverUrl).toBe('https://new.example')
  expect(active.devices.map(d => keys.get(d.keyId ?? d.id))).toEqual(['new1', 'new2'])
  await manager.save(result)
  await manager.remove('a')
  expect([...keys.values()]).toEqual(['new2'])
})
