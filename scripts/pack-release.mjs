import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import release from '../agent/lib/release-manifest.js'

const { RUNTIME_FILES, createReleaseManifest } = release
const legal = ['LICENSE', 'NOTICE']
// Keep the public source free of the retired provider name as a literal.
const retiredProvider = ['evo', 'verse'].join('')
const agentRuntimePaths = RUNTIME_FILES.map(name => 'agent/' + name)
const standaloneAgentExtras = ['agent/podpost.js', 'agent/panel-daemon.cjs', 'agent/panel-ui.html']
const tools = ['inbox', 'claim', 'release', 'status', 'handled', 'reply', 'send', 'rooms',
  'room_messages', 'room_manage', 'card_close', 'panel'].map(name => 'podpost_' + name).sort()

const EXECUTABLE_PATHS = new Set([
  'agent/bin/podpost.js',
  'agent/podpost.js',
  'agent/panel-daemon.cjs',
  'hooks/session-start.js',
  'plugins/codex/scripts/podpost-mcp.mjs',
  'plugins/codex/scripts/podpost-unread-hook.mjs'
])

const PLATFORMS = ['server', 'orca', 'claude-code', 'codex', 't3code']

const PLATFORM_FOLDER_PREFIX = {
  server: 'Podpost-Server-',
  orca: 'Podpost-Orca-',
  'claude-code': 'Podpost-Claude-Code-',
  codex: 'Podpost-Codex-',
  t3code: 'Podpost-T3-Code-'
}

const SERVER_PATHS = [
  '.dockerignore',
  'Dockerfile',
  'docker-compose.yml',
  'docs/self-hosting.md',
  'server/README.md',
  'server/accounts.js',
  'server/attachments.js',
  'server/docker-compose.yml',
  'server/http.js',
  'server/index.html',
  'server/index.js',
  'server/messages.js',
  'server/package.json',
  'server/policy.js',
  'server/preferences.js',
  'server/room-bots.js',
  'server/room-http.js',
  'server/room-messages.js',
  'server/room-model.js',
  'server/room-schema.js',
  'server/rooms.js',
  'server/store.js',
  'server/stream.js'
]

const CLAUDE_CODE_PATHS = [
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  '.mcp.json',
  'assets/icon.png',
  'commands/inbox.md',
  'commands/panel.md',
  'commands/reply.md',
  'commands/rooms.md',
  'commands/send.md',
  'skills/podpost/SKILL.md',
  'hooks/hooks.json',
  'hooks/session-start.js',
  'docs/claude-code-integration.md'
]

const CODEX_PATHS = [
  '.agents/plugins/marketplace.json',
  '.codex-plugin/plugin.json',
  'plugins/codex/.codex-plugin/plugin.json',
  'plugins/codex/.mcp.json',
  'plugins/codex/assets/podpost-icon.svg',
  'plugins/codex/assets/podpost-logo.svg',
  'plugins/codex/hooks/hooks.json',
  'plugins/codex/scripts/podpost-mcp.mjs',
  'plugins/codex/scripts/podpost-unread-hook.mjs',
  'plugins/codex/skills/podpost/SKILL.md',
  'docs/codex-integration.md'
]

const T3CODE_PATHS = [
  'docs/t3code-integration.md'
]

