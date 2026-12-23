import type { AppUpdater, UpdateInfo } from 'electron-updater'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { AppUpdateState, UpdateAction } from '../shared/app-update'

export type UpdateClient = Pick<AppUpdater,
  'autoDownload' | 'autoInstallOnAppQuit' | 'allowDowngrade' | 'allowPrerelease' | 'disableWebInstaller' |
  'checkForUpdates' | 'downloadUpdate' | 'quitAndInstall' | 'on'>

// GitHub's Atom feed can contain HTML. Render the extracted text only.
function releaseText(notes: UpdateInfo['releaseNotes']): string {
  const text = Array.isArray(notes) ? notes.map(row => row.note).join('\n') : notes
  if (typeof text !== 'string') return ''
  return text.slice(0, 24000).replace(/<li\b[^>]*>/gi, '• ').replace(/<\/?(?:p|li|h[1-6]|br)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\n\s*\n/g, '\n').trim().slice(0, 4000)
}

function missingRelease(error: unknown) {
  const code = (error as { code?: string })?.code
  return code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' || code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS'
}

function installerInfo(info: UpdateInfo & { tag?: string }, prerelease: boolean) {
  const file = info.files?.[0]
  if (info.files?.length !== 1 || !file || file.url !== `Mercari-Pulse-${info.version}-Setup.exe` ||
      !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512) || info.tag !== 'v' + info.version ||
      (!prerelease && info.version.includes('-'))) return
  return file
}

export class ManualUpdate {
  private state: AppUpdateState
  private installer?: string
  private expectedHash?: string
  private readonly preview: boolean

  constructor(
    private readonly client: UpdateClient | undefined,
    private readonly notify: (state: AppUpdateState) => void,
    private readonly confirmInstall: (version: string) => Promise<boolean>,
    private readonly beforeInstall: () => Promise<void>
  ) {
    this.preview = !!client?.allowPrerelease
    this.state = client ? { phase: 'idle' } : { phase: 'unsupported', message: '请使用 Windows 安装版检查更新。' }
    if (!client) return
    client.autoDownload = false
    client.autoInstallOnAppQuit = false
    client.allowDowngrade = false
    client.disableWebInstaller = true
    client.on('download-progress', ({ percent }) => {
      if (this.state.phase !== 'downloading' || !Number.isFinite(percent)) return
      const value = Math.max(0, Math.min(99, Math.floor(percent)))
      if (value !== this.state.percent) this.set({ ...this.state, percent: value })
    })
    // Check and download errors also reject their promises. Installation uses events.
    client.on('error', () => {
      if (this.state.phase === 'installing') this.fail('无法启动安装程序，请重新检查更新。')
    })
  }

  snapshot(): AppUpdateState { return this.state }

  private set(state: AppUpdateState) {
    this.state = state
    this.notify(state)
  }

  private fail(message: string) { this.set({ phase: 'error', message }) }

  private async check(client: UpdateClient) {
    this.set({ phase: 'checking' })
    this.installer = this.expectedHash = undefined
    // GitHubProvider treats "preview" as a custom channel. Check stable first
    // so a preview installation can graduate to the final release.
    let foundManifest = false
    for (const prerelease of this.preview ? [false, true] : [false]) {
      client.allowPrerelease = prerelease
      client.allowDowngrade = false
      try {
        const result = await client.checkForUpdates()
        if (!result) return this.fail('当前运行环境无法检查更新，请使用 Windows 安装版。')
        foundManifest = true
        if (!result.isUpdateAvailable) continue
        const info = result.updateInfo
        const file = installerInfo(info, prerelease)
        if (!file) return this.fail('发布标签、安装包或校验信息与更新清单不一致，已停止更新。')
        this.expectedHash = file.sha512
        this.set({ phase: 'available', version: info.version, size: file.size, notes: releaseText(info.releaseNotes) })
        return
      } catch (error) {
        if (!missingRelease(error)) return this.fail('检查更新失败，请确认可以访问 GitHub 后重试。')
      }
    }
    if (!foundManifest) this.fail('GitHub 上还没有可用的更新清单，请稍后重试。')
    else this.set({ phase: 'current' })
  }

  async run(action: UpdateAction): Promise<void> {
    const client = this.client
    const state = this.state
    if (!client) return
    if (action === 'check' && ['idle', 'current', 'available', 'error', 'ready'].includes(state.phase)) {
      return this.check(client)
    } else if (action === 'download' && state.phase === 'available') {
      this.set({ ...state, phase: 'downloading' })
      try {
        const [installer] = await client.downloadUpdate()
        if (!installer) return this.fail('未找到下载的安装包，请重新检查更新。')
        this.installer = installer
        this.set({ ...state, phase: 'ready' })
      } catch {
        this.fail('安装包下载或校验失败，请检查网络和可用空间后重试。')
      }
    } else if (action === 'install' && state.phase === 'ready' && this.installer) {
      this.set({ ...state, phase: 'installing' })
      try {
        if (!await this.confirmInstall(state.version)) return this.set(state)
        // The user may have left the downloaded file in the cache for hours.
        const hash = createHash('sha512')
        for await (const chunk of createReadStream(this.installer)) hash.update(chunk)
        if (hash.digest('base64') !== this.expectedHash) return this.fail('安装包校验失败，请从托盘退出软件，重新启动后再检查更新。')
        await this.beforeInstall()
        client.quitAndInstall(false, true)
      } catch {
        this.fail('准备安装失败，请确认安装包可用、存档可写后重试。')
      }
    }
  }
}
