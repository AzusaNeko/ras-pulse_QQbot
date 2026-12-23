// Compile both builder passes against inert files. Never run either output.
// node scripts/test-installer-nsis.cjs <makensis.exe> <x86-unicode-plugin-dir> <7za.exe>
const fs = require('node:fs')
const assert = require('node:assert/strict')
const { dirSize } = require('builder-util')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const { once } = require('node:events')
const { NsisScriptGenerator } = require('app-builder-lib/out/targets/nsis/nsisScriptGenerator')
const { LangConfigurator, createAddLangsMacro, addCustomMessageFileInclude } = require('app-builder-lib/out/targets/nsis/nsisLang')
const { nsisTemplatesDir } = require('app-builder-lib/out/targets/nsis/nsisUtil')
const project = path.resolve(__dirname, '..')
const [compiler, plugins, sevenZip] = process.argv.slice(2)
process.env.ELECTRON_BUILDER_7ZIP_PATH = sevenZip
const dir = fs.mkdtempSync(path.join(project, 'node_modules', 'nsis-test-'))
process.env.TMP = process.env.TEMP = dir

async function compile() {
  const arch = 'x86-unicode'
  const header = new NsisScriptGenerator()
  header.include(path.join(nsisTemplatesDir, 'include', 'StdUtils.nsh'))
  header.addIncludeDir(path.join(nsisTemplatesDir, 'include'))
  header.addPluginDir(arch, plugins)
  header.flags(['updated', 'force-run', 'keep-shortcuts', 'no-desktop-shortcut', 'delete-app-data', 'allusers', 'currentuser'])
  const langs = new LangConfigurator({})
  createAddLangsMacro(header, langs)
  for (const file of ['messages.yml', 'assistedMessages.yml']) {
    await addCustomMessageFileInclude(file, { getTempFile: () => path.join(dir, file + '.nsh') }, header, langs)
  }
  header.include(path.resolve(__dirname, 'installer.nsh'))
  const script = header.build() + fs.readFileSync(path.join(nsisTemplatesDir, 'installer.nsi'), 'utf8')
  const dummy = path.join(dir, 'empty.txt')
  fs.writeFileSync(dummy, 'inert test stub')
  const defs = {
    PROJECT_DIR: project, PRODUCT_NAME: 'Installer Fixture', PRODUCT_FILENAME: 'Installer Fixture',
    APP_FILENAME: 'Installer Fixture', APP_ID: 'dummy.invalid', APP_GUID: 'dummy.invalid',
    APP_PACKAGE_NAME: 'dummy', VERSION: '1.2.3', APP_DESCRIPTION: 'dummy', SHORTCUT_NAME: 'dummy',
    UNINSTALL_APP_KEY: 'dummy.invalid', UNINSTALL_DISPLAY_NAME: 'dummy',
    INSTALL_MODE_PER_ALL_USERS_REQUIRED: '', MULTIUSER_INSTALLMODE_ALLOW_ELEVATION: '',
    allowToChangeInstallationDirectory: '', APP_64: dummy, APP_64_UNPACKED_SIZE: '1',
    UNINSTALLER_OUT_FILE: dummy, COMPRESSION_METHOD: '7z', COMPRESS: 'auto',
    APP_INSTALLER_STORE_FILE: 'dummy\\installer.exe'
  }
  await simulate(header, defs)
  for (const pass of ['uninstaller', 'installer']) {
    const result = spawnSync(compiler, ['/V2', '/WX', '/INPUTCHARSET', 'UTF8', '-XUnicode true',
      '-XOutFile "' + path.join(dir, pass + '.exe') + '"', ...Object.entries(defs).map(([k, v]) => '-D' + k + '=' + v),
      ...(pass === 'uninstaller' ? ['-DBUILD_UNINSTALLER'] : []), '-'],
    { cwd: nsisTemplatesDir, input: script, encoding: 'utf8', windowsHide: true })
    if (result.status !== 0) throw result.error || Error(result.stdout + result.stderr)
    console.log(pass + ' compiled')
  }
}

