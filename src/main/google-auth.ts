import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'
import type { SecretStore } from './secret-store'
import { GoogleDrive } from './google-drive'
import { clientLoader, type DesktopClient } from './google-client'
import type { GoogleFetch } from './google-network'

export const driveScope = 'https://www.googleapis.com/auth/drive.appdata'
const requestTimeout = 20_000
const expired = 'Google 授权已失效，请重新登录。'
const missingDrive = '尚未授权 Google Drive。请在右上角的 Google 账号中重新授权，勾选访问应用专用数据的权限。'
type Session = { sub: string; email: string; refresh: string; client: string; driveGranted?: false }
type Browser = (url: string) => Promise<void>
const random = () => randomBytes(32).toString('base64url')

export async function authorize(clientId: string, open: Browser, signal: AbortSignal) {
  const state = random(), verifier = random(), nonce = random()
  const server = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', () => reject(new Error('无法启动本机 Google 登录回调。')))
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('本机回调地址不可用')
    const host = '127.0.0.1:' + address.port
    const redirect_uri = 'http://' + host + '/'
    const query = new URLSearchParams({
      client_id: clientId, redirect_uri, state, nonce, response_type: 'code',
      scope: 'openid email profile ' + driveScope, access_type: 'offline', prompt: 'select_account consent',
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url')
    })
    const code = await new Promise<string>((resolve, reject) => {
      const cancel = () => reject(new Error('登录已取消或超时，请重试。'))
      if (signal.aborted) return cancel()
      signal.addEventListener('abort', cancel, { once: true })
      server.on('request', (req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Referrer-Policy', 'no-referrer')
        const url = URL.parse(req.url ?? '', redirect_uri)
        if (req.method !== 'GET' || req.headers.host !== host || url?.pathname !== '/' ||
            url.origin !== 'http://' + host || url.searchParams.get('state') !== state) {
          res.writeHead(400).end('Invalid callback')
          return
        }
        const code = url.searchParams.get('code')
        if (!code || url.searchParams.has('error')) {
          res.end('未完成 Google 授权。请返回 Mercari Pulse 重试。')
          reject(new Error('未完成 Google 授权。'))
        } else {
          res.end('已收到 Google 返回的信息。请回到 Mercari Pulse 查看登录和 Drive 授权结果。此窗口可以关闭。')
          resolve(code)
        }
      })
      open('https://accounts.google.com/o/oauth2/v2/auth?' + query)
        .catch(() => reject(new Error('无法打开系统浏览器。')))
    })
    return { code, redirect_uri, code_verifier: verifier, nonce }
  } finally {
    server.close()
    server.closeIdleConnections()
  }
}

async function request(send: GoogleFetch, stage: string, url: string, init: RequestInit) {
  let response: Response
  try {
    response = await send(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(requestTimeout) })
  } catch {
    throw new Error(`Google ${stage}时连接失败，请检查网络和 Windows 系统代理后重试。`)
  }
  if (response.status >= 500 || response.status === 429) {
    throw new Error(`Google ${stage}暂时不可用（HTTP ${response.status}），请稍后重试。`)
  }
  // Do not pass through response bodies, codes, credentials or request URLs.
  const data = await response.json().catch(() => {
    throw new Error(`Google ${stage}返回了无效响应，请检查网络和 Windows 系统代理。`)
  })
  if (response.ok) return data
  if (data?.error === 'invalid_client') throw new Error('Google 未接受应用的登录配置，请联系发布者。')
  if (response.status === 401 || data?.error === 'invalid_grant') return undefined
  return null
}

async function exchange(send: GoogleFetch, client: DesktopClient, grant: Record<string, string>) {
  const stage = grant.grant_type === 'refresh_token' ? '刷新登录' : '登录授权'
  const tokens = await request(send, stage, 'https://oauth2.googleapis.com/token', {
    method: 'POST', body: new URLSearchParams({ ...client, ...grant })
  })
  if (tokens === null) throw new Error('Google 未接受授权请求，请核对账号权限后重试。')
  if (!tokens?.access_token) throw new Error(grant.grant_type === 'refresh_token' ? expired :
    'Google 未接受本次登录授权码，请重新登录并在新打开的页面完成授权。')
  return tokens
}

function driveAllowed(scope: unknown) {
  // OAuth permits omitting scope when the grant matches the request.
  return scope === undefined || (typeof scope === 'string' && scope.split(/\s+/).includes(driveScope))
}

