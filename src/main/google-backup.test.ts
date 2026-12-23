import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { encryptBackup, openBackup, type Connection } from './google-backup'
import { GoogleDrive, backupName, keyName, type PrivateDrive } from './google-drive'

class Space implements PrivateDrive {
  files = new Map<string, { name: string; data: string }>()
  async list(name: string) {
    return [...this.files].filter(([, file]) => file.name === name)
      .map(([id]) => ({ id, createdTime: new Date().toISOString() }))
  }
  async download(id: string) { return this.files.get(id)!.data }
  async create(name: string, data: string) {
    const id = randomUUID()
    this.files.set(id, { name, data })
    return id
  }
}

const user = (sub = '123', drive = new Space()): Connection => ({ sub, drive, email: 'example@example.test' })
const keywords = JSON.stringify({ format: 'mercari-pulse-keywords', version: 1, tasks: [{ keyword: '相机' }] })
const item = { id: 'm123456', name: '镜头', price: 100, addedAt: 10, status: 'ON_SALE',
  url: 'https://example.test/private', error: 'private-error', lastCheckedAt: 123,
  thumbnail: 'https://user:private@static.mercdn.net/item/thumb.jpg?token=private#private' }

describe('Google 账号加密文件', () => {
  it('同账号换电脑、邮箱变化均可解密，重新加密使用不同随机数，过滤收藏运行字段和 URL 凭据', async () => {
    const drive = new Space()
    const first = user('stable-sub', drive)
    const text = await encryptBackup(first, { keywords, favorites: [item] })
    const second = { ...user('stable-sub', drive), email: 'changed@example.test' }
    const restored = await openBackup(second, text)
    expect(restored.keywords).toEqual(keywords)
    expect(restored.favorites?.[0]).toMatchObject({ name: item.name, url: 'https://jp.mercari.com/item/m123456',
      thumbnail: 'https://static.mercdn.net/item/thumb.jpg' })
    expect(JSON.stringify(restored)).not.toMatch(/private|lastCheckedAt/)
    expect(text).not.toMatch(/stable-sub|相机|镜头|example.test|private/)
    expect(Object.keys(JSON.parse(text))).toEqual(['format', 'version', 'id', 'iv', 'data', 'tag'])
    expect(text).not.toContain(JSON.parse([...drive.files.values()][0].data).key)
    expect(await encryptBackup(second, { keywords, favorites: [item] })).not.toBe(text)
    expect(drive.files.size).toBe(1)
    expect((await openBackup(first, restored.cipher.seal({ keywords }))).favorites).toBeUndefined()
  })

  it('同邮箱不能替代 sub，即使拿到另一个账户空间也拒绝，缺失密钥不会自动补建', async () => {
    const drive = new Space()
    const text = await encryptBackup(user('A', drive), { keywords })
    await expect(openBackup(user('B'), text)).rejects.toThrow('找不到原密钥')
    await expect(openBackup(user('B', drive), text)).rejects.toThrow('账号不匹配')
    drive.files.clear()
    await expect(openBackup(user('A', drive), text)).rejects.toThrow('找不到原密钥')
    expect(drive.files.size).toBe(0)
    await encryptBackup(user('A', drive), { keywords })
    await expect(openBackup(user('A', drive), text)).rejects.toThrow('找不到原密钥')
  })

  it('拒绝明文、改版本、替换密文、认证标签、随机数和混入明文字段', async () => {
    const account = user()
    const text = await encryptBackup(account, { keywords })
    const envelope = JSON.parse(text)
    const flip = (s: string) => (s.startsWith('A') ? 'B' : 'A') + s.slice(1)
    for (const patch of [{ version: 1 }, { tasks: [] }, { data: flip(envelope.data) }, { tag: flip(envelope.tag) },
      { iv: flip(envelope.iv) }, { id: '..' }, { id: undefined }, { tag: '' }]) {
      await expect(openBackup(account, JSON.stringify({ ...envelope, ...patch }))).rejects.toThrow()
    }
    for (const value of [keywords, '{}', 'broken', 'null', JSON.stringify({ subscriptions: [] })])
      await expect(openBackup(account, value)).rejects.toThrow()
  })

  it('新密钥写入后回读校验失败则不生成文件', async () => {
    const account = user()
    vi.spyOn(account.drive, 'download').mockResolvedValueOnce('{}')
    await expect(encryptBackup(account, { keywords })).rejects.toThrow('密钥未能验证')
  })

  it('并发首次导出产生的各把密钥均可用', async () => {
    const account = user()
    const files = await Promise.all([encryptBackup(account, { keywords }), encryptBackup(account, { keywords })])
    expect(JSON.parse(files[0]).id).not.toBe(JSON.parse(files[1]).id)
    for (const text of files) expect((await openBackup(account, text)).keywords).toBe(keywords)
  })
})

afterEach(() => vi.unstubAllGlobals())

describe('Drive REST 适配器', () => {
  const drive = new GoogleDrive('test-access', (url, init) => fetch(url, init))
  it('分页查找仅应用私有空间，上传指定父目录', async () => {
    const file = { id: 'test_id', createdTime: new Date().toISOString() }
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ files: [], nextPageToken: 'next' }))
      .mockResolvedValueOnce(Response.json({ files: [file] })).mockResolvedValueOnce(Response.json({ id: 'test_id' }))
    vi.stubGlobal('fetch', fetcher)
    expect(await drive.list(keyName)).toEqual([file])
    expect(await drive.create(backupName, '{}')).toBe(file.id)
    const params = new URL(fetcher.mock.calls[1][0]).searchParams
    expect(params.get('pageToken')).toBe('next')
    expect(params.get('spaces')).toBe('appDataFolder')
    expect(params.get('q')).toContain(keyName)
    expect(fetcher.mock.calls[2][1].body).toContain('"parents":["appDataFolder"]')
    expect(fetcher.mock.calls[2][1].headers.Authorization).toBe('Bearer test-access')
    expect(fetcher.mock.calls[2][0]).not.toContain('test-access')
  })

  it('拒绝超限下载，离线、授权和配额错误不会泄露令牌或响应', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response('oversized'))
      .mockRejectedValueOnce(new Error('test-access')).mockResolvedValueOnce(new Response('secret', { status: 401 }))
      .mockResolvedValueOnce(new Response('secret', { status: 403 }))
    vi.stubGlobal('fetch', fetcher)
    await expect(drive.download('id', 2)).rejects.toThrow('过大')
    await expect(drive.list(keyName)).rejects.toThrow('检查网络')
    await expect(drive.list(keyName)).rejects.toThrow('授权已失效')
    await expect(drive.list(keyName)).rejects.toThrow('配额')
  })
})
