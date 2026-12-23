import { get } from 'node:http'
import { createHash } from 'node:crypto'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, expect, it, vi } from 'vitest'
import { authorize, driveScope, GoogleAccount } from './google-auth'

const credentials = async () => ({ client_id: 'sample.apps.googleusercontent.com', client_secret: 'fake-secret' })
function local(url: string, retries = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    get(url, { agent: false }, response => {
      response.resume()
      response.on('end', () => resolve(response.statusCode!))
    }).on('error', (error: NodeJS.ErrnoException) => {
      // Windows can time out the first loopback connect while test workers
      // are starting. Retry only failed connects, never a delivered callback.
      if (error.code === 'ETIMEDOUT' && error.syscall === 'connect' && retries > 0)
        setTimeout(() => resolve(local(url, retries - 1)), 100)
      else reject(error)
    })
  })
}
const email = 'demo@example.test'
const saved = JSON.stringify({ refresh: 'test-refresh', email, client: 'sample.apps.googleusercontent.com', sub: '123' })
function storage(initial?: string) {
  let value = initial
  return {
    get: async () => value,
    set: async (_key: string, next: string) => { value = next },
    delete: async () => { value = undefined }
  }
}
afterEach(() => vi.unstubAllGlobals())

it('未配置桌面凭据时可查看本机登录状态，点登录后提示文件位置且不打开浏览器', async () => {
  vi.resetModules()
  vi.doMock('node:fs/promises', () => ({ readFile: async () => { throw new Error('ENOENT') } }))
  try {
    const { GoogleAccount: UnconfiguredAccount } = await import('./google-auth')
    const open = vi.fn()
    const account = new UnconfiguredAccount(storage(), open, undefined, vi.fn())
    await expect(account.status()).resolves.toEqual({ email: undefined })
    await expect(account.login()).rejects.toThrow('google-desktop.json')
    expect(open).not.toHaveBeenCalled()
  } finally {
    vi.doUnmock('node:fs/promises')
    vi.resetModules()
  }
})

it('使用真实回环与 PKCE，拒绝错误 state，校验签名、nonce 和身份后只持久化刷新凭据', async () => {
  const keys = await generateKeyPair('RS256')
  const jwk = await exportJWK(keys.publicKey)
  const store = storage()
  let params!: URLSearchParams
  let grant!: URLSearchParams
  let invalid = ''
  let wrongState = 0
  const open = async (url: string) => {
    params = new URL(url).searchParams
    const callback = params.get('redirect_uri')!
    wrongState = await local(callback + '?state=wrong&code=bad', 3)
    await local(callback + '?code=sample&state=' + params.get('state'), 3)
  }
  const sent: string[] = []
  const viaSystem = async (url: string, init: RequestInit) => {
    sent.push(new URL(url).pathname)
    if (url.endsWith('/certs')) return Response.json({ keys: [{ ...jwk, kid: 'mock' }] })
    if (url.endsWith('/userinfo')) return Response.json({ sub: '123', email })
    grant = init.body as URLSearchParams
    const id = await new SignJWT({ nonce: invalid === 'nonce' ? 'wrong' : params.get('nonce') })
      .setProtectedHeader({ alg: 'RS256', kid: 'mock' }).setSubject('123')
      .setIssuer('https://accounts.google.com').setIssuedAt().setExpirationTime('2m')
      .setAudience(invalid === 'aud' ? 'other' : params.get('client_id')!).sign(keys.privateKey)
    return Response.json({ id_token: id, access_token: 'sample-access', refresh_token: 'sample-refresh', scope: driveScope })
  }
  const direct = vi.fn().mockRejectedValue(new Error('UND_ERR_CONNECT_TIMEOUT'))
  vi.stubGlobal('fetch', direct)
  const account = new GoogleAccount(store, open, credentials, viaSystem)
  await expect(account.login()).resolves.toEqual({ email })
  expect(sent).toEqual(['/token', '/oauth2/v3/certs', '/v1/userinfo'])
  expect(direct).not.toHaveBeenCalled()
  expect(wrongState).toBe(400)
  expect(params.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/)
  expect(params.get('scope')).toBe('openid email profile ' + driveScope)
  expect(params.get('code_challenge_method')).toBe('S256')
  expect(params.get('code_challenge')).toBe(createHash('sha256').update(grant.get('code_verifier')!).digest('base64url'))
  expect(grant.get('redirect_uri')).toBe(params.get('redirect_uri'))
  expect(grant.get('code')).toBe('sample')
  expect(params.has('client_secret')).toBe(false)
  const first = await store.get()
  expect(first).not.toMatch(/sample-access|fake-secret/)
  expect(first).toContain('sample-refresh')
  for (invalid of ['nonce', 'aud']) {
    await expect(account.login()).rejects.toThrow()
    expect(await store.get()).toBe(first)
  }
  await account.logout()
  await expect(account.connect()).rejects.toThrow('请先')
})

