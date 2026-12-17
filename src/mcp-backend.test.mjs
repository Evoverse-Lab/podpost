import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, chownSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import releaseTools from '../agent/lib/release-manifest.js'
import { PluginAccount } from '../agent/lib/plugin-account.js'
import { McpBots, agentRegistry, agentRuntime } from './mcp-agents.ts'
import { agentPayload, installer, installerRuntime, launchers, MCP_FILES } from './mcp-installer.ts'
import { McpRemote } from './mcp-remote.ts'
import { McpService } from './mcp-service.ts'
import { OrcaCli } from './orca-bridge.ts'

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'podpost-mcp-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const pkg = fileURLToPath(new URL('../agent/', import.meta.url))
const node = { path: process.execPath, version: process.version }

function tool(root, name, script) {
  const path = join(root, name)
  writeFileSync(path, '#!' + process.execPath + '\n' + script)
  chmodSync(path, 0o700)
  return path
}

const helperPath = '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper'

test('Electron workers reject helper paths and symlinks and probe the newest standalone nvm Node without Electron flags', t => {
  const home = sandbox(t)
  const helper = join(home, helperPath.slice(1))
  const localBin = join(home, 'bin')
  const ranHelper = join(home, 'ran-helper')
  mkdirSync(dirname(helper), { recursive: true })
  mkdirSync(localBin)
  tool(dirname(helper), 'Orca Helper', `require('node:fs').writeFileSync(${JSON.stringify(ranHelper)}, 'called'); process.stdout.write('v25.0.0')`)
  symlinkSync(helper, join(localBin, 'node'))
  for (const version of ['v24.3.0', 'v24.14.0']) {
    const bin = join(home, '.nvm/versions/node', version, 'bin')
    mkdirSync(bin, { recursive: true })
    tool(bin, 'node', `
      if (process.env.ELECTRON_RUN_AS_NODE || process.env.NODE_OPTIONS || process.argv[2] !== '-e') process.exit(9)
      process.stdout.write(${JSON.stringify(version)})
    `)
  }
  const env = { HOME: home, PATH: localBin, NODE_OPTIONS: '--invalid', ELECTRON_RUN_AS_NODE: '1' }
  const expected = { path: join(home, '.nvm/versions/node/v24.14.0/bin/node'), version: 'v24.14.0' }
  assert.deepEqual(installer.probeNode(home, env, helperPath, '39.0.0'), expected)
  assert.deepEqual(installer.probeNode(home, env, helper, ''), expected)
  assert.equal(existsSync(ranHelper), false)
})

test('the installer runs the real stdio entry, switches an intact release atomically and preserves hand-written files', t => {
  const home = sandbox(t), podpost = join(home, '.podpost')
  const target = installer.target(podpost)
  const first = agentPayload()
  assert.equal(target.install(first), first.version)
  assert.equal(readFileSync(target.launcher, 'utf8'), releaseTools.renderLauncherSource())
  const cli = join(target.root, 'podpost.js')
  assert.equal(readFileSync(cli, 'utf8'), releaseTools.renderCliLauncherSource())
  const versionCheck = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8' })
  assert.equal(versionCheck.status, 0, versionCheck.stderr)
  assert.equal(versionCheck.stdout.trim(), first.version)
  const release = join(target.root, 'releases', first.version + '-' + first.digest)
  const pointer = join(target.root, 'current.json')
  const inode = statSync(pointer).ino
  assert.equal(target.install(first), first.version)
  assert.equal(statSync(pointer).ino, inode, 'reinstall does not rewrite the pointer')

  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n'
  const handshake = () => spawnSync(process.execPath, [target.launcher], { env: { ...process.env, HOME: home }, input, encoding: 'utf8', timeout: 5000 })
  const booted = handshake()
  assert.equal(booted.status, 0, booted.stderr)
  assert.deepEqual(JSON.parse(booted.stdout).result.serverInfo, { name: 'podpost', version: first.version })
  const upgraded = join(home, 'agent-upgrade')
  cpSync(pkg, upgraded, { recursive: true })
  const manifest = join(upgraded, 'package.json')
  writeFileSync(manifest, JSON.stringify({ ...read(manifest), version: '0.3.987' }))
  const second = installer.fromSource(upgraded)
  assert.equal(target.install(second), second.version)
  assert.ok(existsSync(release))
  assert.deepEqual(read(pointer), { version: second.version, digest: second.digest })
  assert.equal(JSON.parse(handshake().stdout).result.serverInfo.version, second.version)

  const rogue = join(target.root, 'releases', '0.3.999-' + 'b'.repeat(64))
  symlinkSync(release, rogue)
  writeFileSync(pointer, JSON.stringify({ version: '0.3.999', digest: 'b'.repeat(64) }))
  assert.equal(handshake().status, 1)
  rmSync(rogue)
  target.install(second)
  writeFileSync(join(podpost, 'config.json'), '{}')
  target.uninstall()
  assert.equal(existsSync(target.launcher), false)
  assert.equal(existsSync(cli), false)
  assert.equal(existsSync(release), false)
  assert.ok(existsSync(join(podpost, 'config.json')))
})

const mockAgent = `
const fs = require('node:fs'), path = require('node:path')
const id = path.basename(process.argv[1]), args = process.argv.slice(2), home = process.env.HOME
const file = id === 'codex' ? path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml')
  : path.join(home, id === 'claude' ? '.claude.json' : '.gemini/config/mcp_config.json')
const read = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
const text = read()
if (id === 'codex' && text.includes('invalid-toml-fixture')) {
  console.error('config.toml: TOML parse error at line 1')
  process.exit(1)
}
const config = id === 'codex'
  ? (text.includes('[mcp_servers.podpost]') ? { mcpServers: { podpost: { command: JSON.parse(text.match(/command = (.*)/)[1]), args: JSON.parse(text.match(/args = (.*)/)[1]) } } } : {})
  : text ? JSON.parse(text) : {}
const servers = config.mcpServers ??= {}
if (args[1] === 'list') {
  console.log(JSON.stringify(servers.podpost ? [{ name: 'podpost', transport: {type: 'stdio', ...servers.podpost}, enabled: true }] : []))
  return
}
fs.appendFileSync(path.join(home, 'agent-writes'), JSON.stringify([id, ...args]) + '\\n')
if (args[1] === 'add') {
  if (servers.podpost) process.exit(9)
  servers.podpost = { command: args.at(-2), args: [args.at(-1)] }
} else if (args[1] === 'remove') delete servers.podpost
else process.exit(8)
fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
const server = servers.podpost
fs.writeFileSync(file, id === 'codex' ? server ? '[mcp_servers.podpost]\\ncommand = ' + JSON.stringify(server.command) + '\\nargs = ' + JSON.stringify(server.args) + '\\n' : '' : JSON.stringify(config))
`

