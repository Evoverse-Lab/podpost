import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  T3CodeAdapter,
  T3CODE_ORCHESTRATION_PROTOCOL_HEADER,
  T3CODE_WS_METHODS
} from './t3code-adapter.ts'
import {
  T3CodeMcpHelper,
  parseCodexPodpostEntry,
  removeCodexPodpostToml,
  upsertCodexPodpostToml
} from './t3code-mcp.ts'

function makeSandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'podpost-t3-mcp-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ── Minimal WS Server for Live `server.updateSettings` RPC Test ──────────────

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  const header =
    len < 126
      ? Buffer.from([0x81, len])
      : Buffer.from([0x81, 126, (len >> 8) & 0xff, len & 0xff])
  return Buffer.concat([header, payload])
}

async function startSettingsRpcServer(settingsPath) {
  const bearer = 't3_settings_rpc_token'
  const tickets = new Set()
  const patches = []
  const sockets = new Set()

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/t3/environment') {
      return json(200, {
        environmentId: 'env_mcp_test',
        label: 'Local T3',
        platform: { os: 'darwin', arch: 'arm64' },
        serverVersion: '0.9.0-test',
        orchestrationProtocolVersion: 2
      })
    }
    if (req.method === 'GET' && url.pathname === '/api/auth/session') {
      const ok = req.headers.authorization === `Bearer ${bearer}`
      return json(200, { authenticated: ok, auth: { policy: 'loopback-browser' } })
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/websocket-ticket/rpc') {
      if (req.headers.authorization !== `Bearer ${bearer}`) return json(401, { code: 'auth_invalid' })
      const ticket = `wst_${randomUUID()}`
      tickets.add(ticket)
      return json(200, { ticket, expiresAt: new Date(Date.now() + 60_000).toISOString() })
    }
    if (req.method === 'GET' && url.pathname === '/api/orchestration/shell') {
      if (req.headers.authorization !== `Bearer ${bearer}`) return json(401, { code: 'auth_invalid' })
      if (req.headers[T3CODE_ORCHESTRATION_PROTOCOL_HEADER] !== '2') return json(426, {})
      return json(200, { schemaVersion: 2, snapshotSequence: 1, projects: [], threads: [] })
    }
    json(404, {})
  })

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const ticket = url.searchParams.get('wsTicket')
    if (url.pathname !== '/ws' || url.searchParams.get('orchestrationProtocol') !== '2' || !tickets.delete(ticket)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }
    const accept = createHash('sha1')
      .update(String(req.headers['sec-websocket-key']) + WS_GUID)
      .digest('base64')
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n'
      ].join('\r\n')
    )
    sockets.add(socket)

    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          off = 4
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < off + maskLen + len) return
        const mask = masked ? buf.subarray(off, off + 4) : null
        off += maskLen
        const payload = Buffer.from(buf.subarray(off, off + len))
        buf = buf.subarray(off + len)
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
        if (opcode !== 0x1) continue
        const frame = JSON.parse(payload.toString('utf8'))
        if (frame._tag !== 'Request') continue
        if (frame.tag === T3CODE_WS_METHODS.serverGetConfig) {
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({ _tag: 'Exit', requestId: frame.id, exit: { _tag: 'Success', value: { providers: [] } } })
            )
          )
        } else if (frame.tag === T3CODE_WS_METHODS.serverUpdateSettings) {
          patches.push(frame.payload)
          // Persist settings.json just like real T3 Code server
          const current = existsSync(settingsPath)
            ? JSON.parse(readFileSync(settingsPath, 'utf8'))
            : {}
          const mcpServers = { ...(current.mcpServers || {}) }
          const patchMcp = frame.payload?.patch?.mcpServers || {}
          for (const [name, cfg] of Object.entries(patchMcp)) {
            if (cfg === null) delete mcpServers[name]
            else mcpServers[name] = cfg
          }
          mkdirSync(join(settingsPath, '..'), { recursive: true })
          writeFileSync(settingsPath, JSON.stringify({ ...current, mcpServers }, null, 2) + '\n')
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({ _tag: 'Exit', requestId: frame.id, exit: { _tag: 'Success', value: { settings: {} } } })
            )
          )
        }
      }
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    bearer,
    patches,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