const FORBIDDEN_BY_PLATFORM = {
  server: [
    /^orca-plugin\.json$/, /^src\//, /^agent\//, /^assets\//,
    /^\.claude-plugin\//, /^commands\//, /^hooks\//, /^skills\//, /^\.mcp\.json$/,
    /^\.agents\//, /^\.codex-plugin\//, /^plugins\/codex\//,
    /^docs\/(?:claude-code|codex|t3code)-integration\.md$/,
    /^server\/test\//
  ],
  orca: [
    /^server\//, /^Dockerfile$/, /^docker-compose\.yml$/, /^\.dockerignore$/, /^docs\/self-hosting\.md$/,
    /^\.claude-plugin\//, /^commands\//, /^skills\//, /^hooks\//, /^\.mcp\.json$/,
    /^\.agents\//, /^\.codex-plugin\//, /^plugins\/codex\//,
    /^src\/standalone\//, /^src\/host\/(?:claude-code|codex|t3code|composite-adapter)/,
    /^docs\/(?:claude-code|codex|t3code)-integration\.md$/,
    /^agent\/(?:panel-daemon\.cjs|panel-ui\.html|podpost\.js)$/
  ],
  'claude-code': [
    /^server\//, /^Dockerfile$/, /^docker-compose\.yml$/, /^\.dockerignore$/, /^docs\/self-hosting\.md$/,
    /^orca-plugin\.json$/, /^src\//,
    /^\.agents\//, /^\.codex-plugin\//, /^plugins\/codex\//,
    /^docs\/(?:codex|t3code)-integration\.md$/
  ],
  codex: [
    /^server\//, /^Dockerfile$/, /^docker-compose\.yml$/, /^\.dockerignore$/, /^docs\/self-hosting\.md$/,
    /^orca-plugin\.json$/, /^src\//,
    /^\.claude-plugin\//, /^commands\//, /^hooks\//, /^skills\//, /^\.mcp\.json$/,
    /^docs\/(?:claude-code|t3code)-integration\.md$/
  ],
  t3code: [
    /^server\//, /^Dockerfile$/, /^docker-compose\.yml$/, /^\.dockerignore$/, /^docs\/self-hosting\.md$/,
    /^orca-plugin\.json$/, /^src\//,
    /^\.claude-plugin\//, /^commands\//, /^hooks\//, /^skills\//, /^\.mcp\.json$/,
    /^\.agents\//, /^\.codex-plugin\//, /^plugins\/codex\//,
    /^docs\/(?:claude-code|codex)-integration\.md$/
  ]
}

function platformReadme(platform, version) {
  if (platform === 'server') {
    return Buffer.from([
      `# Podpost Server (${version})`,
      '',
      'Self-hosted, single-container collaboration server for Podpost — zero external databases, zero cloud lock-in. Runs on Node.js 24 + built-in SQLite + SSE, serving teammates across **Orca**, **Claude Code**, **Codex**, and **T3 Code**.',
      '',
      '## Option A: Docker Compose (Recommended)',
      '',
      '```sh',
      'docker compose up -d',
      'curl -fsS http://localhost:8177/api/health',
      'docker compose exec podpost node /app/server/index.js invite --note "alice"',
      '```',
      '',
      '## Option B: Bare-Metal Node.js 24 (Zero Dependencies)',
      '',
      '```sh',
      'PORT=8177 DATA_DIR=./data node server/index.js',
      '# In another terminal, generate a single-use invite code:',
      'DATA_DIR=./data node server/index.js invite --note "alice"',
      '```',
      '',
      '## Configuration',
      '',
      '| Variable | Default | Description |',
      '| :--- | :--- | :--- |',
      '| `PORT` | `8177` | HTTP listen port |',
      '| `DATA_DIR` | `./data` (`/data` in Docker) | Persistent directory for SQLite database and attachments |',
      '| `PUBLIC_URL` | *(empty)* | Optional external base URL shown in startup logs |',
      '',
      '## Full Documentation',
      '',
      '- Self-Hosting, HTTPS & Reverse Proxy Guide: [`docs/self-hosting.md`](docs/self-hosting.md)',
      '- Server HTTP API, SSE & Backup Reference: [`server/README.md`](server/README.md)',
      ''
    ].join('\n'), 'utf8')
  }
  if (platform === 'claude-code') {
    return Buffer.from([
      `# Podpost for Claude Code (${version})`,
      '',
      'Podpost brings lightweight, self-hosted agentic collaboration into Claude Code. Receive structured context cards from teammates, claim tasks, report live progress, collaborate in group rooms, and return verified `Re:` cards without copy-paste.',
      '',
      'This standalone package bundles five `/podpost:*` slash commands, the Podpost skill, a non-blocking `SessionStart` unread hook, a zero-dependency 12-tool MCP server (`ui://podpost/panel.html`), and the local 4-Tab visual panel.',
      '',
      '## Quick Start',
      '',
      '```sh',
      'claude plugin marketplace add ./Podpost-Claude-Code-' + version,
      'claude plugin install podpost',
      'node ./Podpost-Claude-Code-' + version + '/agent/podpost.js panel',
      '```',
      '',
      'Full guide: [`docs/claude-code-integration.md`](docs/claude-code-integration.md).',
      ''
    ].join('\n'), 'utf8')
  }
  if (platform === 'codex') {
    return Buffer.from([
      `# Podpost for Codex (${version})`,
      '',
      'Native Codex plugin for Codex Desktop & CLI with 12-tool MCP, MCP Apps embedded panel (`ui://podpost/panel.html`), and local 4-Tab panel.',
      '',
      '## Quick Start',
      '',
      '```sh',
      'codex plugin marketplace add ./Podpost-Codex-' + version,
      'codex plugin add podpost@podpost',
      'node ./Podpost-Codex-' + version + '/agent/podpost.js panel',
      '```',
      '',
      'Full guide: [`docs/codex-integration.md`](docs/codex-integration.md).',
      ''
    ].join('\n'), 'utf8')
  }
  return Buffer.from([
    `# Podpost for T3 Code (${version})`,
    '',
    'Zero-intrusion T3 Code local control-plane panel, 12-tool MCP runtime, and opt-in MCP configuration helper.',
    '',
    '## Quick Start',
    '',
    '```sh',
    'node ./Podpost-T3-Code-' + version + '/agent/podpost.js panel',
    'node ./Podpost-T3-Code-' + version + '/agent/podpost.js t3code-mcp preview',
    '```',
    '',
    'Full guide: [`docs/t3code-integration.md`](docs/t3code-integration.md).',
    ''
  ].join('\n'), 'utf8')
}

