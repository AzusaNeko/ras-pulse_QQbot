import { readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import asar from '@electron/asar'
import { bundledClientFile, desktopClientFile, readDesktopClient } from '../src/main/google-client.ts'

// Only the build machine needs a desktop OAuth file. No user sessions,
// arbitrary JSON keys or publisher-specific paths are included in app.asar.
async function clientData() {
  const source = process.env.MERCARI_GOOGLE_CLIENT_FILE || desktopClientFile
  return JSON.stringify({ installed: await readDesktopClient(source) })
}

export async function beforePack({ packager }) {
  const file = join(packager.projectDir, bundledClientFile)
  await writeFile(file, await clientData(), { flag: 'wx', mode: 0o600 })
}

export async function afterPack({ packager, appOutDir }) {
  const file = join(packager.projectDir, bundledClientFile)
  try {
    const archive = join(appOutDir, 'resources', 'app.asar')
    const expected = await readFile(file, 'utf8')
    const actual = asar.extractFile(archive, bundledClientFile).toString('utf8')
    if (actual !== expected || actual !== await clientData()) throw new Error()
    if (asar.listPackage(archive).some(path =>
      /(?:^|[\\/])(?:google-desktop\.json|client_secret[^\\/]*\.json|google-session\.dat|state\.json)$/i.test(path)
    )) throw new Error()
    console.log('Google 桌面应用配置已校验，未打包发布者的原始文件或登录存档。')
  } catch {
    throw new Error('Google 客户端打包检查失败，请核对桌面应用配置并重新打包。')
  } finally {
    await unlink(file)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await clientData()
    console.log('Google 桌面应用配置格式正确。请确保这是专供 Mercari Pulse 分发的桌面客户端。')
  } catch (error) {
    console.error(error.message)
    console.error('请在发布电脑配置一次桌面应用，详见 docs/google-drive.md。默认目录为 ' + dirname(desktopClientFile))
    process.exitCode = 1
  }
}
