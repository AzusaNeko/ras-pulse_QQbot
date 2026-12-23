// Windows only. No registry, network, real profile, installer or application.
const { spawn, spawnSync } = require('node:child_process')
const { join, dirname } = require('node:path')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const root = fs.mkdtempSync(join(__dirname, '..', 'node_modules', 'upgrade-test-'))
const script = join(root, 'plugins', 'upgrade.ps1')
const payload = join(root, 'plugins', 'payload')
const target = join(root, "测试 [A] O'Brien", 'Mercari Pulse')
const profile = join(root, 'Roaming', 'Mercari Pulse')
const alternate = join(root, 'Roaming', 'mercari-pulse')
const backups = join(root, 'Roaming', 'Mercari Pulse Backups')
const exe = 'Mercari Pulse.exe'
const archive = 'resources/app.asar'
const uninstall = 'Uninstall Mercari Pulse.exe'
const shell = join(process.env.SystemRoot, 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const options = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']
const image = fs.readFileSync(join(process.env.SystemRoot, 'System32', 'cmd.exe'))
const app = join(target, exe)
const size = Math.ceil((image.length + 3) / 1024)
const command = mode => [...options, '-File', script, '-Target', target, '-Roaming', dirname(profile),
  '-Mode', mode, '-SizeKB', String(size)]
function write(path, contents) {
  fs.mkdirSync(dirname(path), { recursive: true })
  fs.writeFileSync(path, contents)
}
const read = path => fs.readFileSync(path, 'utf8')
function run(expected, mode = 'Upgrade', ...args) {
  const result = spawnSync(shell, [...command(mode), ...args], { windowsHide: true, timeout: 35000, encoding: 'utf8' })
  assert.equal(result.status, expected, JSON.stringify(result))
}

async function exercise() {
  write(script, read(join(__dirname, 'installer-upgrade.ps1')).replace('$wait = 30', '$wait = 3'))
  for (const name of [exe, archive, uninstall]) write(join(payload, name), name === exe ? image : 'new')
  await require('./installer-manifest.cjs')(payload, join(dirname(script), 'payload.sha256'))
  run(0, 'New')
  assert.deepEqual(fs.readFileSync(app), image)
  assert(!fs.existsSync(backups))
  run(20, 'New')
  write(join(target, 'personal.txt'), 'unrelated')
  write(join(target, archive), 'old')
  write(join(profile, 'state.json'), '{"fixture":true}')
  write(join(profile, 'qqbot-secret.dat'), 'simulated ciphertext')
  write(join(profile, 'keyword-backups', 'example.json'), 'fixture')
  write(join(profile, 'Cache', 'temp'), 'ignore')
  write(backups, 'blocked')
  run(23)
  assert.equal(read(join(target, archive)), 'old')
  assert.equal(read(join(profile, 'state.json')), '{"fixture":true}')
  fs.unlinkSync(backups)
  fs.renameSync(join(payload, archive), join(payload, 'missing'))
  run(24)
  fs.renameSync(join(payload, 'missing'), join(payload, archive))
  for (const [name, broken] of [[archive, 'ne'], [uninstall, ''], [archive, 'bad']]) {
    write(join(payload, name), broken)
    run(24)
    assert.equal(read(join(target, archive)), 'old')
    assert(!fs.existsSync(backups))
    write(join(payload, name), 'new')
  }

  // A copied Windows utility is an actual mapped executable. It exits by itself.
  write(app, 'unexpected product')
  run(20)
  write(app, image)
  const token = '1'.repeat(32)
  const marker = join(profile, 'installer-' + token + '.quit')
  const fake = spawn(app, ['/d', '/q'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
  const closed = once(fake, 'exit')
  await once(fake, 'spawn')
  try {
    run(21)
    assert.equal(fake.exitCode, null)
    assert.equal(read(join(target, archive)), 'old')
    assert(!fs.existsSync(backups))
    // Simulate the user selecting tray Exit while the helper is waiting.
    const helper = spawn(shell, command('Upgrade'), { windowsHide: true })
    const done = once(helper, 'exit')
    await delay(1200)
    fake.stdin.end('exit\r\n')
    assert.equal((await done)[0], 0)
    assert.equal(read(join(target, archive)), 'new')
  } finally {
    if (!fake.stdin.writableEnded) fake.stdin.end('exit\r\n')
    await closed
  }

  write(join(profile, 'installer-ready.json'), JSON.stringify({ exe: app, token }))
  run(0, 'Upgrade', '-Silent')
  assert(!fs.existsSync(marker))
  const first = join(backups, fs.readdirSync(backups)[0])
  assert.equal(read(join(first, 'state.json')), '{"fixture":true}')
  assert.equal(read(join(first, 'qqbot-secret.dat')), 'simulated ciphertext')
  assert.equal(read(join(first, 'keyword-backups', 'example.json')), 'fixture')
  assert(!fs.existsSync(join(first, 'Cache')))
  assert.equal(read(join(target, archive)), 'new')
  assert.equal(read(join(target, 'personal.txt')), 'unrelated')
  write(join(profile, 'state.json'), 'second')
  run(0)
  assert(fs.existsSync(marker))
  assert.equal(fs.readdirSync(backups).length, 3)
  assert.equal(read(join(first, 'state.json')), '{"fixture":true}')

  fs.unlinkSync(marker)
  write(join(alternate, 'state.json'), 'alternate')
  write(join(alternate, 'installer-ready.json'), JSON.stringify({ exe: app, token }))
  write(join(profile, 'installer-ready.json'), JSON.stringify({ exe: app + '.other', token }))
  run(0)
  assert(!fs.existsSync(marker))
  assert(fs.existsSync(join(alternate, 'installer-' + token + '.quit')))
  const extra = fs.readdirSync(backups).find(p => p.endsWith('-mercari-pulse'))
  assert.equal(read(join(backups, extra, 'state.json')), 'alternate')
  assert.equal(fs.readdirSync(backups).length, 5)

  // Deterministically fail during publication in this isolated copy only.
  write(join(target, archive), 'restore me')
  const publish = '$files::Move($item.New, $item.Path)'
  write(script, read(script).replace(publish, "if ($item.Path -eq $program) { throw 'fixture' }\n" + publish))
  run(25)
  assert.deepEqual(fs.readFileSync(app), image)
  assert.equal(read(join(target, archive)), 'restore me')
  assert.equal(read(join(target, 'personal.txt')), 'unrelated')
  assert(!fs.readdirSync(target, { recursive: true }).some(p => /\.(new|previous)-/.test(p)))
  fs.renameSync(target, target + '-saved')
  run(25, 'New')
  assert.deepEqual(fs.readdirSync(target), [])
  console.log('Isolated Windows installer checks passed')
}
exercise().finally(async () => {
  await delay(100)
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})
