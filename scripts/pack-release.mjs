import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import release from '../agent/lib/release-manifest.js'

const { RUNTIME_FILES, createReleaseManifest } = release
const legal = ['LICENSE', 'NOTICE']
// Keep the public source free of the retired provider name as a literal.
const retiredProvider = ['evo', 'verse'].join('')
const agentPaths = RUNTIME_FILES.map(name => 'agent/' + name)
const tools = ['inbox', 'claim', 'release', 'status', 'handled', 'reply', 'send', 'rooms',
  'room_messages', 'room_manage', 'card_close'].map(name => 'podpost_' + name).sort()

function run(command, args, options) {
  return execFileSync(command, args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: 120000,
    maxBuffer: 16 * 1024 * 1024, ...options })
}

function sourceFiles(source, commit) {
  const root = fs.realpathSync(source)
  const git = (...args) => run('git', ['-C', root, ...args])
  const revision = commit && git('rev-parse', '--verify', '--end-of-options', commit + '^{commit}').toString().trim()
  const manifest = JSON.parse(revision ? git('show', revision + ':orca-plugin.json') : read('orca-plugin.json'))
  const images = [manifest.icon, manifest.cover?.path, ...(manifest.screenshots || []).map(image => image.path)]
    .filter(name => name !== undefined)
  for (const name of images) {
    assert.match(name, /^(?:assets|docs\/screenshots\/en)\/[\w-]+\.png$/, 'Unexpected market image path')
  }
  // The plugin ships its manifest and production TypeScript modules under src/.
  function pluginModule(name) {
    return /^src\/(?:[\w-]+\/)*[\w-]+\.ts$/.test(name) &&
      !/(?:^|\/)(?:tests?|__tests__|fixtures|verification|node_modules)\//.test(name)
  }
  const required = [...legal, ...images, 'orca-plugin.json', 'src/mcp-release.cjs', 'src/mcp-ssh.cjs', ...agentPaths,
    'src/windows-cli.ts', 'src/panel/i18n.ts', 'src/panel/i18n-en.ts', 'src/panel/views/language.ts']
  if (revision) {
    const entries = new Map()
    for (const row of git('ls-tree', '-rz', revision, '--', 'src', ...required).toString().split('\0').filter(Boolean)) {
      const tab = row.indexOf('\t')
      const name = row.slice(tab + 1)
      if (!required.includes(name) && !pluginModule(name)) continue
      const [mode, type, hash] = row.slice(0, tab).split(' ')
      assert.ok(type === 'blob' && ['100644', '100755'].includes(mode), 'Expected regular file: ' + name)
      entries.set(name, git('cat-file', 'blob', hash))
    }
    for (const name of required) assert.ok(entries.has(name), 'Missing file: ' + name)
    return entries
  }
  function read(name) {
    const file = path.join(root, name)
    assert.ok(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file, 'Expected regular file: ' + name)
    return fs.readFileSync(file)
  }
  const entries = new Map(required.map(name => [name, read(name)]))
  function walk(dir) {
    const full = path.join(root, dir)
    assert.ok(fs.lstatSync(full).isDirectory())
    for (const child of fs.readdirSync(full, { withFileTypes: true })) {
      const name = dir + '/' + child.name
      if (child.isSymbolicLink() && pluginModule(name + '/module.ts')) throw new Error('Invalid source directory: ' + name)
      if (child.isDirectory() && pluginModule(name + '/module.ts')) walk(name)
      else if (pluginModule(name)) entries.set(name, read(name))
    }
  }
  walk('src')
  return entries
}

