// Exercise the ASAR credential path with two fresh profiles. Use a real
// loopback callback, but never open the browser or send data to Google.
const { app } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join, resolve } = require('node:path')
const { get } = require('node:http')
const { buildSync } = require('esbuild')

const root = join(__dirname, '..')
const output = resolve(process.env.MERCARI_TEST_RELEASE_DIR || join(root, 'release'))
const asar = join(output, 'win-unpacked', 'resources', 'app.asar')
const cache = process.env.MERCARI_PREVIEW_DIR || join(root, 'node_modules', '.cache')
fs.mkdirSync(cache, { recursive: true })
const profile = fs.mkdtempSync(join(cache, 'desktop-login-'))
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.disableHardwareAcceleration()

async function test() {
  const mod = { exports: {} }
  const { outputFiles } = buildSync({
    stdin: { resolveDir: root, contents: `
      export { GoogleAccount, driveScope } from './src/main/google-auth'
      export { googleSystemFetch } from './src/main/google-network'
      export { clientLoader } from './src/main/google-client'
      export { SecretStore } from './src/main/secret-store'
      export { SignJWT, exportJWK, generateKeyPair } from 'jose'
    ` },
    platform: 'node', bundle: true, format: 'cjs', external: ['electron'], write: false
  })
  new Function('module', 'require', outputFiles[0].text)(mod, require)
  const { GoogleAccount, googleSystemFetch, clientLoader, SecretStore, SignJWT, exportJWK, generateKeyPair, driveScope } = mod.exports
  const keys = await generateKeyPair('RS256')
  const jwk = await exportJWK(keys.publicKey)
  const sessions = []
  let expectedClient
  let current, nonce, systemReady = false
  const mockGoogle = async (url, options) => {
    assert.ok(systemReady && options.credentials === 'omit' && options.redirect === 'error')
    if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
      assert.ok(options.headers.Authorization === 'Bearer test')
      return Response.json({ files: [] })
    }
    if (url.endsWith('/certs')) return Response.json({ keys: [{ ...jwk, kid: 'local' }] })
    if (url.endsWith('/userinfo')) return Response.json({ sub: current, email: current + '@example.test' })
    assert.ok(url === 'https://oauth2.googleapis.com/token')
    const params = options.body
    assert.ok(params.get('client_id') === expectedClient && params.has('client_secret'))
    if (params.get('grant_type') === 'refresh_token') {
      assert.ok(params.get('refresh_token') === 'mock-refresh-' + current)
      return Response.json({ access_token: 'test', scope: driveScope })
    }
    const id = await new SignJWT({ nonce }).setProtectedHeader({ alg: 'RS256', kid: 'local' })
      .setSubject(current).setAudience(expectedClient).setIssuer('https://accounts.google.com')
      .setIssuedAt().setExpirationTime('2m').sign(keys.privateKey)
    return Response.json({ id_token: id, access_token: 'test', refresh_token: 'mock-refresh-' + current, scope: driveScope })
  }
  const transport = googleSystemFetch({
    setProxy: async config => { assert.deepEqual(config, { mode: 'system' }); systemReady = true },
    fetch: mockGoogle
  })
  async function open(url) {
    const auth = new URL(url)
    const params = auth.searchParams
    assert.ok(auth.origin === 'https://accounts.google.com' && !params.has('client_secret'))
    assert.ok(params.get('code_challenge_method') === 'S256')
    expectedClient ??= params.get('client_id')
    assert.ok(expectedClient && expectedClient === params.get('client_id'))
    nonce = params.get('nonce')
    const callback = new URL(params.get('redirect_uri'))
    assert.ok(callback.hostname === '127.0.0.1' && callback.protocol === 'http:')
    callback.searchParams.set('state', params.get('state'))
    callback.searchParams.set('code', 'test')
    await new Promise((resolve, reject) => get(callback, { agent: false }, res => {
      res.resume()
      res.on('end', resolve)
    }).on('error', reject))
  }
  for (current of ['first', 'second']) {
    const dir = join(profile, current)
    fs.mkdirSync(dir)
    const local = join(dir, 'google-desktop.json')
    const session = join(dir, 'google-session.dat')
    const loader = clientLoader(asar, local)
    const create = () => new GoogleAccount(new SecretStore(session), open, loader, transport)
    const account = create()
    assert.equal((await account.status()).email, undefined)
    assert.equal((await account.login()).email, current + '@example.test')
    assert.ok(!fs.existsSync(local))
    assert.ok(!fs.readFileSync(session, 'utf8').includes('mock-refresh-'))
    sessions.push(create())
  }
  for (const [index, id] of ['first', 'second'].entries()) {
    current = id
    const connection = await sessions[index].connect()
    assert.equal(connection.sub, current)
    assert.deepEqual(await connection.drive.list('test'), [])
    await sessions[index].logout()
  }
  console.log('PASS: packaged desktop client, two profiles without JSON, loopback, separate encrypted sessions, refresh and logout. No external requests.')
}

setTimeout(() => app.exit(1), 30000).unref()
app.whenReady().then(test).then(() => app.quit(), error => {
  console.error('Desktop login smoke failed:', error.name, error.code ?? 'check packaged configuration and test environment')
  app.exit(1)
})