// ── Tests ────────────────────────────────────────────────────────────────────

test('preview() is strictly read-only and install() enforces explicit confirmation + consentId', async (t) => {
  const home = makeSandbox(t)
  const helper = new T3CodeMcpHelper({
    homeDir: home,
    nodePath: '/usr/local/bin/node',
    launcherPath: join(home, '.podpost', 'mcp', 'mcp.js'),
    env: { HOME: home }
  })

  const preview = helper.preview({ targets: ['t3code', 'claude', 'codex', 'cursor'] })
  assert.equal(preview.serverName, 'podpost')
  assert.equal(preview.targets.length, 4)
  assert.equal(preview.targets[0].id, 't3code')
  assert.equal(preview.targets[0].recommended, true)
  assert.equal(preview.targets[0].state, 'needs_consent')

  // Strictly read-only: no directories or files were created
  assert.equal(existsSync(join(home, '.t3')), false)
  assert.equal(existsSync(join(home, '.podpost')), false)
  assert.equal(existsSync(join(home, '.claude.json')), false)
  assert.equal(existsSync(join(home, '.codex')), false)

  // Refuses unconfirmed install
  await assert.rejects(
    () => helper.install({ confirmed: false, consentId: preview.consentId, targets: ['t3code'] }),
    (err) => err.code === 'consent_required'
  )

  // Refuses mismatched consentId
  await assert.rejects(
    () => helper.install({ confirmed: true, consentId: 'stale-consent-id', targets: ['t3code'] }),
    (err) => err.code === 'consent_mismatch'
  )
  assert.equal(existsSync(join(home, '.t3')), false)
})