test('four user-level adapters preserve config, deduplicate Teams and protect externally managed entries', t => {
  const home = sandbox(t)
  const bin = join(home, 'bin')
  mkdirSync(bin)
  mkdirSync(join(home, '.codex'))
  for (const id of ['claude', 'codex', 'agy']) tool(bin, id, mockAgent)
  const kimiHome = join(home, 'kimi-profile')
  mkdirSync(kimiHome, { mode: 0o700 })
  writeFileSync(join(kimiHome, 'mcp.json'), JSON.stringify({ other: 42, mcpServers: { secondary: { command: '/keep' } } }))
  const env = { HOME: home, PATH: bin, KIMI_CODE_HOME: kimiHome }
  const podpost = join(home, '.podpost')
  const target = installer.target(podpost)
  target.install(agentPayload())
  const registry = agentRegistry.registry(home, podpost, node.path, env)
  const agents = ['claude', 'claude-agent-teams', 'codex', 'antigravity', 'kimi', 'opencode', 'opencode2', 'openclaw'].map(id => ({ id, name: id }))
  const statuses = registry.reconcile(agents, true)
  assert.deepEqual(statuses.map(entry => entry.state), ['managed', 'managed', 'managed', 'managed', 'managed', 'manual', 'manual', 'manual'])
  const calls = join(home, 'agent-writes')
  const writes = readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(writes.length, 3)
  assert.deepEqual(writes[0], ['claude', 'mcp', 'add', '--scope', 'user', '--transport', 'stdio', 'podpost', '--', node.path, target.launcher])
  assert.deepEqual(writes[1], ['codex', 'mcp', 'add', 'podpost', '--', node.path, target.launcher])
  assert.deepEqual(writes[2], ['agy', 'mcp', 'add', '--type', 'stdio', 'podpost', node.path, target.launcher])
  assert.deepEqual(registry.reconcile(agents, true), statuses)
  assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 3)
  const kimi = read(join(kimiHome, 'mcp.json'))
  assert.deepEqual(kimi, { other: 42, mcpServers: { secondary: { command: '/keep' }, podpost: { command: node.path, args: [target.launcher] } } })
  const claude = join(home, '.claude.json')
  const edited = read(claude)
  edited.mcpServers.podpost.args.push('--user-edited')
  writeFileSync(claude, JSON.stringify(edited))
  assert.equal(registry.reconcile(agents, true)[0].state, 'conflict')
  registry.uninstall()
  assert.deepEqual(read(claude), edited)
  assert.deepEqual(read(join(kimiHome, 'mcp.json')), { other: 42, mcpServers: { secondary: { command: '/keep' } } })
})

test('syncLocal replaces legacy Electron commands across all four adapters and keeps the replacement idempotent', async t => {
  const env = paired(t)
  const bin = join(env.root, 'bin')
  for (const id of ['claude', 'codex', 'agy']) tool(bin, id, mockAgent)
  const home = env.localHome
  mkdirSync(join(home, '.codex'))
  for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_HOME', 'KIMI_CODE_HOME']) {
    const old = process.env[name]
    delete process.env[name]
    t.after(() => { if (old !== undefined) process.env[name] = old })
  }
  const podpost = join(home, '.podpost')
  const installation = installer.target(podpost)
  const agents = ['claude', 'claude-agent-teams', 'codex', 'antigravity', 'kimi'].map(id => ({ id, name: id }))
  installation.install(agentPayload())
  const legacy = agentRegistry.registry(home, podpost, helperPath)
  assert.ok(legacy.reconcile(agents, true).every(agent => agent.state === 'managed'))

  const ledger = join(installation.root, 'agents.json')
  const owned = read(ledger)
  delete owned.claude
  owned.codex.digest = 'fingerprint-from-an-earlier-cli'
  writeFileSync(ledger, JSON.stringify(owned))
  const run = async args => args[0] === 'agent' && args.includes('local') ? { agents } : env.run(args)
  const service = new McpService({ ...env.deps, remote: new McpRemote(run) })
  t.after(() => service.dispose())
  const sync = await manualSync(service)
  assert.equal(sync.targets[0].state, 'ready')
  assert.deepEqual(sync.targets[0].entries.map(entry => [entry.id, entry.state]), agents.map(agent => [agent.id, 'managed']))
  const launcher = installation.launcher
  for (const config of ['.claude.json', '.gemini/config/mcp_config.json', '.kimi-code/mcp.json']) {
    assert.deepEqual(read(join(home, config)).mcpServers.podpost, { command: node.path, args: [launcher] })
  }
  const codex = readFileSync(join(home, '.codex/config.toml'), 'utf8')
  assert.ok(codex.includes('command = ' + JSON.stringify(node.path)))
  assert.ok(codex.includes('args = ' + JSON.stringify([launcher])))
  assert.ok(!codex.includes('Orca Helper'))
  const writes = join(home, 'agent-writes')
  const before = readFileSync(writes, 'utf8')
  assert.deepEqual(before.trim().split('\n').map(JSON.parse).slice(3).map(call => call.slice(0, 3)),
    ['claude', 'codex', 'agy'].flatMap(id => [[id, 'mcp', 'remove'], [id, 'mcp', 'add']]))
  assert.ok((await manualSync(service)).targets[0].entries.every(entry => entry.state === 'managed'))
  assert.equal(readFileSync(writes, 'utf8'), before)
})

