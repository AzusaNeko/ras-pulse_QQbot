import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { MonitorEngine } from './monitor-engine'
import { JsonStore } from './store'

let directory: string
let file: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mercria-layout-'))
  file = join(directory, 'state.json')
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

it('defaults to auto and migrates only valid non-default legacy limits to fixed', async () => {
  const store = new JsonStore(file)
  expect((await store.load()).settings.subscriptionHeightMode).toBe('auto')
  for (const count of [undefined, null, 0, 1.5, 5, 11, 'invalid']) {
    await writeFile(file, JSON.stringify({ settings: { subscriptionVisibleCount: count } }))
    expect((await store.load()).settings).toMatchObject({ subscriptionHeightMode: 'auto', subscriptionVisibleCount: 5 })
  }
  for (const count of [1, 2, 3, 4, 6, 7, 8, 9, 10]) {
    await writeFile(file, JSON.stringify({ settings: { subscriptionVisibleCount: count } }))
    const state = await store.load()
    await store.save(state)
    expect((await new JsonStore(file).load()).settings).toMatchObject({
      subscriptionHeightMode: 'fixed', subscriptionVisibleCount: count
    })
  }
})

it('persists an explicit five, remembers custom limits in auto and rejects invalid changes', async () => {
  const engine = new MonitorEngine({ search: async () => [] }, new JsonStore(file))
  await engine.start()
  try {
    await engine.updatePreferences({ subscriptionHeightMode: 'fixed' })
    expect((await new JsonStore(file).load()).settings).toMatchObject({
      subscriptionHeightMode: 'fixed', subscriptionVisibleCount: 5
    })
    await engine.updatePreferences({ subscriptionVisibleCount: 9 })
    await engine.updatePreferences({ subscriptionHeightMode: 'auto' })
    for (const count of [NaN, Infinity, -1, 0, 1.5, 11]) {
      await expect(engine.updatePreferences({ subscriptionVisibleCount: count })).rejects.toThrow('可见任务条数')
    }
    await expect(engine.updatePreferences({ subscriptionHeightMode: 'bad' as 'auto' })).rejects.toThrow('高度模式')
    expect((await new JsonStore(file).load()).settings).toMatchObject({
      subscriptionHeightMode: 'auto', subscriptionVisibleCount: 9
    })
  } finally {
    engine.stop()
  }
})