it('只允许登录时保留已校验身份，阻止 Drive 访问，补授应用专用数据后恢复', async () => {
  const keys = await generateKeyPair('RS256')
  const jwk = await exportJWK(keys.publicKey)
  const store = storage()
  let params!: URLSearchParams
  let scope = 'openid email profile'
  const open = async (url: string) => {
    params = new URL(url).searchParams
    await local(params.get('redirect_uri') + '?code=sample&state=' + params.get('state'), 3)
  }
  const send = vi.fn(async (url: string) => {
    if (url.endsWith('/certs')) return Response.json({ keys: [{ ...jwk, kid: 'test' }] })
    if (url.endsWith('/userinfo')) return Response.json({ sub: '123', email })
    const id = await new SignJWT({ nonce: params.get('nonce') }).setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer('https://accounts.google.com').setSubject('123').setAudience(params.get('client_id')!)
      .setIssuedAt().setExpirationTime('2m').sign(keys.privateKey)
    return Response.json({ access_token: 'sample', refresh_token: 'offline', id_token: id, scope })
  })
  const account = new GoogleAccount(store, open, credentials, send)
  expect(await account.login()).toEqual({ email, driveGranted: false })
  const reopened = new GoogleAccount(store, open, credentials, send)
  expect(await reopened.status()).toEqual({ email, driveGranted: false })
  const count = send.mock.calls.length
  await expect(reopened.connect()).rejects.toThrow('尚未授权 Google Drive')
  await expect(reopened.syncIdentity()).rejects.toThrow('尚未授权 Google Drive')
  expect(send).toHaveBeenCalledTimes(count)
  scope += ' ' + driveScope
  expect(await reopened.login()).toEqual({ email })
  expect(await reopened.syncIdentity()).toBe('123')
  expect((await reopened.connect()).sub).toBe('123')
})

it('首次登录区分授权码、离线授权和身份凭据错误，保留已有会话', async () => {
  const store = storage(saved)
  const open = async (url: string) => {
    const query = new URL(url).searchParams
    await local(query.get('redirect_uri') + '?code=sample&state=' + query.get('state'), 3)
  }
  const send = vi.fn().mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ access_token: 'sample', scope: driveScope, id_token: 'test' }))
    .mockResolvedValueOnce(Response.json({ access_token: 'sample', scope: driveScope, refresh_token: 'test' }))
  const account = new GoogleAccount(store, open, credentials, send)
  for (const reason of ['授权码', '离线授权', '身份凭据']) {
    await expect(account.login()).rejects.toThrow(reason)
    expect(await store.get()).toBe(saved)
  }
})

it('取消登录会关闭本机回调', async () => {
  const controller = new AbortController()
  let redirect = ''
  await expect(authorize('test', async url => {
    redirect = new URL(url).searchParams.get('redirect_uri')!
    controller.abort()
  }, controller.signal)).rejects.toThrow('取消')
  await expect(local(redirect)).rejects.toThrow()
})