test('manual entries retain their exact bytes through status, synchronization and uninstall', async t => {
  const env = paired(t)
  const target = installer.target(env.deps.podpost)
  const profile = join(env.localHome, 'kimi-manual')
  mkdirSync(profile)
  const previous = process.env.KIMI_CODE_HOME
  process.env.KIMI_CODE_HOME = profile
  t.after(() => { if (previous === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = previous })
  const file = join(profile, 'mcp.json')
  const alternate = join(env.root, 'standalone-node')
  symlinkSync(process.execPath, alternate)
  const bytes = JSON.stringify({ mcpServers: { podpost: { command: alternate, args: [target.launcher], env: { CUSTOM: 'fixture' } } } }, null, 4)
  writeFileSync(file, bytes)
  const run = async args => args[0] === 'agent' ? { agents: [{ id: 'kimi', name: 'Kimi' }] } : env.run(args)
  const service = new McpService({ ...env.deps, remote: new McpRemote(run) })
  t.after(() => service.dispose())
  assert.equal((await service.status(true)).targets[0].entries[0].state, 'needs_consent')
  const [entry] = (await manualSync(service)).targets[0].entries
  assert.equal(entry.state, 'conflict')
  assert.equal(entry.errorKind, 'conflict')
  assert.equal(entry.configPath, file)
  assert.equal(readFileSync(file, 'utf8'), bytes)
  await service.uninstallLocal()
  assert.equal(readFileSync(file, 'utf8'), bytes)

  // Even an Electron-looking entry is external if it contains custom options.
  const custom = bytes.replace(JSON.stringify(alternate), JSON.stringify(helperPath))
  writeFileSync(file, custom)
  assert.equal((await manualSync(service)).targets[0].entries[0].state, 'conflict')
  assert.equal(readFileSync(file, 'utf8'), custom)
})

test('registry reports the actual missing Codex profile and corrupt Kimi and Codex files without editing them', t => {
  const home = sandbox(t)
  const bin = join(home, 'bin'), codex = join(home, 'custom-codex'), kimi = join(home, 'custom-kimi')
  mkdirSync(bin)
  mkdirSync(kimi)
  tool(bin, 'codex', mockAgent)
  const podpost = join(home, '.podpost')
  installer.target(podpost).install(agentPayload())
  // The fixture CLI reads its Codex profile from CODEX_HOME just like the actual CLI.
  const registry = agentRegistry.registry(home, podpost, node.path, { HOME: home, PATH: bin, CODEX_HOME: codex, KIMI_CODE_HOME: kimi })
  const agents = [{ id: 'codex', name: 'Codex' }, { id: 'kimi', name: 'Kimi' }]
  const missing = registry.reconcile(agents, true)[0]
  assert.equal(missing.errorKind, 'dir_missing')
  assert.equal(missing.configPath, codex)
  mkdirSync(codex)
  const files = [join(codex, 'config.toml'), join(kimi, 'mcp.json')]
  const contents = ['invalid-toml-fixture = [', '{"mcpServers":']
  files.forEach((file, index) => writeFileSync(file, contents[index]))
  const errors = registry.reconcile(agents, true)
  assert.deepEqual(errors.map(entry => [entry.errorKind, entry.configPath]), files.map(file => ['config_corrupt', file]))
  files.forEach((file, index) => assert.equal(readFileSync(file, 'utf8'), contents[index]))
})

function privateGroupFixture(home) {
  const file = join(home, 'upg.cjs')
  writeFileSync(file, `
const fs = require('node:fs'), os = require('node:os'), Module = require('node:module')
const home = ${JSON.stringify(home)}, uid = process.getuid(), gid = process.getgid()
const account = { ...os.userInfo(), uid, gid, username: 'fixture-user' }
const load = (original, id) => {
  if (id === 'node:os') return { ...os, userInfo: () => account }
  if (id !== 'node:fs') return original(id)
  return {
    ...fs,
    readFileSync(path, ...args) {
      if (path === '/etc/group') return 'fixture-user:x:' + gid + ':\\n'
      if (path === '/etc/passwd') return 'fixture-user:x:' + uid + ':' + gid + '::' + home + ':/bin/sh\\n'
        + (fs.existsSync(home + '/shared-group') ? 'second-user:x:' + (uid + 1) + ':' + gid + '::/:/bin/sh\\n' : '')
      return fs.readFileSync(path, ...args)
    },
    accessSync(path, ...args) {
      if (!path.startsWith(home + '/') && /\\/(codex|claude|agy)$/.test(path)) throw new Error('Outside test HOME')
      return fs.accessSync(path, ...args)
    }
  }
}
module.exports = id => load(require, id)
if (process.env.MCP_TEST_GROUP_PRELOAD === '1') {
  const original = Module._load
  Module._load = function(id, ...args) { return load(name => original.call(this, name, ...args), id) }
}
`)
  return file
}

function upgProfiles(home) {
  const profiles = [join(home, '.codex/config.toml'), join(home, '.kimi-code/mcp.json')]
  for (const [index, file] of profiles.entries()) {
    mkdirSync(dirname(file))
    writeFileSync(file, index === 0 ? '' : '{}', { mode: 0o600 })
  }
  // macOS /tmp can inherit wheel even when the process's primary group is staff.
  for (const directory of [home, ...profiles.map(dirname)]) {
    chownSync(directory, process.getuid(), process.getgid())
    chmodSync(directory, 0o775)
  }
  return profiles
}

const permissionAgents = ['codex', 'kimi'].map(id => ({ id, name: id }))

test('local Agent registry accepts private-group directories and rejects shared, symlinked, or writable configs', t => {
  const home = sandbox(t)
  const load = createRequire(import.meta.url)(privateGroupFixture(home))
  const io = installerRuntime(load, MCP_FILES, launchers)
  const [codex, kimi] = upgProfiles(home)
  const bin = join(home, '.volta/bin')
  mkdirSync(bin, { recursive: true })
  const podpost = join(home, '.podpost')
  const target = io.target(podpost)
  target.install(agentPayload())
  const registry = agentRuntime(load, io).registry(home, podpost, node.path, { HOME: home, PATH: '' })
  const [missing] = registry.reconcile(permissionAgents, true)
  assert.equal(missing.errorKind, 'cli_failed')
  assert.match(missing.detail, /未找到可执行的 codex/)
  assert.equal(missing.configPath, codex)

  tool(bin, 'codex', mockAgent)
  assert.deepEqual(registry.reconcile(permissionAgents, true).map(entry => entry.state), ['managed', 'managed'])
  assert.match(readFileSync(codex, 'utf8'), /\[mcp_servers\.podpost\]/)
  assert.deepEqual(read(kimi).mcpServers.podpost.args, [target.launcher])
  for (const change of [
    () => { chmodSync(dirname(codex), 0o777); chmodSync(dirname(kimi), 0o777) },
    () => { chmodSync(dirname(codex), 0o775); chmodSync(dirname(kimi), 0o775); writeFileSync(join(home, 'shared-group'), '') },
    () => { rmSync(join(home, 'shared-group')); chmodSync(codex, 0o622); chmodSync(kimi, 0o620) }
  ]) {
    change()
    const bytes = [codex, kimi].map(file => readFileSync(file, 'utf8'))
    assert.deepEqual(registry.reconcile(permissionAgents, true).map(entry => entry.state), ['failed', 'failed'])
    assert.deepEqual([codex, kimi].map(file => readFileSync(file, 'utf8')), bytes)
  }
  chmodSync(codex, 0o600)
  chmodSync(kimi, 0o600)
  assert.deepEqual(registry.reconcile(permissionAgents).map(entry => entry.state), ['managed', 'managed'])
  const directory = dirname(kimi)
  const alias = join(home, 'linked-kimi')
  symlinkSync(directory, alias)
  const aliased = agentRuntime(load, io).registry(home, podpost, node.path, { HOME: home, PATH: '', KIMI_CODE_HOME: alias })
  assert.equal(aliased.reconcile(permissionAgents.slice(1), true)[0].state, 'failed')
})

test('Bot toggles skip inherited and external Podpost tools and remove only the exact recorded registration', async () => {
  let own
  let inherited = true
  const actions = []
  const bots = new McpBots(async args => {
    if (args[2] === 'add') { actions.push('add'); own = { name: 'podpost', detail: args[3] } }
    if (args[2] === 'rm') { actions.push('rm'); own = undefined }
    return { own: own ? [own] : [], inherited: inherited ? [{ name: 'podpost' }] : [], hostMcpServers: false }
  })
  const cfg = { node: '/opt/node', launcher: '/tmp/podpost fixture/.podpost/mcp/mcp.js' }
  assert.equal((await bots.status('local', 'demo')).state, 'inherited')
  assert.equal(await bots.toggle('local', 'demo', true, undefined, cfg), undefined)
  inherited = false
  const owned = await bots.toggle('local', 'demo', true, undefined, cfg)
  assert.equal(own.detail, cfg.node + " '" + cfg.launcher + "'")
  assert.equal((await bots.status('local', 'demo', owned)).state, 'managed')
  await bots.toggle('local', 'demo', true, owned, cfg)
  const original = own.detail
  own.detail += ' --edited'
  await bots.toggle('local', 'demo', false, owned)
  assert.deepEqual(actions, ['add'])
  own.detail = original
  await bots.toggle('local', 'demo', false, owned)
  assert.deepEqual(actions, ['add', 'rm'])
})

const sshFixture = `
const fs = require('node:fs'), childProcess = require('node:child_process')
const env = process.env
const args = process.argv.slice(2)
if (args[0] === '-G') { console.log('hostname test-box\\nuser demo\\nport ' + (env.MCP_TEST_PORT || '22')); return }
const marker = env.MCP_TEST_MARKER
if (fs.existsSync(marker)) process.exit(255)
fs.appendFileSync(env.MCP_TEST_ARGV, JSON.stringify(args) + '\\n')
const child = childProcess.spawn('/bin/sh', ['-c', args.at(-1)], {
 env: { ...env, HOME: env.MCP_TEST_REMOTE, PATH: env.MCP_TEST_REMOTE_PATH ?? env.PATH }, stdio: ['pipe', 'pipe', 'inherit']
})
child.stdout.pipe(process.stdout)
let raw = ''
process.stdin.on('data', c => { raw += c; child.stdin.write(c) })
process.stdin.on('end', () => {
  if (raw) {
    const data = raw.split('\\nPODPOST_END_STATIC_SCRIPT\\n').at(-1)
    if (!data) return child.stdin.end()
    const frame = JSON.parse(data)
    if (Object.hasOwn(frame, 'source')) throw Error('unexpected executable field')
    fs.appendFileSync(env.MCP_TEST_FRAMES, JSON.stringify({ action: frame.action, token: frame.credential?.token }) + '\\n')
  }
  child.stdin.end()
})
child.stdin.on('error', () => {})
child.on('close', status => process.exit(status))
`

async function manualSync(service) {
  const { consentId } = await service.previewLocal('once')
  return service.syncLocal(consentId)
}

function paired(t, remotePath) {
  const root = sandbox(t)
  const remoteHome = join(root, 'remote'), localHome = join(root, 'local'), bin = join(root, 'bin')
  for (const dir of [remoteHome, localHome, bin]) mkdirSync(dir, { mode: 0o700 })
  tool(bin, 'ssh', sshFixture)
  const marker = join(root, 'offline'), argv = join(root, 'argv'), frames = join(root, 'frames')
  const env = { PATH: bin + ':' + dirname(process.execPath) + ':/usr/bin:/bin', HOME: localHome,
    MCP_TEST_REMOTE: remoteHome, MCP_TEST_MARKER: marker, MCP_TEST_ARGV: argv, MCP_TEST_FRAMES: frames }
  if (remotePath) env.MCP_TEST_REMOTE_PATH = remotePath(remoteHome)
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
  }
  let generation = 1
  const run = async args => {
    const [command, action] = args
    if (command === 'host') return { hosts: [{ kind: 'environment', id: 'paired', name: 'test-box' }, { kind: 'ssh', id: 'ssh-test', name: 'test-box' }] }
    if (command === 'environment') return { environment: { id: 'paired', connectionDependency: 'ssh-tunnel', orcadDeployment: { sshTargetId: 'ssh-test', sshTargetGeneration: generation } } }
    if (command === 'agent') return { agents: args.includes('local') ? [] : [{ id: 'kimi', name: 'Kimi' }, { id: 'opencode', name: 'OpenCode' }] }
    if (command === 'bot' && action === 'list') return { bots: [] }
    throw new Error('Unexpected Orca command')
  }
  const storage = new Map()
  const deps = {
    storage: { get: async key => storage.get(key) ?? null, set: async (key, value) => { storage.set(key, structuredClone(value)) } },
    account: new PluginAccount(join(localHome, '.podpost')), home: localHome, podpost: join(localHome, '.podpost'),
    bots: new McpBots(run), changed: state => JSON.stringify(state), probeNode: () => node
  }
  return { root, remoteHome, localHome, marker, argv, frames, run, storage, deps, changeAnchor() { generation++ } }
}

