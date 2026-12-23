import { createHash } from 'node:crypto'
import { createReadStream, type Stats } from 'node:fs'
import { lstat, readFile, unlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// This is the NSIS cache name in the packaged app-update.yml. Never take
// paths from the renderer, a downloaded manifest, or the cache metadata.
const cacheName = 'mercari-pulse-updater'

export async function installerHash(file: string): Promise<string> {
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk)
  return hash.digest('base64')
}

async function inspect(file: string) {
  try { return await lstat(file) }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

async function unchanged(path: string, initial: Stats) {
  const now = await inspect(path)
  return now?.isFile() && now.dev === initial.dev && now.ino === initial.ino &&
    now.size === initial.size && now.ctimeMs === initial.ctimeMs && now.mtimeMs === initial.mtimeMs
}

async function clean(local: string, version: string): Promise<number> {
  const root = join(local, cacheName)
  const pending = join(root, 'pending')
  const metadata = join(pending, 'update-info.json')
  const name = `Mercari-Pulse-${version}-Setup.exe`
  const copy = join(pending, name)
  const base = join(root, 'installer.exe')
  // lstat rejects directory junctions and symbolic links, including a
  // redirected pending directory. Nothing here recursively removes a folder.
  if (!(await inspect(root))?.isDirectory() || !(await inspect(pending))?.isDirectory()) return 0
  const info = await inspect(metadata)
  if (!info?.isFile() || info.size > 4096) return 0
  const record = JSON.parse(await readFile(metadata, 'utf8'))
  if (record?.fileName !== name || typeof record.sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(record.sha512)) return 0

  const original = await inspect(base)
  const duplicate = await inspect(copy)
  if (!original?.isFile() || !original.size || !duplicate?.isFile() || original.size !== duplicate.size) return 0
  if (await installerHash(base) !== record.sha512 || await installerHash(copy) !== record.sha512) return 0

  // Only electron-updater's exact temporary filenames for this completed
  // version are eligible. A later download must keep its own files.
  const files = new Map<string, Stats>()
  for (const prefix of ['temp-', '0-temp-', '1-temp-', '2-temp-']) {
    const path = join(pending, prefix + name)
    const stat = await inspect(path)
    if (stat?.isFile() && stat.mtimeMs <= info.mtimeMs) files.set(path, stat)
  }
  const map = join(root, 'current.blockmap')
  const pendingMap = join(pending, 'current.blockmap')
  const cached = await inspect(map)
  const extra = await inspect(pendingMap)
  if (cached?.isFile() && extra?.isFile() && cached.size === extra.size &&
      await installerHash(map) === await installerHash(pendingMap) && await unchanged(map, cached)) {
    files.set(pendingMap, extra)
  }
  // Leave the receipt until last, so an installer still locked by Windows
  // can be retried. Only the two verified copies authorize any cleanup.
  files.set(copy, duplicate)
  files.set(metadata, info)
  let freed = 0
  for (const [path, stat] of files) {
    if (!(await inspect(root))?.isDirectory() || !(await inspect(pending))?.isDirectory() ||
        !await unchanged(metadata, info) || !await unchanged(base, original) ||
        (path !== metadata && !await unchanged(copy, duplicate)) || !await unchanged(path, stat)) return freed
    await unlink(path)
    freed += stat.size
  }
  return freed
}

export async function cleanInstalledUpdate(local: string, version: string): Promise<number> {
  if (!isAbsolute(local) || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) return 0
  try {
    return await clean(local, version)
  } catch (error) {
    // NSIS can still be releasing the downloaded EXE after relaunch.
    if (['EBUSY', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      await delay(1500)
      try { return await clean(local, version) } catch { /* retry on next successful launch */ }
    }
    return 0
  }
}