function run(command, args, options) {
  return execFileSync(command, args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: 120000,
    maxBuffer: 16 * 1024 * 1024, ...options })
}

function createSourceReader(source, commit) {
  const root = fs.realpathSync(source)
  const git = (...args) => run('git', ['-C', root, ...args])
  const revision = commit && git('rev-parse', '--verify', '--end-of-options', commit + '^{commit}').toString().trim()

  function readList(paths) {
    if (revision) {
      const entries = new Map()
      for (const row of git('ls-tree', '-rz', revision, '--', ...paths).toString().split('\0').filter(Boolean)) {
        const tab = row.indexOf('\t')
        const name = row.slice(tab + 1)
        const [mode, type, hash] = row.slice(0, tab).split(' ')
        assert.ok(type === 'blob' && ['100644', '100755'].includes(mode), 'Expected regular file: ' + name)
        entries.set(name, git('cat-file', 'blob', hash))
      }
      for (const name of paths) assert.ok(entries.has(name), 'Missing file: ' + name)
      return entries
    }
    const entries = new Map()
    for (const name of paths) {
      const file = path.join(root, name)
      assert.ok(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file, 'Expected regular file: ' + name)
      entries.set(name, fs.readFileSync(file))
    }
    return entries
  }

  function readOrcaSrcModules() {
    function isOrcaModule(name) {
      if (!/^src\/(?:[\w-]+\/)*[\w-]+\.ts$/.test(name)) return false
      if (/(?:^|\/)(?:tests?|__tests__|fixtures|verification|node_modules)\//.test(name)) return false
      if (name.startsWith('src/standalone/')) return false
      if (/^src\/host\/(?:claude-code|codex|t3code|composite-adapter)/.test(name)) return false
      return true
    }
    const entries = new Map()
    if (revision) {
      for (const row of git('ls-tree', '-rz', revision, '--', 'src').toString().split('\0').filter(Boolean)) {
        const tab = row.indexOf('\t')
        const name = row.slice(tab + 1)
        if (!isOrcaModule(name)) continue
        const [mode, type, hash] = row.slice(0, tab).split(' ')
        assert.ok(type === 'blob' && ['100644', '100755'].includes(mode), 'Expected regular file: ' + name)
        entries.set(name, git('cat-file', 'blob', hash))
      }
      return entries
    }
    function walk(dir) {
      const full = path.join(root, dir)
      assert.ok(fs.lstatSync(full).isDirectory())
      for (const child of fs.readdirSync(full, { withFileTypes: true })) {
        const name = dir + '/' + child.name
        if (child.isSymbolicLink() && isOrcaModule(name + '/module.ts')) throw new Error('Invalid source directory: ' + name)
        if (child.isDirectory() && isOrcaModule(name + '/module.ts')) walk(name)
        else if (isOrcaModule(name)) {
          const file = path.join(root, name)
          assert.ok(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file, 'Expected regular file: ' + name)
          entries.set(name, fs.readFileSync(file))
        }
      }
    }
    walk('src')
    return entries
  }

  return { readList, readOrcaSrcModules }
}

function collectPlatformFiles(reader, platform, version) {
  if (platform === 'server') {
    const entries = reader.readList([...legal, ...SERVER_PATHS])
    entries.set('README.md', platformReadme('server', version))
    return entries
  }
  if (platform === 'orca') {
    const manifestBytes = reader.readList(['orca-plugin.json']).get('orca-plugin.json')
    const manifest = JSON.parse(manifestBytes)
    const images = [manifest.icon, manifest.cover?.path, ...(manifest.screenshots || []).map(image => image.path)]
      .filter(name => name !== undefined)
    for (const name of images) {
      assert.match(name, /^(?:assets|docs\/screenshots\/en)\/[\w-]+\.png$/, 'Unexpected market image path')
    }
    const required = [...legal, ...images, 'orca-plugin.json', 'src/mcp-release.cjs', 'src/mcp-ssh.cjs', ...agentRuntimePaths,
      'src/windows-cli.ts', 'src/panel/i18n.ts', 'src/panel/i18n-en.ts', 'src/panel/views/language.ts']
    const entries = reader.readList(required)
    for (const [name, bytes] of reader.readOrcaSrcModules()) entries.set(name, bytes)
    return entries
  }
  const base = [...legal, ...agentRuntimePaths, ...standaloneAgentExtras]
  const extra = platform === 'claude-code'
    ? CLAUDE_CODE_PATHS
    : platform === 'codex'
      ? CODEX_PATHS
      : T3CODE_PATHS
  const entries = reader.readList([...base, ...extra])
  entries.set('README.md', platformReadme(platform, version))
  return entries
}

function assertPlatformIsolation(platform, fileNames) {
  const forbidden = FORBIDDEN_BY_PLATFORM[platform]
  for (const name of fileNames) {
    assert.ok(!/(?:\.test\.|\/verification\/|\/test\/|\/\.git\/)/.test(name), `Test/internal file leaked into ${platform}: ${name}`)
    for (const pattern of forbidden) {
      assert.ok(!pattern.test(name), `Cross-platform file leaked into ${platform}: ${name}`)
    }
  }
}

function probeMcpStdio(scriptPath, env, expectedVersion, expectUiHtml) {
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      clientInfo: { name: 'podpost-release', version: '1' } } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    ...(expectUiHtml ? [{ id: 3, method: 'resources/read', params: { uri: 'ui://podpost/panel.html' } }] : [])
  ]
  const input = requests.map(r => JSON.stringify({ jsonrpc: '2.0', ...r }) + '\n').join('')
  const lines = run(process.execPath, [scriptPath], { env, input }).toString().trim().split('\n')
  const replies = lines.map(line => JSON.parse(line))
  const expectedIds = expectUiHtml ? [['2.0', 1], ['2.0', 2], ['2.0', 3]] : [['2.0', 1], ['2.0', 2]]
  assert.deepEqual(replies.map(r => [r.jsonrpc, r.id]), expectedIds)
  assert.deepEqual(replies[0].result.serverInfo, { name: 'podpost', version: expectedVersion })
  assert.deepEqual(replies[1].result.tools.map(tool => tool.name).sort(), tools)
  if (expectUiHtml) {
    const content = replies[2].result.contents[0]
    assert.equal(content.uri, 'ui://podpost/panel.html')
    assert.equal(content.mimeType, 'text/html;profile=mcp-app')
    assert.match(content.text, /window\.__PODPOST_MCP_APP__=true/)
  }
}