test('the shipped SSH program reads operations from a separate descriptor and rejects executable fields', async () => {
  const script = readFileSync(new URL('./mcp-ssh.cjs', import.meta.url))
  async function run(frame) {
    const child = spawn(process.execPath, ['-'], { stdio: ['pipe', 'pipe', 'inherit', 'pipe'] })
    const closed = new Promise((resolve, reject) => { child.on('close', resolve); child.on('error', reject) })
    child.stdin.end(script)
    child.stdio[3].end(JSON.stringify(frame))
    let output = ''
    for await (const chunk of child.stdout) output += chunk
    assert.equal(await closed, 0)
    assert.match(output, /PODPOST_IDENTITY [a-f0-9]{64}/)
    return JSON.parse(output.split('PODPOST_MCP ')[1])
  }
  assert.ok((await run({ action: 'probe' })).ok)
  assert.deepEqual(await run({ action: 'probe', source: 'unused' }), { ok: false, code: 'remote_operation_failed' })
})

test('SSH Agent operations accept 0775 UPG profiles, report a missing CLI and still reject 0777', async t => {
  const env = paired(t, home => {
    const preload = privateGroupFixture(home)
    const bin = join(home, 'bin')
    mkdirSync(bin)
    const wrapper = join(bin, 'node')
    writeFileSync(wrapper, `#!/bin/sh\nMCP_TEST_GROUP_PRELOAD=1 exec "${process.execPath}" --require "${preload}" "$@"\n`, { mode: 0o700 })
    return bin + ':/usr/bin:/bin'
  })
  const home = env.remoteHome
  const [codex, kimi] = upgProfiles(home)
  const run = args => args[0] === 'agent' ? Promise.resolve({ agents: permissionAgents }) : env.run(args)
  const remote = new McpRemote(run)
  const preview = await remote.preview('paired', undefined, 'once', 'alice', false)
  const { binding } = await remote.consume({ environmentId: 'paired', consentId: preview.consentId }, 'once', 'alice')
  await remote.execute(binding, { action: 'install', payload: agentPayload() })
  const reconcile = () => remote.execute(binding, { action: 'agents', agents: permissionAgents, write: true })

  const first = await reconcile()
  assert.equal(first.entries[0].errorKind, 'cli_failed')
  assert.match(first.entries[0].detail, /未找到可执行的 codex/)
  assert.equal(first.entries[0].configPath, codex)
  assert.equal(first.entries[1].state, 'managed')

  const nvm = join(home, '.nvm/versions/node/v24.14.0/bin')
  mkdirSync(nvm, { recursive: true })
  tool(nvm, 'codex', mockAgent)
  assert.deepEqual((await reconcile()).entries.map(entry => entry.state), ['managed', 'managed'])
  assert.match(readFileSync(codex, 'utf8'), /\[mcp_servers\.podpost\]/)
  assert.deepEqual(read(kimi).mcpServers.podpost.args, [binding.probe.launcher])

  const bytes = [codex, kimi].map(file => readFileSync(file, 'utf8'))
  for (const file of [codex, kimi]) chmodSync(dirname(file), 0o777)
  assert.deepEqual((await reconcile()).entries.map(entry => entry.state), ['failed', 'failed'])
  assert.deepEqual([codex, kimi].map(file => readFileSync(file, 'utf8')), bytes)
})

