import { randomUUID } from 'node:crypto'
import type { GoogleFetch } from './google-network'

export const backupName = 'mercari-backup-v2.json'
export const syncName = 'mercari-sync-v1.json'
export const keyName = 'mercari-key-v2'
export const maxEnvelopeBytes = 5_000_000 - 2048
export type DriveFile = { id: string; createdTime: string; version?: string }
export interface PrivateDrive {
  list(name: string): Promise<DriveFile[]>
  download(id: string, limit: number): Promise<string>
  create(name: string, contents: string): Promise<string>
  replace?(file: DriveFile, contents: string): Promise<string>
  undoCreate?(file: DriveFile, contents: string): Promise<void>
}

const endpoint = 'https://www.googleapis.com/drive/v3/files'
const offline = '无法连接 Google Drive，请检查网络和 Windows 系统代理后重试。'
const invalid = 'Google Drive 返回的数据无效或过大。'

export class GoogleDrive implements PrivateDrive {
  constructor(private readonly access: string, private readonly send: GoogleFetch) {}

  private async request(url: string, limit: number, body?: string, contentType?: string, etag?: string, remove = false) {
    try {
      const response = await this.send(url, {
        method: remove ? 'DELETE' : etag ? 'PUT' : body ? 'POST' : 'GET', body, redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { Authorization: 'Bearer ' + this.access, ...(contentType && { 'Content-Type': contentType }),
          ...(etag && { 'If-Match': etag }) }
      })
      if (response.status === 401) throw new DriveError('Google 授权已失效，请重新登录。')
      if (response.status === 403) throw new DriveError('无法访问应用数据，请检查 Drive API、授权范围或空间配额。')
      if (response.status === 404) throw new DriveError('云端文件或密钥已不存在。')
      if (response.status === 412) throw new ConcurrentChange()
      if (remove && response.ok) return ''
      if (!response.ok || !response.body) throw new DriveError('Google Drive 操作失败，请稍后重试。')
      const chunks: Uint8Array[] = []
      let length = 0
      for await (const chunk of response.body) {
        length += chunk.byteLength
        if (length > limit) throw new DriveError(invalid)
        chunks.push(chunk)
      }
      return Buffer.concat(chunks).toString('utf8')
    } catch (error) {
      if (error instanceof DriveError) throw error
      throw new Error(offline)
    }
  }

  async list(name: string) {
    const files: DriveFile[] = []
    let pageToken = ''
    do {
      const params = new URLSearchParams({
        spaces: 'appDataFolder', q: "trashed = false and name = '" + name + "'",
        fields: 'nextPageToken,files(id,createdTime,version)', orderBy: 'createdTime desc', pageSize: '100',
        ...(pageToken && { pageToken })
      })
      const data = parse(await this.request(endpoint + '?' + params, 65536))
      if (!Array.isArray(data.files)) throw new Error(invalid)
      for (const file of data.files) {
        if (!validId(file?.id) || !Number.isFinite(Date.parse(file.createdTime))) throw new Error(invalid)
        files.push({ id: file.id, createdTime: file.createdTime, version: file.version })
      }
      pageToken = data.nextPageToken
    } while (pageToken)
    return files
  }

  download(id: string, limit: number) {
    if (!validId(id)) throw new Error(invalid)
    return this.request(endpoint + '/' + id + '?alt=media', limit)
  }

  private async currentSyncFile(file: DriveFile) {
    if (!validId(file.id) || !file.version) throw new Error(invalid)
    const suffix = '/drive/v2/files/' + file.id
    const meta = parse(await this.request('https://www.googleapis.com' + suffix +
      '?fields=etag,version,title,appDataContents', 4096))
    if (meta.title !== syncName || meta.appDataContents !== true ||
        typeof meta.etag !== 'string' || !meta.etag || meta.etag === '*') throw new Error(invalid)
    if (meta.version !== file.version) throw new ConcurrentChange()
    return { suffix, etag: meta.etag as string }
  }

  // Called only for the unused ID returned by this transaction when two
  // devices created a first file at once. Never touch legacy backups or keys.
  async undoCreate(file: DriveFile, contents: string) {
    const { suffix, etag } = await this.currentSyncFile(file)
    if (await this.download(file.id, maxEnvelopeBytes) !== contents) throw new ConcurrentChange()
    await this.request('https://www.googleapis.com' + suffix, 4096, undefined, undefined, etag, true)
  }

  // Drive v2 exposes newRevision=false for replacing a blob without accumulating revisions.
  async replace(file: DriveFile, contents: string): Promise<string> {
    if (Buffer.byteLength(contents) > maxEnvelopeBytes) throw new Error(invalid)
    const { suffix, etag } = await this.currentSyncFile(file)
    const result = parse(await this.request('https://www.googleapis.com/upload' + suffix +
      '?uploadType=media&newRevision=false&fields=id,version', 4096, contents, 'application/json', etag))
    if (result.id !== file.id || typeof result.version !== 'string' || !result.version) throw new Error(invalid)
    return result.version
  }

  async create(name: string, contents: string) {
    const boundary = randomUUID()
    const metadata = JSON.stringify({ name, parents: ['appDataFolder'], mimeType: 'application/json' })
    const body = ['--' + boundary, 'Content-Type: application/json; charset=UTF-8', '', metadata,
      '--' + boundary, 'Content-Type: application/json', '', contents, '--' + boundary + '--', ''].join('\r\n')
    const response = await this.request('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      4096, body, 'multipart/related; boundary=' + boundary)
    const { id } = parse(response)
    if (!validId(id)) throw new Error(invalid)
    return id as string
  }
}

class DriveError extends Error {}
export class ConcurrentChange extends DriveError {
  constructor() { super('另一台电脑刚更新了配置，正在重新同步。') }
}
function parse(value: string) {
  try { return JSON.parse(value) || {} } catch { throw new Error(invalid) }
}

export function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value)
}
