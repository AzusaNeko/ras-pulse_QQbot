import { randomUUID } from 'node:crypto'
import { mkdir, open, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { maxEnvelopeBytes } from './google-drive'

export function keywordFileName(date = new Date()) {
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-')
  return `Mercari-关键词配置-${day}.json`
}

export function keywordBackupPath(userData: string) {
  return join(userData, 'keyword-backups', keywordFileName().replace('.json', `-${randomUUID()}.json`))
}

export async function readKeywordFile(path: string) {
  if (!/\.json$/i.test(path)) throw new Error('请选择 JSON 文件')
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maxEnvelopeBytes) throw new Error('请选择不超过 5 MB 的普通文件')
    const chunks: Buffer[] = []
    for await (const chunk of file.createReadStream({ end: maxEnvelopeBytes, autoClose: false })) chunks.push(chunk)
    const buffer = Buffer.concat(chunks)
    if (buffer.length > maxEnvelopeBytes) throw new Error('文件不能超过 5 MB')
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer) }
    catch { throw new Error('请使用 UTF-8 编码的 JSON 文件') }
  } finally {
    await file.close()
  }
}

export async function saveKeywordFile(path: string, contents: string, userData: string) {
  if (!/\.json$/i.test(path)) throw new Error('请保存为 .json 文件')
  if (/^(google-desktop|client_secret.*)\.json$/i.test(basename(path)))
    throw new Error('请勿覆盖 Google 客户端凭据，另选文件名。')
  const folder = await realpath(dirname(path))
  if (resolve(folder).toLowerCase() === (await realpath(userData)).toLowerCase())
    throw new Error('请将配置导出到应用数据目录之外，以保护本机存档')
  const temporary = join(folder, `.keywords-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, contents, { flag: 'wx', flush: true })
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

export async function backupKeywords(path: string, contents: string) {
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, contents, { flag: 'wx', flush: true })
  } catch (error) {
    throw new Error(`无法备份，未写入任务。请检查空间及目录权限：${path}`, { cause: error })
  }
}
