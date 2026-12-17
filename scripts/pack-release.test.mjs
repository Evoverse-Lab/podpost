import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startLite } from '../agent/test/support/lite-server.js'
import { start, exerciseRoomTools } from '../agent/test/support/room-mcp.js'
import { PluginAccount } from '../agent/lib/plugin-account.js'
import release from '../agent/lib/release-manifest.js'

const script = fileURLToPath(new URL('./pack-release.mjs', import.meta.url))
const project = path.resolve(path.dirname(script), '..')
function checkout(t) {
  const tmp = fs.mkdtempSync(path.join(tmpdir(), 'podpost-pack-test-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const source = path.join(tmp, 'source')
  fs.mkdirSync(source)
  for (const name of ['src', 'agent', 'assets', 'docs/screenshots/en', 'orca-plugin.json', 'LICENSE', 'NOTICE']) {
    fs.cpSync(path.join(project, name), path.join(source, name), { recursive: true })
  }
  const out = path.join(tmp, 'release')
  const pkg = path.join(source, 'agent/package.json')
  const version = JSON.parse(fs.readFileSync(path.join(source, 'orca-plugin.json'))).version
  function agentVersion(version) {
    fs.writeFileSync(pkg, JSON.stringify({ ...JSON.parse(fs.readFileSync(pkg)), version }, null, 2))
  }
  const pack = (...args) => spawnSync(process.execPath, [script, '--source', source, '--out', out, ...args],
    { encoding: 'utf8', timeout: 120000 })
  return { tmp, source, out, version, agentVersion, pack }
}

test('version drift blocks publication by default and is explicit in a test build', t => {
  const { out, version, agentVersion, pack } = checkout(t)
  agentVersion(version + '-different')
  const blocked = pack()
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /version mismatch/)
  assert.equal(fs.existsSync(out), false)
  const allowed = pack('--allow-version-mismatch')
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.deepEqual(fs.readdirSync(out), ['Podpost-' + version + '.zip'])
})

test('release from a commit contains the original runtime and legal files and passes the Orca and stdio checks', t => {
  const { source, out, version, agentVersion, pack } = checkout(t)
  agentVersion(version)
  const git = (...args) => execFileSync('git', args, { cwd: source, stdio: 'pipe' })
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Release Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgSign=false',
    'commit', '-qm', 'Snapshot release sources')
  agentVersion(version + '-working-tree')
  fs.writeFileSync(path.join(source, 'NOTICE'), 'uncommitted notice')
  const result = pack('--commit', 'HEAD', '--verify')
  assert.equal(result.status, 0, result.stderr)
  const folder = 'Podpost-' + version
  const zip = path.join(out, folder + '.zip')
  const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'pipe' })
  const zipFiles = run('unzip', ['-Z1', zip]).toString().trim().split('\n')
  assert.deepEqual(fs.readdirSync(out), [folder + '.zip'])
  assert.equal(result.stdout.trim(), zip)
  assert.equal(release.RUNTIME_FILES.length, 13)
  for (const module of ['src/windows-cli.ts', 'src/panel/i18n.ts', 'src/panel/i18n-en.ts', 'src/panel/views/language.ts']) {
    assert.deepEqual(run('unzip', ['-p', zip, folder + '/' + module]), git('show', 'HEAD:' + module))
  }
  const prefix = folder + '/agent/'
  assert.deepEqual(zipFiles.filter(p => p.startsWith(prefix)).map(p => p.slice(prefix.length)).sort(), release.RUNTIME_FILES)
  const manifest = JSON.parse(git('show', 'HEAD:orca-plugin.json'))
  const images = [manifest.icon, manifest.cover.path, ...manifest.screenshots.map(image => image.path)]
  const media = zipFiles.map(p => p.slice(folder.length + 1)).filter(p => /^(assets|docs)\//.test(p))
  assert.deepEqual(media.sort(), images.sort())
  for (const name of images) {
    assert.deepEqual(run('unzip', ['-p', zip, folder + '/' + name]), git('show', 'HEAD:' + name))
  }
  assert.ok(!zipFiles.some(p => /(?:\.test\.|\/verification\/|\/test\/|\/\.git\/)/.test(p)))
  for (const p of release.RUNTIME_FILES) {
    assert.deepEqual(run('unzip', ['-p', zip, prefix + p]), git('show', 'HEAD:agent/' + p))
  }
  for (const name of ['LICENSE', 'NOTICE']) {
    const original = git('show', 'HEAD:' + name)
    assert.deepEqual(run('unzip', ['-p', zip, folder + '/' + name]), original)
  }
})

test('symlinked payload files fail before emitting a release', t => {
  const { source, out, pack } = checkout(t)
  const mcp = path.join(source, 'agent/mcp.js')
  fs.renameSync(mcp, mcp + '.bak')
  fs.symlinkSync(mcp + '.bak', mcp)
  const result = pack()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /regular file/)
  assert.equal(fs.existsSync(out), false)
})

test('the MCP extracted from the plugin ZIP uses the desktop account to run all eleven tools against Podpost', async t => {
  const { tmp, out, version, pack } = checkout(t)
  const result = pack()
  assert.equal(result.status, 0, result.stderr)
  const home = path.join(tmp, 'user')
  fs.mkdirSync(home)
  const env = { PATH: process.env.PATH, HOME: home, PODPOST_AGENT: 'claude' }
  const folder = 'Podpost-' + version
  execFileSync('unzip', ['-q', path.join(out, folder + '.zip'), '-d', tmp])
  const server = await startLite()
  t.after(() => server.close())
  new PluginAccount(path.join(home, '.podpost')).write('alice', server.url, server.users.alice)
  const mcp = start(env, path.join(tmp, folder, 'agent/mcp.js'))
  t.after(() => mcp.close())
  await exerciseRoomTools(server, mcp, { kind: 'todo', title: 'Release', content: 'Review', tags: [] })
})

test('a private provider name in a ZIP path or body blocks publication', t => {
  const { source, out, pack } = checkout(t)
  const privateName = ['Evo', 'Verse'].join('')
  const file = path.join(source, 'src', privateName + '.ts')
  function assertBlocked() {
    const result = pack()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Private provider name/)
    assert.equal(fs.existsSync(out), false)
  }
  fs.writeFileSync(file, 'export {}')
  assertBlocked()
  fs.unlinkSync(file)
  fs.appendFileSync(path.join(source, 'NOTICE'), privateName)
  assertBlocked()
})
