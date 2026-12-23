// Build-time only. Hash exactly what NSIS embeds, including the separately
// signed uninstaller. No unpacked application or credentials needed as input.
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

async function manifest(folder, output, uninstaller) {
  const entries = []
  async function add(name, file) {
    if (/[\r\n]/.test(name) || !fs.statSync(file).size && /(^|[\\/])(.*\.exe|app\.asar)$/i.test(name)) {
      throw Error('Invalid installation file: ' + name)
    }
    const hash = createHash('sha256')
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
    entries.push(hash.digest('base64') + ' ' + name.replaceAll('/', '\\'))
  }
  for (const name of fs.readdirSync(folder, { recursive: true })) {
    const file = path.join(folder, name)
    if (fs.lstatSync(file).isFile()) await add(name, file)
  }
  if (uninstaller) await add('Uninstall Mercari Pulse.exe', uninstaller)
  fs.writeFileSync(output, entries.join('\n'))
}

async function main([source, input, output, uninstaller]) {
  if (source === '--folder') return manifest(input, output)
  if (source !== '--archive' || !uninstaller) throw Error('Expected --archive <7z> <output> <uninstaller>')
  const sevenZip = await require('app-builder-lib/out/toolsets/7zip').getPath7za()
  const dir = fs.mkdtempSync(path.join(path.dirname(output), 'nsis-manifest-'))
  try {
    execFileSync(sevenZip, ['x', '-y', '-o' + dir, input], { windowsHide: true })
    await manifest(dir, output, uninstaller)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
if (require.main === module) main(process.argv.slice(2))
module.exports = manifest