// The only executable we run is this isolated harness. It has no registry,
// shortcut, cache, elevation, application launch or uninstall instructions.
async function simulate(header, defs) {
  const source = path.join(dir, 'content')
  const target = path.join(dir, 'Mercari Pulse')
  const archive = path.join(dir, 'fixture.7z')
  const fixture = path.join(dir, 'exercise.exe')
  for (const folder of [source, target]) {
    fs.mkdirSync(path.join(folder, 'resources'), { recursive: true })
    fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), path.join(folder, 'Mercari Pulse.exe'))
    fs.writeFileSync(path.join(folder, 'resources', 'app.asar'), Buffer.alloc(folder === source ? 15001 : 10))
  }
  fs.writeFileSync(path.join(target, 'Uninstall Mercari Pulse.exe'), 'dummy')
  const zipped = spawnSync(sevenZip, ['a', '-t7z', archive, '.'], { cwd: source, windowsHide: true })
  assert.equal(zipped.status, 0)
  defs.APP_64 = archive
  defs.PRODUCT_FILENAME = 'Mercari Pulse'
  defs.APP_64_UNPACKED_SIZE = Math.ceil(await dirSize(source) / 1024)
  const util = fs.readFileSync(path.join(__dirname, 'nsis', 'installUtil.nsh'), 'utf8')
    .replace(/SetShellVarContext current[\s\S]*?ReadRegStr \$previousVersion[^\n]+/, [
      'StrCpy $profileRoot "$EXEDIR\\Roaming"',
      'StrCpy $0 "$INSTDIR"',
      'StrCpy $1 \'\"$INSTDIR\\Uninstall Mercari Pulse.exe\" /$2\'',
      'StrCpy $previousVersion "0.4.86"'
    ].join('\n'))
  assert.doesNotMatch(util, /ReadRegStr|\$APPDATA/)
  const harness = [header.build(), 'RequestExecutionLevel user', 'SilentInstall silent',
    '!include "common.nsh"', '!include "LogicLib.nsh"', '!include "extractAppPackage.nsh"',
    'Var installMode', 'Var appExe', util, 'Section', 'InitPluginsDir',
    'StrCpy $INSTDIR "$EXEDIR\\Mercari Pulse"', 'StrCpy $appExe "$INSTDIR\\Mercari Pulse.exe"',
    'StrCpy $installMode "CurrentUser"', 'StrCpy $2 "currentuser"',
    '${If} ${isForAllUsers}', 'StrCpy $installMode "all"', 'StrCpy $2 "allusers"', '${EndIf}',
    '${If} ${isForceRun}', 'StrCpy $2 "invalid"', '${EndIf}', 'Call verifyInstallLocation',
    '${If} ${isKeepShortcuts}', '!insertmacro probeAppImage', 'SetErrorLevel 0', 'StrCmp $0 -1 0 +2', 'SetErrorLevel 32', 'Quit', '${EndIf}',
    '!include "' + path.join(__dirname, 'nsis', 'deploy.nsh') + '"', 'SectionEnd'].join('\n')
  const result = spawnSync(compiler, ['/V2', '/INPUTCHARSET', 'UTF8', '-XUnicode true', '-XOutFile "' + fixture + '"',
    ...Object.entries(defs).map(([k, v]) => '-D' + k + '=' + v), '-'],
  { cwd: nsisTemplatesDir, input: harness, encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) throw result.error || Error(result.stdout + result.stderr)
  function exercise(flag) {
    return spawnSync(fixture, ['--updated', flag], { cwd: dir, windowsHide: true, timeout: 45000,
      env: { ...process.env, TEMP: dir, TMP: dir } })
  }
  const fake = spawn(path.join(target, 'Mercari Pulse.exe'), ['/d', '/q'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
  const closed = once(fake, 'exit')
  await once(fake, 'spawn')
  try {
    assert.equal(exercise('--keep-shortcuts').status, 32, 'Expected the manual preflight to detect the running image')
  } finally {
    fake.stdin.end('exit\r\n')
    await closed
  }
  assert.equal(exercise('--keep-shortcuts').status, 0, 'Expected an unlocked image after normal exit')
  for (const flag of ['--force-run', '--currentuser', '--allusers']) {
    const output = path.join(target, 'resources', 'app.asar')
    fs.writeFileSync(output, 'old')
    const run = exercise(flag)
    const logs = fs.readdirSync(dir).filter(p => p.endsWith('.log')).map(p => fs.readFileSync(path.join(dir, p), 'utf16le'))
    assert.equal(run.status, flag === '--force-run' ? 2 : 0, flag + ' ' + logs.join(', '))
    assert.equal(fs.statSync(output).size, flag === '--force-run' ? 3 : 15001)
  }
  console.log('Mocked scopes and NSIS 7z payload passed (' + defs.APP_64_UNPACKED_SIZE + ' KiB)')
}
compile().finally(() => fs.rmSync(dir, { recursive: true, force: true }))