async function verifyServerPackage(pkgRoot, work, expectedVersion, allowVersionMismatch) {
  const serverPkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'server/package.json'), 'utf8'))
  if (!allowVersionMismatch) assert.equal(serverPkg.version, expectedVersion, 'Server package version mismatch')
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
    assert.deepEqual(Object.keys(serverPkg[field] || {}), [], 'Server runtime dependencies are not allowed')
  }
  assert.ok(fs.readFileSync(path.join(pkgRoot, 'Dockerfile'), 'utf8').includes('server/index.js'))
  assert.ok(fs.readFileSync(path.join(pkgRoot, 'docker-compose.yml'), 'utf8').includes('build: .'))

  const dataDir = path.join(work, 'server-data')
  fs.mkdirSync(dataDir, { recursive: true })
  const env = { PATH: process.env.PATH, PORT: '0', DATA_DIR: dataDir }
  const entry = path.join(pkgRoot, 'server', 'index.js')
  const child = spawn(process.execPath, [entry], { cwd: pkgRoot, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  try {
    const port = await new Promise((resolvePort, rejectPort) => {
      const timer = setTimeout(() => rejectPort(new Error(`Server failed to start within 15s.\nstdout: ${stdout}\nstderr: ${stderr}`)), 15000)
      child.stdout.on('data', chunk => {
        stdout += chunk.toString('utf8')
        const match = stdout.match(/Podpost listening on port (\d+)/)
        if (match) {
          clearTimeout(timer)
          resolvePort(Number(match[1]))
        }
      })
      child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
      child.once('error', err => { clearTimeout(timer); rejectPort(err) })
      child.once('exit', (code, signal) => {
        clearTimeout(timer)
        rejectPort(new Error(`Server exited early (code=${code}, signal=${signal}).\nstderr: ${stderr}`))
      })
    })

    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { connection: 'close' } })
    assert.equal(res.status, 200, 'Expected HTTP 200 from /api/health')
    const health = await res.json()
    assert.equal(health.ok, true, 'Expected ok: true from /api/health')
    assert.equal(health.api, 2, 'Expected api: 2 from /api/health')

    const invite = run(process.execPath, [entry, 'invite', '--note', 'verify'], {
      cwd: pkgRoot,
      env: { PATH: process.env.PATH, DATA_DIR: dataDir }
    }).toString().trim()
    assert.match(invite, /^[A-Za-z0-9_-]{12,}$/, 'Expected valid invite code from server CLI')

    const exited = new Promise((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error('Server did not exit cleanly after SIGTERM')), 10000)
      child.once('exit', (code, signal) => {
        clearTimeout(timer)
        resolveExit({ code, signal })
      })
    })
    child.kill('SIGTERM')
    const { code } = await exited
    assert.equal(code, 0, `Expected clean server exit (code 0), got ${code}.\nstderr: ${stderr}`)
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
  }
}