test('first status waits for the real host-list shape and both ID and name reach the paired SSH flow', async t => {
  const env = paired(t)
  const remoteA = '11111111-1111-4111-8111-111111111111', remoteB = '22222222-2222-4222-8222-222222222222'
  const hostResponse = { id: 'local', ok: true, result: { hosts: [
    { kind: 'local', name: 'this machine', id: 'local', selector: '--host local', machineName: 'Fixture laptop', platform: 'darwin' },
    { kind: 'ssh', name: 'remote-a', id: 'ssh-fixture-a', selector: '--host ssh:ssh-fixture-a', connected: true, connectionStatus: 'connected' },
    { kind: 'ssh', name: 'remote-b', id: 'ssh-fixture-b', selector: '--host ssh:ssh-fixture-b', connected: true, connectionStatus: 'connected' },
    { kind: 'environment', name: 'remote-b', id: remoteB, selector: '--environment remote-b' },
    { kind: 'environment', name: 'remote-a', id: remoteA, selector: '--environment remote-a' }
  ] } }
  let releaseHostList, startHostList
  const mayRespond = new Promise(resolve => { releaseHostList = resolve })
  const started = new Promise(resolve => { startHostList = resolve })
  const catalogs = []
  const cli = new OrcaCli(async (_bin, argv) => {
    let result
    if (argv[0] === 'host') {
      startHostList()
      await mayRespond
      if (argv.includes('--environment')) return { code: 1, timedOut: false, stdout: '{"ok":false,"error":{"code":"invalid_argument"}}' }
      assert.deepEqual(argv, ['host', 'list', '--json'])
      result = hostResponse
    } else if (argv[0] === 'environment') {
      if (argv[3] === remoteA) result = { ok: true, result: { environment: {
        id: remoteA, orcadDeployment: { sshTargetId: 'ssh-fixture-a', sshTargetGeneration: 3 }
      } } }
      else result = { ok: true, result: { environment: { id: remoteB, name: 'remote-b' } } }
    } else if (argv[0] === 'agent') {
      assert.ok(['remote-a', 'remote-b'].includes(argv[3]))
      catalogs.push(argv[3])
      result = { ok: true, result: { agents: [{ id: 'kimi', name: 'Kimi' }] } }
    } else if (argv[0] === 'bot') result = { ok: true, result: { bots: [] } }
    else throw Error('Unexpected fixture command')
    return { code: 0, timedOut: false, stdout: JSON.stringify(result) }
  }, 'orca')
  const remote = new McpRemote(cli.run.bind(cli))
  const service = new McpService({ ...env.deps, remote, bots: new McpBots(cli.run.bind(cli)) })
  t.after(() => service.dispose())
  let settled = false
  const first = service.status().then(state => { settled = true; return state })
  try {
    await Promise.race([started, first])
    assert.equal(settled, false, 'status should wait for the pending host inventory')
  } finally { releaseHostList() }
  const { targets } = await first
  assert.deepEqual(targets.slice(1).map(t => [t.environmentId, t.sshAlias, t.connected, t.state, t.auto]), [
    [remoteB, 'remote-b', true, 'needs_consent', false],
    [remoteA, 'remote-a', true, 'needs_consent', false]
  ])
  const previewA = await service.preview({ environmentId: 'remote-b', mode: 'once' })
  assert.equal(previewA.environmentId, remoteB)
  assert.equal(previewA.sshAlias, 'remote-b')
  const previewH = await service.preview({ environmentId: remoteA, sshAlias: 'remote-a-override', mode: 'once' })
  assert.equal(previewH.sshAlias, 'remote-a-override')
  assert.deepEqual(catalogs, ['remote-b', 'remote-a'])
  assert.equal(existsSync(join(env.remoteHome, '.podpost')), false, 'preview must not install anything')
  const synced = await service.syncRemote({ environmentId: 'remote-a', consentId: previewH.consentId, sshAlias: 'remote-a-override' })
  assert.equal(synced.targets.find(target => target.environmentId === remoteA).installedVersion, agentPayload().version)
  assert.equal(synced.targets.find(target => target.environmentId === remoteA).sshAlias, 'remote-a-override')
  const removed = await service.removeRemote('remote-a')
  assert.equal(removed.targets.find(target => target.environmentId === remoteA).state, 'needs_consent')
  assert.equal(existsSync(join(env.remoteHome, '.podpost/mcp/mcp.js')), false)
})

