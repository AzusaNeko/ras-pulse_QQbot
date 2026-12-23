import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ManualUpdate, type UpdateClient } from './app-update'

const content = 'simulated installer'
const sha512 = createHash('sha512').update(content).digest('base64')
function release(version = '0.5.0') {
  return {
    isUpdateAvailable: true,
    updateInfo: {
      version, tag: 'v' + version, releaseNotes: '<p>修复 &amp; 优化</p><ul><li>收藏</li></ul>',
      files: [{ url: `Mercari-Pulse-${version}-Setup.exe`, size: 123, sha512 }]
    }
  }
}

function setup(preview = false) {
  const client = Object.assign(new EventEmitter(), {
    allowPrerelease: preview, autoDownload: true, autoInstallOnAppQuit: true, allowDowngrade: true,
    checkForUpdates: vi.fn(async () => release()),
    downloadUpdate: vi.fn(async () => ['stub.exe']),
    quitAndInstall: vi.fn()
  })
  const notify = vi.fn()
  const confirm = vi.fn(async () => true)
  const save = vi.fn(async () => {})
  const manager = new ManualUpdate(client as unknown as UpdateClient, notify, confirm, save)
  return { manager, client, notify, confirm, save }
}

const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { force: true, recursive: true })
})

it('never checks on startup, downloads on check, or installs on quit', async () => {
  const { client, manager } = setup()
  expect(client).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: false, allowDowngrade: false, disableWebInstaller: true })
  expect(manager.snapshot().phase).toBe('idle')
  await manager.run('download')
  await manager.run('install')
  expect(client.checkForUpdates).not.toHaveBeenCalled()
  await Promise.all([manager.run('check'), manager.run('check')])
  expect(client.checkForUpdates).toHaveBeenCalledOnce()
  expect(manager.snapshot()).toMatchObject({ phase: 'available', version: '0.5.0', notes: '修复 & 优化\n• 收藏' })
  expect(client.downloadUpdate).not.toHaveBeenCalled()
  expect(client.quitAndInstall).not.toHaveBeenCalled()
})

it('lets preview versions graduate to stable and falls back to preview for legacy stable releases', async () => {
  const { manager, client } = setup(true)
  const missing = { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' }
  client.checkForUpdates.mockRejectedValueOnce(missing).mockResolvedValueOnce(release('0.5.0-preview.4'))
  await manager.run('check')
  expect(manager.snapshot()).toMatchObject({ phase: 'available', version: '0.5.0-preview.4' })
  expect(client.allowPrerelease).toBe(true)
  await manager.run('check')
  expect(client.allowPrerelease).toBe(false)
  expect(manager.snapshot()).toMatchObject({ phase: 'available', version: '0.5.0' })
  client.checkForUpdates.mockRejectedValueOnce(missing).mockResolvedValueOnce({ ...release(), isUpdateAvailable: false })
  await manager.run('check')
  expect(manager.snapshot().phase).toBe('current')
})

it('reports missing manifests and network errors without exposing raw errors or old offers', async () => {
  const { manager, client } = setup()
  await manager.run('check')
  client.checkForUpdates.mockRejectedValueOnce({ code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' })
  await manager.run('check')
  expect(manager.snapshot()).toMatchObject({ phase: 'error', message: expect.stringContaining('更新清单') })
  await manager.run('download')
  expect(client.downloadUpdate).not.toHaveBeenCalled()
  client.checkForUpdates.mockRejectedValueOnce(new Error('sensitive network info'))
  await manager.run('check')
  expect(JSON.stringify(manager.snapshot())).not.toContain('sensitive')
  client.checkForUpdates.mockResolvedValueOnce({ ...release(), isUpdateAvailable: false })
  await manager.run('check')
  expect(manager.snapshot().phase).toBe('current')
})

it('rejects mismatched tags, unexpected files, incomplete checksums and preview offers on stable', async () => {
  const { manager, client } = setup()
  const badTag = release()
  badTag.updateInfo.tag = 'v1.0.0'
  const badFile = release()
  badFile.updateInfo.files[0].url = 'Other.exe'
  const badHash = release()
  badHash.updateInfo.files[0].sha512 = ''
  for (const offer of [badTag, badFile, badHash, release('0.5.0-preview.1')]) {
    client.checkForUpdates.mockResolvedValueOnce(offer)
    await manager.run('check')
    expect(manager.snapshot().phase).toBe('error')
    await manager.run('download')
  }
  expect(client.downloadUpdate).not.toHaveBeenCalled()
})

it('allows retry after download failure, guards concurrent actions and confirms before saving and installing', async () => {
  const { manager, client, confirm, save } = setup()
  await manager.run('check')
  client.downloadUpdate.mockRejectedValueOnce(new Error('offline'))
  await manager.run('download')
  expect(manager.snapshot().phase).toBe('error')
  const folder = await mkdtemp(join(tmpdir(), 'mercari-update-'))
  folders.push(folder)
  const installer = join(folder, 'test.exe')
  await writeFile(installer, content)
  await manager.run('check')
  client.downloadUpdate.mockResolvedValueOnce([installer])
  const downloading = manager.run('download')
  client.emit('download-progress', { percent: 42.8 })
  expect(manager.snapshot()).toMatchObject({ phase: 'downloading', percent: 42 })
  await Promise.all([manager.run('download'), manager.run('check'), manager.run('install'), downloading])
  expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
  expect(confirm).not.toHaveBeenCalled()
  confirm.mockResolvedValueOnce(false)
  await manager.run('install')
  expect(manager.snapshot().phase).toBe('ready')
  expect(save).not.toHaveBeenCalled()
  await Promise.all([manager.run('install'), manager.run('install')])
  expect(save).toHaveBeenCalledOnce()
  expect(client.quitAndInstall).toHaveBeenCalledOnce()
  expect(save.mock.invocationCallOrder[0]).toBeLessThan(client.quitAndInstall.mock.invocationCallOrder[0])
  client.emit('error', new Error('install failed'))
  expect(manager.snapshot().phase).toBe('error')
})

it('blocks modified cached files and a failed save', async () => {
  const { manager, client, save } = setup()
  const folder = await mkdtemp(join(tmpdir(), 'mercari-update-'))
  folders.push(folder)
  const installer = join(folder, 'test.exe')
  client.downloadUpdate.mockResolvedValue([installer])
  save.mockRejectedValue(new Error('disk full'))
  for (const data of ['changed', content]) {
    await manager.run('check')
    await manager.run('download')
    await writeFile(installer, data)
    await manager.run('install')
    expect(manager.snapshot().phase).toBe('error')
  }
  expect(save).toHaveBeenCalledOnce()
  expect(client.quitAndInstall).not.toHaveBeenCalled()
})

it('does nothing outside a supported installation', async () => {
  const updates = new ManualUpdate(undefined, vi.fn(), vi.fn(), vi.fn())
  for (const action of ['check', 'download', 'install'] as const) await updates.run(action)
  expect(updates.snapshot().phase).toBe('unsupported')
})