async function verifyZip({ work, platform, zip, folder, files, agentVersion, digest, version, allowVersionMismatch }) {
  const expectedZip = [...files.keys()].map(name => folder + '/' + name).sort()
  assert.deepEqual(run('unzip', ['-Z1', zip]).toString().trimEnd().split('\n').sort(), expectedZip)
  assertPlatformIsolation(platform, [...files.keys()])

  const extracted = path.join(work, 'extracted-' + platform)
  fs.mkdirSync(extracted)
  run('unzip', ['-q', zip, '-d', extracted])
  const pkgRoot = path.join(extracted, folder)
  for (const [name, bytes] of files) {
    const file = path.join(pkgRoot, name)
    assert.ok(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file, name)
    assert.ok(fs.readFileSync(file).equals(bytes), 'ZIP content differs: ' + name)
  }

  if (platform === 'server') {
    await verifyServerPackage(pkgRoot, work, version, allowVersionMismatch)
    return
  }

  const home = path.join(work, 'home-' + platform)
  fs.mkdirSync(home)
  const podpostHome = path.join(home, '.podpost')
  const env = { PATH: process.env.PATH, HOME: home, PODPOST_HOME: podpostHome, CODEX_HOME: path.join(home, '.codex') }
  const installed = path.join(pkgRoot, 'agent')
  assert.equal(createReleaseManifest(installed).digest, digest)
  const cli = path.join(installed, 'bin', 'podpost.js')
  assert.equal(run(process.execPath, [cli, '--version'], { env }).toString().trim(), agentVersion)

  if (platform === 'orca') {
    const orca = process.env.ORCA_CLI_COMMAND || 'orca'
    for (const check of ['validate', 'check']) run(orca, ['plugin', check, pkgRoot])
    probeMcpStdio(path.join(installed, 'mcp.js'), env, agentVersion, false)
  } else if (platform === 'claude-code') {
    assert.equal(JSON.parse(fs.readFileSync(path.join(pkgRoot, '.claude-plugin/plugin.json'), 'utf8')).version, agentVersion)
    assert.equal(JSON.parse(fs.readFileSync(path.join(pkgRoot, '.claude-plugin/marketplace.json'), 'utf8')).metadata.version, agentVersion)
    probeMcpStdio(path.join(installed, 'mcp.js'), env, agentVersion, true)
  } else if (platform === 'codex') {
    assert.equal(JSON.parse(fs.readFileSync(path.join(pkgRoot, '.codex-plugin/plugin.json'), 'utf8')).version, agentVersion)
    assert.equal(JSON.parse(fs.readFileSync(path.join(pkgRoot, 'plugins/codex/.codex-plugin/plugin.json'), 'utf8')).version, agentVersion)
    probeMcpStdio(path.join(pkgRoot, 'plugins/codex/scripts/podpost-mcp.mjs'), env, agentVersion, true)
  } else if (platform === 't3code') {
    probeMcpStdio(path.join(installed, 'mcp.js'), env, agentVersion, true)
    const t3Dir = path.join(home, '.t3')
    const preview = JSON.parse(run(process.execPath, [path.join(installed, 'podpost.js'), 't3code-mcp', 'preview', '--t3-dir', t3Dir, '--json'], { env }).toString())
    assert.ok(preview.consentId && Array.isArray(preview.targets))
  }
}