it('未登录不访问网络，刷新授权失败和离线保留原本机数据并隐藏错误正文', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ error: 'invalid_grant', detail: 'secret' }, { status: 400 }))
    .mockRejectedValueOnce(new Error('private token'))
  vi.stubGlobal('fetch', fetcher)
  const empty = new GoogleAccount(storage(), vi.fn(), credentials, fetcher)
  await expect(empty.connect()).rejects.toThrow('登录')
  expect(fetcher).not.toHaveBeenCalled()
  const store = storage(saved)
  const account = new GoogleAccount(store, vi.fn(), credentials, fetcher)
  await expect(account.connect()).rejects.toThrow('授权已失效')
  await expect(account.connect()).rejects.toThrow('检查网络')
  expect(await store.get()).toBe(saved)
  expect(await account.status()).toEqual({ email })
})

it('刷新后重新核对 Google UserInfo 的 sub 和 Drive 授权范围', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ access_token: 'test', scope: 'openid' }))
    .mockResolvedValueOnce(Response.json({ access_token: 'test', scope: driveScope }))
    .mockResolvedValueOnce(Response.json({ email, sub: 'wrong' }))
    .mockResolvedValueOnce(Response.json({ access_token: 'test', scope: driveScope }))
    .mockResolvedValueOnce(Response.json({ email, sub: '123' }))
  vi.stubGlobal('fetch', fetcher)
  const account = new GoogleAccount(storage(saved), vi.fn(), credentials, fetcher)
  await expect(account.connect()).rejects.toThrow('授权')
  await expect(account.connect()).rejects.toThrow('授权')
  expect((await account.connect()).sub).toBe('123')
  expect(fetcher.mock.calls[0][1].body.get('grant_type')).toBe('refresh_token')
})

it('刷新、查询、下载和上传使用同一网络通道，直连超时不影响备份', async () => {
  const direct = vi.fn().mockRejectedValue(new Error('UND_ERR_CONNECT_TIMEOUT'))
  vi.stubGlobal('fetch', direct)
  const viaSystem = vi.fn()
    .mockResolvedValueOnce(Response.json({ access_token: 'access', scope: driveScope }))
    .mockResolvedValueOnce(Response.json({ email, sub: '123' }))
    .mockResolvedValueOnce(Response.json({ files: [] }))
    .mockResolvedValueOnce(new Response('contents'))
    .mockResolvedValueOnce(Response.json({ id: 'file' }))
  const account = new GoogleAccount(storage(saved), vi.fn(), credentials, viaSystem)
  const { drive } = await account.connect()
  expect(await drive.list('test')).toEqual([])
  expect(await drive.download('file', 64)).toBe('contents')
  expect(await drive.create('test', 'contents')).toBe('file')
  expect(viaSystem.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/token', '/v1/userinfo', '/drive/v3/files', '/drive/v3/files/file', '/upload/drive/v3/files'
  ])
  expect(direct).not.toHaveBeenCalled()
})

it('区分网络、配置、服务端和账号信息错误，保留原有登录且不展示响应正文', async () => {
  const store = storage(saved)
  const send = vi.fn()
    .mockRejectedValueOnce(new Error('private value'))
    .mockResolvedValueOnce(Response.json({ error: 'invalid_client', detail: 'private value' }, { status: 401 }))
    .mockResolvedValueOnce(new Response('private value', { status: 503 }))
    .mockResolvedValueOnce(Response.json({ access_token: 'example', scope: driveScope }))
    .mockResolvedValueOnce(new Response('private value'))
  const account = new GoogleAccount(store, vi.fn(), credentials, send)
  for (const text of ['刷新登录时连接失败', '登录配置', 'HTTP 503', '读取账号信息返回了无效响应']) {
    const reason = await account.connect().catch(error => error.message)
    expect(reason).toContain(text)
    expect(reason).not.toContain('private value')
    expect(await store.get()).toBe(saved)
  }
})
