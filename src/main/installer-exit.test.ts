import { expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { listenForInstaller } from './installer-exit'

it('accepts only the current launch token and supports retry after a failed save', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'installer-exit-'))
  const ready = join(dir, 'installer-ready.json')
  const quit = vi.fn()
  const start = () => listenForInstaller(dir, 'fixture.exe', quit)
  const marker = () => {
    const info = JSON.parse(readFileSync(ready, 'utf8'))
    expect(info.exe).toBe('fixture.exe')
    expect(info.token).toMatch(/^[0-9a-f]{32}$/)
    return join(dir, 'installer-' + info.token + '.quit')
  }
  let close = start()
  try {
    const stale = marker()
    close()
    close = start()
    const current = marker()
    expect(current).not.toBe(stale)
    writeFileSync(stale, '')
    for (let i = 1; i <= 2; i++) {
      writeFileSync(current, '')
      await vi.waitFor(() => expect(quit).toHaveBeenCalledTimes(i))
      expect(existsSync(current)).toBe(false)
      expect(existsSync(stale)).toBe(true)
    }
  } finally {
    close()
    rmSync(dir, { recursive: true, force: true })
  }
})