async function pack(options) {
  assert.ok(options.out, 'Pass --out <new or empty directory>')
  const requested = options.platform || 'all'
  const selected = requested === 'all' ? PLATFORMS : [requested]
  for (const p of selected) assert.ok(PLATFORMS.includes(p), `Unknown --platform "${p}" (expected: all|${PLATFORMS.join('|')})`)

  const reader = createSourceReader(options.source || '.', options.commit)
  const meta = reader.readList(['orca-plugin.json', 'agent/package.json'])
  const { version } = JSON.parse(meta.get('orca-plugin.json'))
  const pkg = JSON.parse(meta.get('agent/package.json'))
  for (const v of [version, pkg.version]) assert.match(v, /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
  if (!options['allow-version-mismatch']) assert.equal(version, pkg.version, 'Plugin and agent version mismatch')
  if (selected.includes('server')) {
    const serverPkg = JSON.parse(reader.readList(['server/package.json']).get('server/package.json'))
    assert.match(serverPkg.version, /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
    if (!options['allow-version-mismatch']) assert.equal(version, serverPkg.version, 'Plugin and server version mismatch')
  }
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
    const emitted = []
    for (const platform of selected) {
      const files = collectPlatformFiles(reader, platform, version)
      assertPlatformIsolation(platform, [...files.keys()])
      const folder = PLATFORM_FOLDER_PREFIX[platform] + version
      const pkgRoot = path.join(work, folder)
      for (const [name, bytes] of files) {
        if ((folder + '/' + name).toLowerCase().includes(retiredProvider) ||
            bytes.toString('utf8').toLowerCase().includes(retiredProvider)) {
          throw new Error(`Private provider name in ${platform} release payload: ${name}`)
        }
        const target = path.join(pkgRoot, name)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, bytes, { mode: EXECUTABLE_PATHS.has(name) ? 0o755 : 0o644 })
      }
      const digest = platform === 'server' ? null : createReleaseManifest(path.join(pkgRoot, 'agent')).digest
      const zip = path.join(staging, folder + '.zip')
      run('zip', ['-qX', zip, '-@'], { cwd: work,
        input: [...files.keys()].sort().map(name => folder + '/' + name + '\n').join('') })
      if (options.verify) {
        await verifyZip({
          work, platform, zip, folder, files,
          agentVersion: pkg.version, digest, version,
          allowVersionMismatch: Boolean(options['allow-version-mismatch'])
        })
      }
      emitted.push(path.join(out, folder + '.zip'))
    }
    fs.renameSync(staging, out)
    staging = undefined
    for (const file of emitted) console.log(file)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
    if (staging) fs.rmSync(staging, { recursive: true, force: true })
  }
}

try {
  const { values } = parseArgs({ options: {
    source: { type: 'string' },
    commit: { type: 'string' },
    out: { type: 'string' },
    platform: { type: 'string', default: 'all' },
    verify: { type: 'boolean' },
    'allow-version-mismatch': { type: 'boolean' }
  } })
  await pack(values)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