async function identity(send: GoogleFetch, token: string, expected: string) {
  const profile = await request(send, '读取账号信息', 'https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: 'Bearer ' + token }
  })
  if (!profile) throw new Error('Google 账号信息授权失败，请重新登录并允许读取邮箱。')
  if (!expected || profile.sub !== expected) throw new Error('Google 授权账号不匹配，请重新登录。')
  if (typeof profile.email !== 'string' || !profile.email)
    throw new Error('Google 未返回邮箱，请重新登录并允许读取邮箱。')
  return profile.email as string
}

export class GoogleAccount {
  private loginController?: AbortController
  private readonly certs: ReturnType<typeof createRemoteJWKSet>
  constructor(private readonly store: Pick<SecretStore, 'get' | 'set' | 'delete'>,
    private readonly open: Browser, private readonly credentials = clientLoader(),
    private readonly send: GoogleFetch) {
    this.certs = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), {
      [customFetch]: send, timeoutDuration: requestTimeout
    })
  }

  private async read(): Promise<Session | undefined> {
    const value = await this.store.get('google')
    if (!value) return
    try {
      const session = JSON.parse(value)
      if (session?.sub && session.email && session.refresh && session.client) return session
    } catch { /* Handle invalid local data without exposing it to IPC. */ }
    throw new Error('本机 Google 登录信息损坏，请重新登录。')
  }

  async status() {
    const session = await this.read()
    return { email: session?.email, ...(session?.driveGranted === false && { driveGranted: false }) }
  }

  async syncIdentity() {
    const session = await this.read()
    if (session?.driveGranted === false) throw new Error(missingDrive)
    return session?.sub
  }

  async login() {
    const controller = this.loginController = new AbortController()
    try {
      const client = await this.credentials()
      const { nonce, ...grant } = await authorize(client.client_id, this.open,
        AbortSignal.any([controller.signal, AbortSignal.timeout(180000)]))
      const tokens = await exchange(this.send, client, { grant_type: 'authorization_code', ...grant })
      const driveGranted = driveAllowed(tokens.scope)
      if (!tokens.id_token) throw new Error('Google 未返回身份凭据，请重新登录并允许读取账号信息。')
      if (!tokens.refresh_token) throw new Error(driveGranted ?
        'Google 未提供离线授权，无法保持登录。请重新登录并完整确认授权。' : missingDrive)
      const verified = await jwtVerify(tokens.id_token, this.certs, {
        algorithms: ['RS256'], issuer: ['https://accounts.google.com', 'accounts.google.com'],
        audience: client.client_id, requiredClaims: ['exp', 'iat', 'sub', 'nonce']
      }).catch(() => { throw new Error('无法验证 Google 身份，请检查网络和系统时间后重试。') })
      const { sub, azp } = verified.payload
      if (!sub || verified.payload.nonce !== nonce || (azp && azp !== client.client_id))
        throw new Error('Google 身份与本次登录请求不匹配，请重新登录。')
      const email = await identity(this.send, tokens.access_token, sub)
      if (controller.signal.aborted) throw new Error('登录已取消。')
      const permission = driveGranted ? {} : { driveGranted: false }
      await this.store.set('google', JSON.stringify({ sub, email, refresh: tokens.refresh_token, client: client.client_id, ...permission }))
      return { email, ...permission }
    } finally {
      this.loginController = undefined
    }
  }

  cancel() { this.loginController?.abort() }
  async logout() { await this.store.delete('google') }

  // Obtain a fresh access token and verify its owner for each user action, including commit.
  async connect() {
    const session = await this.read()
    if (!session) throw new Error('请先在右上角登录 Google 账号。')
    if (session.driveGranted === false) throw new Error(missingDrive)
    const client = await this.credentials(session.client)
    if (session.client !== client.client_id) throw new Error('Google 客户端已更换，请重新登录。')
    const tokens = await exchange(this.send, client, { grant_type: 'refresh_token', refresh_token: session.refresh })
    if (!driveAllowed(tokens.scope)) throw new Error(missingDrive)
    const email = await identity(this.send, tokens.access_token, session.sub)
    if (tokens.refresh_token || email !== session.email) {
      await this.store.set('google', JSON.stringify({ ...session, email, refresh: tokens.refresh_token || session.refresh }))
    }
    return { sub: session.sub, email, drive: new GoogleDrive(tokens.access_token, this.send) }
  }
}
