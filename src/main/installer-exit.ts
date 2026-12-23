import { randomBytes } from 'node:crypto'
import { existsSync, unlinkSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { join } from 'node:path'

// Only the single-instance owner advertises readiness. An old request from
// a failed/cancelled install must never close a newly started instance.
export function listenForInstaller(userData: string, exe: string, requestExit: () => void) {
  const token = randomBytes(16).toString('hex')
  const ready = join(userData, 'installer-ready.json')
  const name = 'installer-' + token + '.quit'
  const request = join(userData, name)
  let watcher: FSWatcher | undefined
  function close() {
    watcher?.close()
    watcher = undefined
    for (const path of [ready, request]) {
      try { unlinkSync(path) } catch { /* Absent or inaccessible. */ }
    }
  }
  try {
    watcher = watch(userData, { persistent: false }, (_, filename) => {
      if (filename !== name || !existsSync(request)) return
      try { unlinkSync(request) } catch { return }
      requestExit()
    })
    watcher.on('error', close)
    // Do not follow a stale link. Tray exit remains available on any error.
    if (existsSync(ready)) unlinkSync(ready)
    writeFileSync(ready, JSON.stringify({ exe, token }), { flag: 'wx' })
  } catch { close() }
  return close
}
