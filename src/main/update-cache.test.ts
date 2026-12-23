import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanInstalledUpdate } from './update-cache'

const version = '5.0.2'
const filename = 'Mercari-Pulse-5.0.2-Setup.exe'
const binary = 'test installer'
const sha512 = createHash('sha512').update(binary).digest('base64')
const receipt = JSON.stringify({ fileName: filename, sha512, isAdminRightsRequired: false })
let local: string, root: string, pending: string, base: string, copy: string, info: string

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, unlink: vi.fn(fs.unlink) }
})

beforeEach(async () => {
  local = await mkdtemp(join(tmpdir(), 'mercari-update-cache-'))
  root = join(local, 'mercari-pulse-updater')
  pending = join(root, 'pending')
  base = join(root, 'installer.exe')
  copy = join(pending, filename)
  info = join(pending, 'update-info.json')
  await mkdir(pending, { recursive: true })
  await writeFile(base, binary)
  await writeFile(copy, binary)
  await writeFile(join(root, 'current.blockmap'), 'map')
  await writeFile(join(pending, 'current.blockmap'), 'map')
  await writeFile(info, receipt)
})

afterEach(async () => {
  vi.mocked(unlink).mockReset()
  await rm(local, { recursive: true, force: true })
})

it('removes only the verified pending copy, receipt, duplicate map and older updater temps', async () => {
  for (const prefix of ['temp-', '0-temp-', '1-temp-', '2-temp-']) {
    const temp = join(pending, prefix + filename)
    await writeFile(temp, 'temp')
    await utimes(temp, 1000, 1000)
  }
  const keep = ['unrelated.txt', 'other.exe', 'temp-Mercari-Pulse-5.0.3-Setup.exe', 'google-session.dat', 'state.json']
  for (const name of keep) await writeFile(join(pending, name), 'keep')
  await writeFile(join(local, filename), binary)
  expect(await cleanInstalledUpdate(local, version)).toBe(binary.length + receipt.length + 3 + 16)
  expect((await readdir(pending)).sort()).toEqual(keep.sort())
  expect(await readFile(join(local, filename), 'utf8')).toBe(binary)
  expect(await readFile(base, 'utf8')).toBe(binary)
  expect(await readFile(join(root, 'current.blockmap'), 'utf8')).toBe('map')
  expect(await cleanInstalledUpdate(local, version)).toBe(0)
})

it.each(['5.0.1', '5.0.3', '5.0.2-preview.1', '../5.0.2'])('retains the offer when the running version is %s', async current => {
  expect(await cleanInstalledUpdate(local, current)).toBe(0)
  expect(unlink).not.toHaveBeenCalled()
})

it.each(['{', '{}', JSON.stringify({ fileName: '../installer.exe', sha512 }),
  JSON.stringify({ fileName: filename, sha512: 'not-a-hash' })])('ignores an invalid receipt: %s', async text => {
  await writeFile(info, text)
  expect(await cleanInstalledUpdate(local, version)).toBe(0)
  expect(unlink).not.toHaveBeenCalled()
})

it('keeps unverified, incomplete and missing-base downloads', async () => {
  await writeFile(copy, 'lost installer')
  expect(await cleanInstalledUpdate(local, version)).toBe(0)
  await writeFile(copy, binary)
  await writeFile(base, 'lost installer')
  expect(await cleanInstalledUpdate(local, version)).toBe(0)
  await rename(base, base + '-outside')
  expect(await cleanInstalledUpdate(local, version)).toBe(0)
  expect(unlink).not.toHaveBeenCalled()
})

it('keeps a different blockmap and temporary files newer than the receipt', async () => {
  const temp = join(pending, 'temp-' + filename)
  await writeFile(temp, 'fresh')
  await utimes(info, 1000, 1000)
  await writeFile(join(pending, 'current.blockmap'), 'new')
  await cleanInstalledUpdate(local, version)
  expect(await readFile(join(pending, 'current.blockmap'), 'utf8')).toBe('new')
  expect(await readFile(temp, 'utf8')).toBe('fresh')
  await expect(readFile(copy)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['root', 'pending'])('skips redirected %s directories', async which => {
  const dir = which === 'root' ? root : pending
  const other = join(local, 'redirected')
  await rename(dir, other)
  await symlink(other, dir, 'junction')
  expect(await cleanInstalledUpdate(local, version)).toBe(0)
  expect(unlink).not.toHaveBeenCalled()
  expect(await readFile(copy, 'utf8')).toBe(binary)
})

it('revalidates the receipt before touching the installer if a newer download appears', async () => {
  vi.mocked(unlink).mockImplementationOnce(async () => { await writeFile(info, 'new download') })
  await cleanInstalledUpdate(local, version)
  expect(await readFile(copy, 'utf8')).toBe(binary)
  expect(await readFile(info, 'utf8')).toBe('new download')
})

it('retries a busy installer without touching the incremental base', async () => {
  await rename(join(pending, 'current.blockmap'), join(pending, 'unrelated'))
  vi.mocked(unlink).mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
  await cleanInstalledUpdate(local, version)
  expect(vi.mocked(unlink).mock.calls.map(([file]) => file)).toEqual([copy, copy, info])
  expect(await readFile(base, 'utf8')).toBe(binary)
})
