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
  const copyPaths = [
    'src', 'agent', 'assets', 'docs/screenshots/en',
    'docs/claude-code-integration.md', 'docs/codex-integration.md', 'docs/t3code-integration.md', 'docs/self-hosting.md',
    '.claude-plugin', '.mcp.json', 'commands', 'skills', 'hooks',
    '.agents', '.codex-plugin', 'plugins/codex',
    'server', 'Dockerfile', 'docker-compose.yml', '.dockerignore',
    'orca-plugin.json', 'LICENSE', 'NOTICE'
  ]
  for (const name of copyPaths) {
    const dest = path.join(source, name)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.cpSync(path.join(project, name), dest, { recursive: true })
  }
  const out = path.join(tmp, 'release')
  const pkg = path.join(source, 'agent/package.json')
  const version = JSON.parse(fs.readFileSync(path.join(source, 'orca-plugin.json'))).version
  function agentVersion(nextVersion) {
    fs.writeFileSync(pkg, JSON.stringify({ ...JSON.parse(fs.readFileSync(pkg)), version: nextVersion }, null, 2))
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
  const allowed = pack('--allow-version-mismatch', '--platform', 'orca')
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.deepEqual(fs.readdirSync(out), ['Podpost-Orca-' + version + '.zip'])
})

test('release from a commit emits 5 isolated platform ZIPs (server + 4 clients) and passes full --verify', t => {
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

  const expectedZips = [
    `Podpost-Claude-Code-${version}.zip`,
    `Podpost-Codex-${version}.zip`,
    `Podpost-Orca-${version}.zip`,
    `Podpost-Server-${version}.zip`,
    `Podpost-T3-Code-${version}.zip`
  ]
  assert.deepEqual(fs.readdirSync(out).sort(), expectedZips)
  assert.ok(!fs.readdirSync(out).some(name => /sha256/i.test(name)))

  const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'pipe' })
  const listZip = name => run('unzip', ['-Z1', path.join(out, name)]).toString().trim().split('\n')

  // 0. Server ZIP isolation
  const srvFolder = `Podpost-Server-${version}`
  const srvFiles = listZip(`${srvFolder}.zip`).map(p => p.slice(srvFolder.length + 1))
  assert.ok(srvFiles.includes('server/index.js'))
  assert.ok(srvFiles.includes('Dockerfile'))
  assert.ok(srvFiles.includes('docker-compose.yml'))
  assert.ok(srvFiles.includes('docs/self-hosting.md'))
  assert.ok(srvFiles.includes('README.md'))
  assert.ok(srvFiles.includes('LICENSE'))
  assert.ok(srvFiles.includes('NOTICE'))
  assert.ok(!srvFiles.some(p => p === 'orca-plugin.json' || p.startsWith('src/') || p.startsWith('agent/') || p.startsWith('.claude-plugin/') || p.startsWith('.codex-plugin/') || p.startsWith('plugins/codex/') || p.startsWith('server/test/')))

  // 1. Orca ZIP isolation
  const orcaFolder = `Podpost-Orca-${version}`
  const orcaFiles = listZip(`${orcaFolder}.zip`).map(p => p.slice(orcaFolder.length + 1))
  assert.ok(orcaFiles.includes('orca-plugin.json'))
  assert.ok(orcaFiles.includes('src/host/orca-adapter.ts'))
  assert.ok(!orcaFiles.some(p => p.startsWith('server/') || p === 'Dockerfile' || p === 'docker-compose.yml' || p.startsWith('src/standalone/') || p.startsWith('.claude-plugin/') || p.startsWith('.codex-plugin/') || p.startsWith('plugins/codex/')))
  assert.ok(!orcaFiles.some(p => /src\/host\/(?:claude-code|codex|t3code|composite-adapter)/.test(p)))
  const orcaAgent = orcaFiles.filter(p => p.startsWith('agent/')).map(p => p.slice(6)).sort()
  assert.deepEqual(orcaAgent, release.RUNTIME_FILES)

  // 2. Claude Code ZIP isolation
  const ccFolder = `Podpost-Claude-Code-${version}`
  const ccFiles = listZip(`${ccFolder}.zip`).map(p => p.slice(ccFolder.length + 1))
  assert.ok(ccFiles.includes('.claude-plugin/plugin.json'))
  assert.ok(ccFiles.includes('commands/panel.md'))
  assert.ok(ccFiles.includes('agent/panel-daemon.cjs'))
  assert.ok(ccFiles.includes('agent/panel-ui.html'))
  assert.ok(!ccFiles.some(p => p === 'orca-plugin.json' || p.startsWith('src/') || p.startsWith('.codex-plugin/') || p.startsWith('plugins/codex/')))

  // 3. Codex ZIP isolation
  const cxFolder = `Podpost-Codex-${version}`
  const cxFiles = listZip(`${cxFolder}.zip`).map(p => p.slice(cxFolder.length + 1))
  assert.ok(cxFiles.includes('.agents/plugins/marketplace.json'))
  assert.ok(cxFiles.includes('plugins/codex/.codex-plugin/plugin.json'))
  assert.ok(cxFiles.includes('agent/panel-daemon.cjs'))
  assert.ok(!cxFiles.some(p => p === 'orca-plugin.json' || p.startsWith('src/') || p.startsWith('.claude-plugin/') || p.startsWith('commands/')))

  // 4. T3 Code ZIP isolation
  const t3Folder = `Podpost-T3-Code-${version}`
  const t3Files = listZip(`${t3Folder}.zip`).map(p => p.slice(t3Folder.length + 1))
  assert.ok(t3Files.includes('docs/t3code-integration.md'))
  assert.ok(t3Files.includes('agent/podpost.js'))
  assert.ok(t3Files.includes('agent/panel-daemon.cjs'))
  assert.ok(!t3Files.some(p => p === 'orca-plugin.json' || p.startsWith('src/') || p.startsWith('.claude-plugin/') || p.startsWith('.codex-plugin/') || p.startsWith('plugins/codex/')))

  // Legal files match committed HEAD in Orca ZIP.
  for (const name of ['LICENSE', 'NOTICE']) {
    const original = git('show', 'HEAD:' + name)
    assert.deepEqual(run('unzip', ['-p', path.join(out, `${orcaFolder}.zip`), `${orcaFolder}/${name}`]), original)
  }
})

test('symlinked payload files fail before emitting a release', t => {
  const { source, out, pack } = checkout(t)
  const mcp = path.join(source, 'agent/mcp.js')
  fs.renameSync(mcp, mcp + '.bak')
  fs.symlinkSync(mcp + '.bak', mcp)
  const result = pack('--platform', 'orca')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /regular file/)
  assert.equal(fs.existsSync(out), false)
})

test('the MCP extracted from the Orca plugin ZIP uses the desktop account to run all twelve tools against Podpost', async t => {
  const { tmp, out, version, pack } = checkout(t)
  const result = pack('--platform', 'orca')
  assert.equal(result.status, 0, result.stderr)
  const home = path.join(tmp, 'user')
  fs.mkdirSync(home)
  const env = { PATH: process.env.PATH, HOME: home, PODPOST_AGENT: 'claude' }
  const folder = 'Podpost-Orca-' + version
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
    const result = pack('--platform', 'orca')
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