test('opt-in install writes T3 Code native settings.json and provider configs cleanly, then uninstalls trace-free', async (t) => {
  const home = makeSandbox(t)
  const t3SettingsPath = join(home, '.t3', 'userdata', 'settings.json')
  const claudePath = join(home, '.claude.json')
  const codexPath = join(home, '.codex', 'config.toml')

  // Pre-seed user configs with unrelated settings and other MCP servers
  mkdirSync(join(home, '.t3', 'userdata'), { recursive: true })
  writeFileSync(
    t3SettingsPath,
    JSON.stringify(
      {
        defaultTheme: 'dark',
        mcpServers: {
          linear: {
            enabled: true,
            transport: { type: 'http', url: 'https://mcp.linear.app/mcp', headers: [] }
          }
        }
      },
      null,
      2
    ) + '\n'
  )

  writeFileSync(
    claudePath,
    JSON.stringify(
      {
        theme: 'dark',
        mcpServers: { github: { type: 'stdio', command: 'npx', args: ['-y', '@mcp/github'] } }
      },
      null,
      2
    ) + '\n'
  )

  mkdirSync(join(home, '.codex'), { recursive: true })
  writeFileSync(
    codexPath,
    [
      '# User Codex Config',
      'model = "gpt-5.4"',
      '',
      '[mcp_servers.docs]',
      'command = "/usr/local/bin/docs-mcp"',
      'args = []',
      ''
    ].join('\n')
  )

  const nodeBin = '/opt/homebrew/bin/node'
  const launcher = join(home, '.podpost', 'mcp', 'mcp.js')
  const helper = new T3CodeMcpHelper({
    homeDir: home,
    nodePath: nodeBin,
    launcherPath: launcher,
    env: { HOME: home }
  })

  const targets = ['t3code', 'claude', 'codex']
  const preview = helper.preview({ targets })
  assert.ok(preview.targets.every((x) => x.state === 'needs_consent' && x.willWrite))

  const installed = await helper.install({
    confirmed: true,
    consentId: preview.consentId,
    targets
  })
  assert.equal(installed.installed.length, 3)
  assert.equal(installed.skipped.length, 0)

  // Verify T3 Code native settings.json format matches packages/contracts/src/agentTools.ts
  const t3After = JSON.parse(readFileSync(t3SettingsPath, 'utf8'))
  assert.equal(t3After.defaultTheme, 'dark')
  assert.ok(t3After.mcpServers.linear, 'Preserves unrelated T3 Code MCP server')
  assert.deepEqual(t3After.mcpServers.podpost, {
    enabled: true,
    transport: {
      type: 'stdio',
      command: nodeBin,
      args: [launcher],
      env: []
    }
  })

  // Verify Claude config preserves other servers
  const claudeAfter = JSON.parse(readFileSync(claudePath, 'utf8'))
  assert.ok(claudeAfter.mcpServers.github)
  assert.deepEqual(claudeAfter.mcpServers.podpost, {
    type: 'stdio',
    command: nodeBin,
    args: [launcher]
  })

  // Verify Codex config.toml preserves comments, top-level keys, and other MCP tables
  const codexAfter = readFileSync(codexPath, 'utf8')
  assert.match(codexAfter, /# User Codex Config/)
  assert.match(codexAfter, /\[mcp_servers\.docs\]/)
  const parsedCodex = parseCodexPodpostEntry(codexAfter)
  assert.equal(parsedCodex?.command, nodeBin)
  assert.deepEqual(parsedCodex?.args, [launcher])
  assert.equal(parsedCodex?.enabled, true)

  // Preview now reports managed
  const postPreview = helper.preview({ targets })
  assert.ok(postPreview.targets.every((x) => x.state === 'managed' && x.managedByPodpost))

  // Trace-free uninstall removes ONLY podpost entries
  const uninstalled = await helper.uninstall()
  assert.equal(uninstalled.removed.length, 3)
  assert.equal(uninstalled.skipped.length, 0)

  const t3Clean = JSON.parse(readFileSync(t3SettingsPath, 'utf8'))
  assert.equal(t3Clean.mcpServers.podpost, undefined)
  assert.ok(t3Clean.mcpServers.linear)
  assert.equal(t3Clean.defaultTheme, 'dark')

  const claudeClean = JSON.parse(readFileSync(claudePath, 'utf8'))
  assert.equal(claudeClean.mcpServers.podpost, undefined)
  assert.ok(claudeClean.mcpServers.github)

  const codexClean = readFileSync(codexPath, 'utf8')
  assert.equal(parseCodexPodpostEntry(codexClean), undefined)
  assert.match(codexClean, /\[mcp_servers\.docs\]/)
  assert.match(codexClean, /model = "gpt-5\.4"/)
})

test('protects external registrations from overwrite and refuses to delete user-edited entries on uninstall', async (t) => {
  const home = makeSandbox(t)
  const t3SettingsPath = join(home, '.t3', 'userdata', 'settings.json')
  const claudePath = join(home, '.claude.json')

  mkdirSync(join(home, '.t3', 'userdata'), { recursive: true })
  // Hand-written external podpost entry in Claude
  writeFileSync(
    claudePath,
    JSON.stringify({
      mcpServers: {
        podpost: { type: 'stdio', command: '/custom/node', args: ['/custom/mcp.js'] }
      }
    })
  )
  // T3 Code settings disables agent-side podpost filter
  writeFileSync(
    t3SettingsPath,
    JSON.stringify({ disabledAgentMcpServers: ['podpost'], mcpServers: {} })
  )

  const helper = new T3CodeMcpHelper({
    homeDir: home,
    nodePath: '/usr/bin/node',
    launcherPath: join(home, '.podpost', 'mcp', 'mcp.js'),
    env: { HOME: home }
  })

  const preview = helper.preview({ targets: ['t3code', 'claude'] })
  const t3Target = preview.targets.find((x) => x.id === 't3code')
  const claudeTarget = preview.targets.find((x) => x.id === 'claude')
  assert.equal(t3Target?.state, 'needs_consent')
  assert.equal(claudeTarget?.state, 'conflict')
  assert.equal(claudeTarget?.disabledInT3AgentFilter, true)

  const installed = await helper.install({
    confirmed: true,
    consentId: preview.consentId,
    targets: ['t3code', 'claude']
  })
  assert.deepEqual(
    installed.installed.map((x) => x.id),
    ['t3code']
  )
  assert.equal(installed.skipped.length, 1)
  assert.equal(installed.skipped[0].id, 'claude')
  assert.equal(installed.skipped[0].reason, 'conflict')

  // External Claude entry untouched
  const claudeNow = JSON.parse(readFileSync(claudePath, 'utf8'))
  assert.equal(claudeNow.mcpServers.podpost.command, '/custom/node')

  // Simulate user editing T3 Code's podpost entry manually after installation
  const edited = JSON.parse(readFileSync(t3SettingsPath, 'utf8'))
  edited.mcpServers.podpost.transport.env = [{ name: 'DEBUG', value: '1', sensitive: false }]
  writeFileSync(t3SettingsPath, JSON.stringify(edited, null, 2) + '\n')

  const uninstalled = await helper.uninstall({ targets: ['t3code'] })
  assert.equal(uninstalled.removed.length, 0)
  assert.equal(uninstalled.skipped.length, 1)
  assert.equal(uninstalled.skipped[0].reason, 'user_modified')

  // User-edited entry was preserved
  const preserved = JSON.parse(readFileSync(t3SettingsPath, 'utf8'))
  assert.equal(preserved.mcpServers.podpost.transport.env[0].name, 'DEBUG')
})

test('live T3 Code server.updateSettings RPC is used for install and uninstall when server is online', async (t) => {
  const home = makeSandbox(t)
  const settingsPath = join(home, '.t3', 'userdata', 'settings.json')
  const mock = await startSettingsRpcServer(settingsPath)
  t.after(() => mock.close())

  const adapter = new T3CodeAdapter({ url: mock.baseUrl, token: mock.bearer })
  const helper = new T3CodeMcpHelper({
    homeDir: home,
    nodePath: '/usr/local/bin/node',
    launcherPath: join(home, '.podpost', 'mcp', 'mcp.js'),
    env: { HOME: home },
    adapter
  })

  const preview = helper.preview({ targets: ['t3code'] })
  const installed = await helper.install({
    confirmed: true,
    consentId: preview.consentId,
    targets: ['t3code'],
    preferLiveRpc: true
  })

  assert.equal(installed.installed.length, 1)
  assert.equal(installed.installed[0].via, 't3code_rpc')
  assert.equal(mock.patches.length, 1)
  assert.equal(mock.patches[0].patch.mcpServers.podpost.enabled, true)

  const uninstalled = await helper.uninstall({ targets: ['t3code'], preferLiveRpc: true })
  assert.equal(uninstalled.removed.length, 1)
  assert.equal(uninstalled.removed[0].via, 't3code_rpc')
  assert.equal(mock.patches.length, 2)
  assert.equal(mock.patches[1].patch.mcpServers.podpost, null)
})

test('Codex TOML upsert and removal round-trips nested tables safely', () => {
  const original = [
    '[mcp_servers.alpha]',
    'command = "/bin/alpha"',
    '',
    '[mcp_servers.beta]',
    'command = "/bin/beta"',
    ''
  ].join('\n')

  const added = upsertCodexPodpostToml(original, '/usr/bin/node', '/home/u/.podpost/mcp/mcp.js')
  assert.match(added, /\[mcp_servers\.podpost\]/)
  assert.match(added, /\[mcp_servers\.alpha\]/)
  assert.match(added, /\[mcp_servers\.beta\]/)

  const cleaned = removeCodexPodpostToml(added)
  assert.equal(parseCodexPodpostEntry(cleaned), undefined)
  assert.match(cleaned, /\[mcp_servers\.alpha\]/)
  assert.match(cleaned, /\[mcp_servers\.beta\]/)
})
