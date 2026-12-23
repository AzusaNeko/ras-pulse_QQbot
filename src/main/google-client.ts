import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type DesktopClient = { client_id: string; client_secret: string }
export const desktopClientFile = join(homedir(), '.config', 'mercari-pulse', 'google-desktop.json')
export const bundledClientFile = join('out', 'main', 'google-oauth.json')

// A distributed desktop client is public. Never copy the input file, an
// arbitrary endpoint, a web client, account credentials or a user's tokens.
export function parseDesktopClient(raw: string): DesktopClient {
  try {
    const doc = JSON.parse(raw.replace(/^\uFEFF/, ''))
    const client = doc?.installed
    if (client && !doc.web && !doc.type && !doc.private_key &&
        typeof client.client_id === 'string' && /^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(client.client_id) &&
        typeof client.client_secret === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(client.client_secret)) {
      return { client_id: client.client_id, client_secret: client.client_secret }
    }
  } catch { /* Never expose parsed content or an OAuth secret in an error. */ }
  throw new Error('需要 Google Cloud 下载的桌面应用客户端 JSON。请勿使用 Web 客户端、服务账号或登录令牌。')
}

export async function readDesktopClient(path: string): Promise<DesktopClient> {
  const raw = await readFile(path, 'utf8').catch(() => {
    throw new Error('未找到可读取的 Google 桌面应用配置，请检查 google-desktop.json。')
  })
  return parseDesktopClient(raw)
}

export function clientLoader(appPath?: string, local = desktopClientFile) {
  return async (savedClientId?: string): Promise<DesktopClient> => {
    if (!appPath) return readDesktopClient(local)
    const bundled = await readDesktopClient(join(appPath, bundledClientFile)).catch(() => {
      throw new Error('安装包内的 Google 登录配置不可用，请重新安装官方版本或联系发布者。')
    })
    // New logins use the publisher's client. An existing 5.0.2 refresh
    // token must only ever be exchanged with its original client.
    if (savedClientId && savedClientId !== bundled.client_id) {
      const legacy = await readDesktopClient(local).catch(() => undefined)
      if (legacy?.client_id === savedClientId) return legacy
      throw new Error('Google 登录配置已更换，请重新登录。原项目中的备份需要使用原客户端恢复。')
    }
    return bundled
  }
}
