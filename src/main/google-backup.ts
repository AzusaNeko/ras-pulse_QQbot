import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { FavoriteItem } from '../shared/types'
import { keyName, maxEnvelopeBytes, validId, type PrivateDrive } from './google-drive'
import { buildMercariItemUrl, isMercariShopsItem, isSupportedMercariImageUrl, MERCARI_SHOPS_ITEM_TYPE } from './mercari-item-url'

const format = 'mercari-pulse-encrypted'
const version = 2
const payloadLimit = 12 * 1024 * 1024
const invalid = '文件损坏或已被修改，请选择完整的加密备份。'
const missing = '当前 Google 账号找不到原密钥。请核对账号和客户端，密钥丢失后无法恢复原文件。'
const oversized = '备份过大，请减少任务或取消包含收藏后重试。'
export type Connection = { sub: string; email: string; drive: PrivateDrive }
export type BackupData = { keywords: string; favorites?: FavoriteItem[] }
export type BackupCipher = { seal(data: BackupData): string }

function favorites(rows: FavoriteItem[]) {
  if (!Array.isArray(rows) || rows.length > 10000) throw new Error('收藏列表无效或超过 10000 件。')
  return rows.map(row => {
    if (!row || typeof row.id !== 'string' || !/^[\w-]{1,128}$/.test(row.id) ||
      typeof row.name !== 'string' || row.name.length > 4096 || typeof row.status !== 'string' ||
      row.status.length > 100 || !Number.isSafeInteger(row.price) || row.price < 0 ||
      !Number.isSafeInteger(row.addedAt) || row.addedAt < 0) throw new Error('收藏商品信息无效。')
    const itemType = isMercariShopsItem(row) ? MERCARI_SHOPS_ITEM_TYPE : undefined
    let thumbnail = ''
    if (isSupportedMercariImageUrl(row.thumbnail)) {
      const url = new URL(row.thumbnail)
      if (url.protocol === 'https:' && !url.port) thumbnail = url.origin + url.pathname
    }
    return {
      id: row.id, name: row.name, price: row.price, status: row.status, addedAt: row.addedAt,
      itemType, isAuction: typeof row.isAuction === 'boolean' ? row.isAuction : undefined,
      thumbnail, url: buildMercariItemUrl({ id: row.id, itemType })
    }
  })
}

function decode(text: unknown, length?: number) {
  if (typeof text !== 'string' || !text) throw new Error(invalid)
  const bytes = Buffer.from(text, 'base64url')
  if (bytes.toString('base64url') !== text || (length && bytes.length !== length)) throw new Error(invalid)
  return bytes
}

// Resolve IDs only inside this user's appDataFolder. A concurrent first export
// on another device may create a second key. Each file references its exact key.
async function loadKey({ drive }: Connection, reference?: string) {
  const files = await drive.list(keyName)
  const id = reference ?? files[0]?.id
  if (!id) {
    const key = randomBytes(32)
    const contents = JSON.stringify({ key: key.toString('base64url') })
    const created = await drive.create(keyName, contents)
    if (await drive.download(created, 1024) !== contents) throw new Error('云端密钥未能验证，已停止导出。')
    return { id: created, key }
  }
  if (!files.some(file => file.id === id)) throw new Error(missing)
  const raw = await drive.download(id, 1024)
  try { return { id, key: decode(JSON.parse(raw).key, 32) } }
  catch { throw new Error(missing) }
}

function context(id: string, sub: string) {
  return Buffer.from(JSON.stringify([format, version, id, sub]))
}

function cipher(id: string, key: Buffer, sub: string): BackupCipher {
  return {
    seal({ keywords, favorites: items }) {
      const raw = JSON.stringify({ keywords: JSON.parse(keywords), favorites: items && favorites(items) })
      if (Buffer.byteLength(raw) > payloadLimit) throw new Error(oversized)
      const iv = randomBytes(12)
      const aes = createCipheriv('aes-256-gcm', key, iv)
      aes.setAAD(context(id, sub))
      const encrypted = Buffer.concat([aes.update(gzipSync(raw)), aes.final()])
      const text = JSON.stringify({ format, version, id, iv: iv.toString('base64url'),
        data: encrypted.toString('base64url'), tag: aes.getAuthTag().toString('base64url') })
      if (text.length > maxEnvelopeBytes) throw new Error(oversized)
      return text
    }
  }
}

export async function encryptBackup(account: Connection, data: BackupData) {
  const { id, key } = await loadKey(account)
  return cipher(id, key, account.sub).seal(data)
}

export async function openBackup(account: Connection, text: string) {
  if (Buffer.byteLength(text) > maxEnvelopeBytes) throw new Error(oversized)
  let envelope
  try { envelope = JSON.parse(text) } catch { throw new Error(invalid) }
  if (envelope?.format !== format || envelope.version !== version)
    throw new Error('仅接受本应用的账号加密文件。旧明文和完整存档无法验证归属，请在原电脑重新导出。')
  if (!validId(envelope.id) || Object.keys(envelope).sort().join() !== 'data,format,id,iv,tag,version') throw new Error(invalid)
  const { id, key } = await loadKey(account, envelope.id)
  try {
    const aes = createDecipheriv('aes-256-gcm', key, decode(envelope.iv, 12))
    aes.setAAD(context(id, account.sub))
    aes.setAuthTag(decode(envelope.tag, 16))
    const raw = Buffer.concat([aes.update(decode(envelope.data)), aes.final()])
    const data = JSON.parse(gunzipSync(raw, { maxOutputLength: payloadLimit }).toString('utf8'))
    return { keywords: JSON.stringify(data.keywords), favorites: data.favorites === undefined ? undefined : favorites(data.favorites),
      cipher: cipher(id, key, account.sub) }
  } catch { throw new Error('账号不匹配、文件被修改或密钥无效，未导入。') }
}