test('SSH previews bind mode, owner, alias and pair generation; no credentials reach a changed peer', async t => {
  const env = paired(t)
  let now = 0
  const remote = new McpRemote(env.run, undefined, () => now)
  const preview = await remote.preview('paired', undefined, 'once', 'alice', true)
  assert.deepEqual(preview.willRegisterAgents, ['kimi'])
  assert.deepEqual(preview.manualAgents, ['opencode'])
  const input = { environmentId: 'paired', consentId: preview.consentId }
  await assert.rejects(remote.consume(input, 'auto', 'alice'), { code: 'invalid_params' })
  await assert.rejects(remote.consume(input, 'once', 'bob'), { code: 'invalid_params' })
  await assert.rejects(remote.consume({ ...input, sshAlias: 'wrong' }, 'once', 'alice'), { code: 'invalid_params' })
  now = 300_001
  await assert.rejects(remote.consume(input, 'once', 'alice'), { code: 'invalid_params' })
  const current = await remote.preview('paired', undefined, 'once', 'alice', true)
  env.changeAnchor()
  await assert.rejects(remote.consume({ ...input, consentId: current.consentId }, 'once', 'alice'), { code: 'needs_link' })
  const bound = await remote.preview('paired', undefined, 'once', 'alice', true)
  const { binding } = await remote.consume({ ...input, consentId: bound.consentId }, 'once', 'alice')
  await assert.rejects(remote.consume({ ...input, consentId: bound.consentId }, 'once', 'alice'), { code: 'invalid_params' })
  process.env.MCP_TEST_REMOTE = env.localHome
  await assert.rejects(remote.execute(binding, { action: 'account', credential: { owner: 'alice', url: 'https://example.invalid/', token: 'test-secret' } }))
  assert.ok(!readFileSync(env.frames, 'utf8').includes('test-secret'))
  assert.equal(existsSync(join(env.localHome, '.podpost/plugin-account/account.json')), false)
})

test('remote credentials travel only on stdin and offline logout is journaled and cleared before another sync', async t => {
  const env = paired(t)
  const remote = new McpRemote(env.run)
  const service = new McpService({ ...env.deps, remote })
  t.after(() => service.dispose())
  const credential = { owner: 'alice', url: 'https://example.invalid/', token: 'test-secret-1' }
  await service.setSession('alice', credential)
  const preview = await service.preview({ environmentId: 'paired', mode: 'auto' })
  const synced = await service.setRemoteAuto({ environmentId: 'paired', enabled: true, consentId: preview.consentId })
  const target = synced.targets.find(item => item.environmentId === 'paired')
  assert.equal(target.account, 'synced')
  const remoteRoot = join(env.remoteHome, '.podpost/mcp')
  assert.equal(readFileSync(join(remoteRoot, 'mcp.js'), 'utf8'), releaseTools.renderLauncherSource())
  assert.equal(readFileSync(join(remoteRoot, 'podpost.js'), 'utf8'), releaseTools.renderCliLauncherSource())
  assert.equal(target.installedVersion, agentPayload().version)
  assert.deepEqual(target.entries.map(item => [item.id, item.state]), [['kimi', 'managed'], ['opencode', 'manual']])
  const path = join(env.remoteHome, '.podpost/plugin-account/account.json')
  assert.deepEqual(read(path), { backend: 'lite', ...credential })
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700)
  assert.ok(!readFileSync(env.argv, 'utf8').includes(credential.token))
  assert.ok(readFileSync(env.frames, 'utf8').includes(credential.token))
  assert.ok(!JSON.stringify([...env.storage]).includes(credential.token))
  assert.equal((await service.status(true)).targets.find(item => item.environmentId === 'paired').account, 'synced')

  writeFileSync(env.marker, '')
  await service.setSession('')
  assert.equal((await service.status()).targets.find(item => item.environmentId === 'paired').account, 'pending_clear')
  assert.ok(existsSync(path))
  service.dispose()
  const restarted = new McpService({ ...env.deps, remote: new McpRemote(env.run) })
  t.after(() => restarted.dispose())
  await restarted.setSession('bob', { ...credential, owner: 'bob', token: 'test-secret-2' })
  rmSync(env.marker)
  const recovered = await restarted.reconcile()
  assert.equal(recovered.targets.find(item => item.environmentId === 'paired').account, 'absent')
  assert.equal(existsSync(path), false)
  const actions = readFileSync(env.frames, 'utf8').trim().split('\n').map(item => JSON.parse(item).action)
  assert.deepEqual(actions.slice(-6), ['install', 'account', 'agents', 'status', 'agents', 'clear'])
  const removed = await restarted.removeRemote('paired')
  assert.equal(removed.targets.find(item => item.environmentId === 'paired').installedVersion, undefined)
  assert.equal(existsSync(join(env.remoteHome, '.podpost/mcp/mcp.js')), false)
  assert.deepEqual(readdirSync(join(env.remoteHome, '.podpost/mcp/releases')), [])
})

test('remote account synchronization keeps the selected Lite backend and storage permissions', async t => {
  const env = paired(t)
  const service = new McpService({ ...env.deps, remote: new McpRemote(env.run) })
  t.after(() => service.dispose())
  const credential = { backend: 'lite', owner: 'alice', url: 'https://lite.example.invalid', token: 'fixture-token' }
  await service.setSession(credential.owner, credential)
  const preview = await service.preview({ environmentId: 'paired', mode: 'once' })
  await service.syncRemote({ environmentId: 'paired', consentId: preview.consentId })
  const path = join(env.remoteHome, '.podpost/plugin-account/account.json')
  assert.deepEqual(read(path), credential)
  assert.equal(statSync(path).mode & 0o777, 0o600)
})