function verifyZip({ work, zip, folder, files, agentVersion, digest }) {
  const expectedZip = [...files.keys()].map(name => folder + '/' + name).sort()
  assert.deepEqual(run('unzip', ['-Z1', zip]).toString().trimEnd().split('\n').sort(), expectedZip)
  const extracted = path.join(work, 'extracted')
  fs.mkdirSync(extracted)
  run('unzip', ['-q', zip, '-d', extracted])
  const plugin = path.join(extracted, folder)
  for (const [name, bytes] of files) {
    const file = path.join(plugin, name)
    assert.ok(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file, name)
    assert.ok(fs.readFileSync(file).equals(bytes), 'ZIP content differs: ' + name)
  }
  const orca = process.env.ORCA_CLI_COMMAND || 'orca'
  for (const check of ['validate', 'check']) run(orca, ['plugin', check, plugin])

  // Exercise the extracted runtime without inheriting desktop credentials.
  const home = path.join(work, 'home')
  fs.mkdirSync(home)
  const env = { PATH: process.env.PATH, HOME: home }
  const installed = path.join(plugin, 'agent')
  assert.equal(createReleaseManifest(installed).digest, digest)
  const cli = path.join(installed, 'bin', 'podpost.js')
  assert.equal(run(process.execPath, [cli, '--version'], { env }).toString().trim(), agentVersion)
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'podpost-release', version: '1' } } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' }
  ]
  const input = requests.map(r => JSON.stringify({ jsonrpc: '2.0', ...r }) + '\n').join('')
  const lines = run(process.execPath, [path.join(installed, 'mcp.js')], { env, input }).toString().trim().split('\n')
  const replies = lines.map(line => JSON.parse(line))
  assert.deepEqual(replies.map(r => [r.jsonrpc, r.id]), [['2.0', 1], ['2.0', 2]])
  assert.deepEqual(replies[0].result.serverInfo, { name: 'podpost', version: agentVersion })
  assert.deepEqual(replies[1].result.tools.map(tool => tool.name).sort(), tools)
}

function pack(options) {
  assert.ok(options.out, 'Pass --out <new or empty directory>')
  const files = sourceFiles(options.source || '.', options.commit)
  const { version } = JSON.parse(files.get('orca-plugin.json'))
  const pkg = JSON.parse(files.get('agent/package.json'))
  for (const v of [version, pkg.version]) assert.match(v, /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
  if (!options['allow-version-mismatch']) assert.equal(version, pkg.version, 'Plugin and agent version mismatch')
  assert.equal(pkg.name, 'podpost')
  assert.deepEqual([...pkg.files].sort(), RUNTIME_FILES)
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
    assert.deepEqual(Object.keys(pkg[field] || {}), [], 'Runtime dependencies are not allowed')
  }
  const out = path.resolve(options.out)
  if (fs.existsSync(out)) assert.ok(fs.lstatSync(out).isDirectory() && !fs.readdirSync(out).length, 'Output directory must be empty')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const work = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'podpost-pack-')))
  let staging
  try {
    staging = fs.mkdtempSync(path.join(path.dirname(out), '.podpost-pack-'))
    const folder = 'Podpost-' + version
    const plugin = path.join(work, folder)
    for (const [name, bytes] of files) {
      if ((folder + '/' + name).toLowerCase().includes(retiredProvider) ||
          bytes.toString('utf8').toLowerCase().includes(retiredProvider)) {
        throw new Error('Private provider name in release payload')
      }
      const target = path.join(plugin, name)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, bytes, { mode: name === 'agent/bin/podpost.js' ? 0o755 : 0o644 })
    }
    const agent = path.join(plugin, 'agent')
    const { digest } = createReleaseManifest(agent)
    const zip = path.join(staging, folder + '.zip')
    run('zip', ['-qX', zip, '-@'], { cwd: work,
      input: [...files.keys()].sort().map(name => folder + '/' + name + '\n').join('') })
    if (options.verify) verifyZip({ work, zip, folder, files, agentVersion: pkg.version, digest })
    fs.renameSync(staging, out)
    console.log(path.join(out, folder + '.zip'))
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
    if (staging) fs.rmSync(staging, { recursive: true, force: true })
  }
}

try {
  const { values } = parseArgs({ options: { source: { type: 'string' }, commit: { type: 'string' },
    out: { type: 'string' }, verify: { type: 'boolean' }, 'allow-version-mismatch': { type: 'boolean' } } })
  pack(values)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