test('remote auto-upgrade upgrades a manually synced 0.3.0 release and survives restart', async t => {
  const env = paired(t)
  const create = (payload = agentPayload) => {
    const service = new McpService({ ...env.deps, remote: new McpRemote(env.run), payload })
    t.after(() => service.dispose())
    return service
  }
  const legacyRoot = join(env.root, 'legacy-agent')
  cpSync(pkg, legacyRoot, { recursive: true })
  const manifest = join(legacyRoot, 'package.json')
  writeFileSync(manifest, JSON.stringify({ ...read(manifest), version: '0.3.0' }))
  const legacy = create(() => installer.fromSource(legacyRoot))
  const target = state => state.targets.find(item => item.environmentId === 'paired')
  const credential = { owner: 'alice', url: 'https://example.invalid/', token: 'fixture-token' }
  await legacy.setSession('alice', credential)

  const authorize = async (service, mode) => {
    const { consentId } = await service.preview({ environmentId: 'paired', mode })
    return { environmentId: 'paired', consentId }
  }
  const once = await authorize(legacy, 'once')
  await assert.rejects(legacy.setRemoteAuto({ ...once, enabled: true }), { code: 'invalid_params' })
  const manual = target(await legacy.syncRemote(once))
  assert.equal(manual.account, 'synced')
  assert.equal(manual.installedVersion, '0.3.0')
  assert.equal(manual.auto, false)
  legacy.dispose()

  const service = create()
  await service.setSession('alice', credential)
  const auto = await authorize(service, 'auto')
  assert.equal(target(await service.status()).auto, false)
  writeFileSync(env.marker, '')
  const failed = target(await service.setRemoteAuto({ ...auto, enabled: true }))
  assert.equal(failed.auto, true, 'consent was persisted before connecting over SSH')
  assert.equal(failed.installedVersion, '0.3.0')
  assert.equal(failed.error?.code, 'offline')
  assert.equal(env.storage.get('bundled-mcp').remotes.paired.auto, true)
  await assert.rejects(service.setRemoteAuto({ ...auto, enabled: true }), { code: 'invalid_params' })
  rmSync(env.marker)
  const upgraded = target(await service.setRemoteAuto({ ...await authorize(service, 'auto'), enabled: true }))
  assert.equal(upgraded.auto, true)
  assert.equal(upgraded.account, 'synced')
  assert.equal(upgraded.installedVersion, agentPayload().version)
  assert.equal(upgraded.error, undefined)
  assert.equal(target(await service.syncRemote(await authorize(service, 'once'))).auto, true)
  service.dispose()

  const restarted = create()
  await restarted.setSession('alice', credential)
  assert.equal(target(await restarted.status()).auto, true)
  const disabled = target(await restarted.setRemoteAuto({ environmentId: 'paired', enabled: false }))
  assert.equal(disabled.auto, false)
  assert.equal(disabled.account, 'absent')
  assert.equal(disabled.installedVersion, agentPayload().version)
  restarted.dispose()
  assert.equal(target(await create().status()).auto, false)
})

test('a failed authorization save never exposes auto-upgrade or starts a remote install', async t => {
  const env = paired(t)
  let failWrite
  let saveStarted
  const saving = new Promise(resolve => { saveStarted = resolve })
  const service = new McpService({ ...env.deps, remote: new McpRemote(env.run), storage: {
    ...env.deps.storage,
    set: () => new Promise((_, reject) => { failWrite = reject; saveStarted() })
  } })
  t.after(() => service.dispose())
  await service.setSession('alice')
  const { consentId } = await service.preview({ environmentId: 'paired', mode: 'auto' })
  const enable = service.setRemoteAuto({ environmentId: 'paired', enabled: true, consentId })
  const rejected = assert.rejects(enable, { code: 'unavailable' })
  await saving
  const target = state => state.targets.find(item => item.environmentId === 'paired')
  assert.equal(target(await service.status()).auto, false)
  failWrite(new Error('storage unavailable'))
  await rejected
  assert.equal(target(await service.status()).auto, false)
  assert.equal(target(await service.status()).state, 'needs_consent')
  assert.equal(existsSync(join(env.remoteHome, '.podpost')), false)
})

test('retrying an offline account-only cleanup preserves the remote installation and registrations', async t => {
  const env = paired(t)
  const service = new McpService({ ...env.deps, remote: new McpRemote(env.run) })
  t.after(() => service.dispose())
  await service.setSession('alice', { owner: 'alice', url: 'https://example.invalid/', token: 'fixture-token' })
  const preview = await service.preview({ environmentId: 'paired', mode: 'auto' })
  await service.setRemoteAuto({ environmentId: 'paired', enabled: true, consentId: preview.consentId })
  const path = join(env.remoteHome, '.podpost/plugin-account/account.json')
  const launcher = join(env.remoteHome, '.podpost/mcp/mcp.js')
  const config = join(env.remoteHome, '.kimi-code/mcp.json')
  const bytes = readFileSync(config, 'utf8')
  writeFileSync(env.marker, '')
  const pending = await service.setRemoteAuto({ environmentId: 'paired', enabled: false })
  const target = pending.targets.find(item => item.environmentId === 'paired')
  assert.equal(target.account, 'pending_clear')
  assert.equal(target.pendingClearMode, 'account')
  assert.ok(existsSync(path))
  rmSync(env.marker)
  const cleaned = (await service.retryRemoteClear('paired')).targets.find(item => item.environmentId === 'paired')
  assert.equal(cleaned.account, 'absent')
  assert.equal('pendingClearMode' in cleaned, false)
  assert.equal(existsSync(path), false)
  assert.ok(existsSync(launcher))
  assert.equal(readFileSync(config, 'utf8'), bytes)
  assert.equal(readFileSync(env.frames, 'utf8').trim().split('\n').map(JSON.parse).at(-1).action, 'clear')
  writeFileSync(env.marker, '')
  const removal = await service.removeRemote('paired')
  assert.equal(removal.targets.find(item => item.environmentId === 'paired').pendingClearMode, 'remove')
  rmSync(env.marker)
  await service.retryRemoteClear('paired')
  assert.equal(existsSync(launcher), false)
})

test('legacy default-on is read-only until the reviewed profile paths are approved', async t => {
  const env = paired(t)
  env.storage.set('bundled-mcp', { localAuto: true })
  const agents = ['codex', 'kimi'].map(id => ({ id, name: id }))
  const run = args => args[0] === 'agent' ? Promise.resolve({ agents }) : env.run(args)
  const create = () => {
    const service = new McpService({ ...env.deps, remote: new McpRemote(run) })
    t.after(() => service.dispose())
    return service
  }
  const settings = join(env.localHome, '.codex')
  mkdirSync(settings)
  const marker = join(env.localHome, 'codex-invoked')
  tool(join(env.root, 'bin'), 'codex', "require('fs').writeFileSync(" + JSON.stringify(marker) + ", 'yes');console.log('[]')")
  const service = create()
  const account = { owner: 'alice', url: 'https://example.invalid', token: 'local-test' }
  await service.setSession(account.owner, account)
  await service.init()
  service.writeAccount(account.owner, account.url, account.token)
  assert.equal((await service.reconcile()).localAuto, false)
  await service.status(true)
  const preview = await service.previewLocal('auto')
  const kimi = join(env.localHome, '.kimi-code', 'mcp.json')
  assert.deepEqual(preview.configPaths, [join(settings, 'config.toml'), kimi])
  assert.equal(preview.runtimePath, join(env.deps.podpost, 'mcp'))
  await assert.rejects(service.syncLocal(preview.consentId), { code: 'needs_consent' })
  assert.equal(existsSync(marker), false)
  assert.equal(existsSync(env.deps.podpost), false)
  assert.equal(existsSync(kimi), false)
  assert.equal((await service.setAutoInstall(true, preview.consentId)).localAuto, true)
  assert.ok(existsSync(marker) && existsSync(kimi))
  assert.equal(read(preview.accountPath).owner, account.owner)
  assert.equal((await create().reconcile()).localAuto, true)
  await assert.rejects(service.setAutoInstall(true, preview.consentId), { code: 'needs_consent' })
})

test('disabled local auto-install rehydrates installed and uninstalled states on first status after restart', async t => {
  const env = paired(t)
  const service = () => new McpService({ ...env.deps, remote: new McpRemote(env.run) })
  const original = service()
  t.after(() => original.dispose())
  assert.equal((await manualSync(original)).targets[0].installedVersion, agentPayload().version)
  await original.setAutoInstall(false)
  original.dispose()
  const restarted = service()
  t.after(() => restarted.dispose())
  const first = await restarted.status()
  assert.equal(first.localAuto, false)
  assert.equal(first.targets[0].installedVersion, agentPayload().version)
  assert.equal(first.targets[0].node.path, node.path)
  await restarted.uninstallLocal()
  restarted.dispose()
  const uninstalled = service()
  t.after(() => uninstalled.dispose())
  await uninstalled.reconcile()
  const after = await uninstalled.status()
  assert.equal(after.localAuto, false)
  assert.equal(after.targets[0].installedVersion, undefined)
  assert.equal(existsSync(after.launcherPath), false)
})

test('Worker MCP IPC starts with its session and journals remote cleanup when logout completes', async t => {
  const env = paired(t)
  const [{ mockHost, mountWorker }, { start }] = await Promise.all([import('orca/testing'), import('./worker.ts')])
  const { startLite } = createRequire(import.meta.url)('../agent/test/support/lite-server.js')
  const server = await startLite(['alice'])
  t.after(() => server.close())
  const token = server.users.alice
  const host = mockHost({ storage: { username: 'alice', 'orca-bin': process.execPath,
    'session.backend': { backend: 'lite', serverUrl: server.url } }, secrets: { podpost_token: token } })
  let desk
  const worker = await mountWorker({
    default: orca => {
      desk = start(orca, {
        accountHome: join(env.localHome, '.podpost'),
        orcaSpawn: async (_bin, args) => {
          try {
            const result = args[0] === 'status' ? { appRunning: true } : args[0] === 'worktree' ? { worktrees: [] } : await env.run(args)
            return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, result }) }
          } catch {
            return { code: 1, timedOut: false, stdout: JSON.stringify({ ok: false, error: { code: 'fixture_refused' } }) }
          }
        }
      })
    },
    deactivate: () => desk?.dispose()
  }, { host })
  t.after(() => worker.deactivate())
  assert.equal((await worker.request('mcp.status', {})).localAuto, false)
  assert.equal(existsSync(join(env.localHome, '.podpost/mcp')), false)
  assert.equal(existsSync(join(env.localHome, '.podpost/plugin-account/account.json')), false)
  await assert.rejects(worker.request('mcp.syncLocal', {}))
  await assert.rejects(worker.request('mcp.setAutoInstall', { enabled: true }))
  const once = await worker.request('mcp.localPreview', { mode: 'once' })
  await worker.request('mcp.syncLocal', { consentId: once.consentId })
  await assert.rejects(worker.request('mcp.syncLocal', { consentId: once.consentId }))
  const preview = await worker.request('mcp.remotePreview', { environmentId: 'paired', mode: 'once' })
  assert.equal(preview.willSyncAccount, true)
  assert.equal((await worker.request('mcp.syncRemote', { environmentId: 'paired', consentId: preview.consentId }))
    .targets.find(target => target.environmentId === 'paired').account, 'synced')
  const auto = await worker.request('mcp.remotePreview', { environmentId: 'paired', mode: 'auto' })
  assert.equal((await worker.request('mcp.setRemoteAuto', {
    environmentId: 'paired', sshAlias: auto.sshAlias, consentId: auto.consentId, enabled: true
  })).targets.find(target => target.environmentId === 'paired').auto, true)
  assert.equal(host.data().storage['bundled-mcp'].remotes.paired.auto, true)
  const local = join(env.localHome, '.podpost/plugin-account/account.json')
  assert.equal(read(local).token, token)
  writeFileSync(env.marker, '')
  assert.deepEqual(await worker.request('session.logout'), { ok: true })
  assert.equal(existsSync(local), false)
  const after = await worker.request('mcp.status', {})
  assert.equal(after.targets.find(target => target.environmentId === 'paired').account, 'pending_clear')
  assert.ok(worker.posts.some(post => post.event === 'mcp.changed'))
  assert.ok(!JSON.stringify(worker.posts).includes(token))
  assert.equal(host.data().storage['bundled-mcp'].remotes.paired.clear, true)
})
