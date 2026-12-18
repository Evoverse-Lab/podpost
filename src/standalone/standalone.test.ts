import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { panelStatePath, readPanelState } from './lock'
import { startStandaloneServer } from './server'
import type { HostAdapter } from '../host/types'

const execFileAsync = promisify(execFile)
const requireModule = createRequire(import.meta.url)

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}

async function startLiteServer() {
  const home = await mkdtemp(join(tmpdir(), 'podpost-standalone-lite-'))
  const { Store } = requireModule('../../server/store.js')
  const { Podpost } = requireModule('../../server/index.js')
  const app = new Podpost(new Store(home))
  const url = await listen(app.server)
  return {
    url,
    invite: () => app.accounts.invite(null),
    async close() {
      const done = once(app.server, 'close')
      app.close()
      app.server.closeAllConnections()
      await done
      await rm(home, { recursive: true, force: true })
    }
  }
}

/** Raw HTTP request allowing custom Host/Origin/Sec-Fetch-Site headers (fetch forbids Host override). */
function rawRequest(port: number, options: {
  method: string
  path: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: options.headers
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

test('standalone server blocks DNS rebinding, cross-origin, CSRF, and unauthenticated RPC/SSE', async t => {
  const podpostHome = await mkdtemp(join(tmpdir(), 'podpost-sec-'))
  const handle = await startStandaloneServer({ podpostHome })
  t.after(async () => {
    await handle.close()
    await rm(podpostHome, { recursive: true, force: true })
  })

  // 1. Panel state file is written with 0600 permissions.
  const stateFile = panelStatePath(podpostHome)
  const fileStat = await stat(stateFile)
  if (process.platform !== 'win32') {
    assert.equal(fileStat.mode & 0o777, 0o600, 'panel.json must be mode 0600')
  }
  const saved = readPanelState(podpostHome)
  assert.ok(saved)
  assert.equal(saved.port, handle.port)
  assert.equal(saved.pid, process.pid)

  // 2. DNS rebinding: forged Host header is rejected with 403 on every route.
  const evilHost = await rawRequest(handle.port, {
    method: 'GET',
    path: '/',
    headers: { Host: `evil.example:${handle.port}` }
  })
  assert.equal(evilHost.status, 403)
  assert.equal(JSON.parse(evilHost.text).code, 'forbidden_host')

  const evilHealth = await rawRequest(handle.port, {
    method: 'GET',
    path: '/api/health',
    headers: { Host: `localhost:${handle.port}` }
  })
  assert.equal(evilHealth.status, 403)

  // 3. Cross-origin & Sec-Fetch-Site: cross-site are rejected.
  const crossOrigin = await rawRequest(handle.port, {
    method: 'POST',
    path: '/api/auth/handshake',
    headers: {
      Host: `127.0.0.1:${handle.port}`,
      Origin: 'https://attacker.example',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ token: handle.token })
  })
  assert.equal(crossOrigin.status, 403)
  assert.equal(JSON.parse(crossOrigin.text).code, 'forbidden_origin')

  const crossSite = await rawRequest(handle.port, {
    method: 'POST',
    path: '/api/rpc',
    headers: {
      Host: `127.0.0.1:${handle.port}`,
      'Sec-Fetch-Site': 'cross-site',
      'Content-Type': 'application/json',
      'X-Podpost-Token': handle.token
    },
    body: JSON.stringify({ method: 'session.get' })
  })
  assert.equal(crossSite.status, 403)
  assert.equal(JSON.parse(crossSite.text).code, 'forbidden_cross_site')

  // 4. OPTIONS CORS preflight is denied without permissive headers.
  const preflight = await rawRequest(handle.port, {
    method: 'OPTIONS',
    path: '/api/rpc',
    headers: {
      Host: `127.0.0.1:${handle.port}`,
      Origin: 'https://attacker.example'
    }
  })
  assert.equal(preflight.status, 403)
  assert.equal(preflight.headers['access-control-allow-origin'], undefined)

  // 5. Wrong boot token is rejected with 401.
  const badHandshake = await rawRequest(handle.port, {
    method: 'POST',
    path: '/api/auth/handshake',
    headers: {
      Host: `127.0.0.1:${handle.port}`,
      Origin: handle.url,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ token: '0'.repeat(64) })
  })
  assert.equal(badHandshake.status, 401)

  // 6. Valid handshake sets HttpOnly SameSite=Strict cookie + returns csrfToken.
  const goodHandshake = await rawRequest(handle.port, {
    method: 'POST',
    path: '/api/auth/handshake',
    headers: {
      Host: `127.0.0.1:${handle.port}`,
      Origin: handle.url,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ token: handle.token })
  })
  assert.equal(goodHandshake.status, 200)
  const setCookie = String(goodHandshake.headers['set-cookie']?.[0] ?? '')
  assert.match(setCookie, /podpost_session=[a-f0-9]+/)
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /SameSite=Strict/)
  const cookiePair = setCookie.split(';')[0]!
  const { csrfToken } = JSON.parse(goodHandshake.text) as { csrfToken: string }
  assert.ok(csrfToken.length >= 32)

  // 7. Cookie alone WITHOUT CSRF token is rejected!
  const missingCsrf = await rawRequest(handle.port, {
    method: 'POST',
    path: '/api/rpc',
    headers: {
      Host: `127.0.0.1:${handle.port}`,
      Origin: handle.url,
      Cookie: cookiePair,
      'X-Podpost-Requested-With': 'podpost-panel',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ method: 'session.get' })
  })
  assert.equal(missingCsrf.status, 401)

  // 8. Cookie + valid CSRF token + same-origin succeeds!
  const authedRpc = await rawRequest(handle.port, {
    method: 'POST',
    path: '/api/rpc',
    headers: {
      Host: `127.0.0.1:${handle.port}`,
      Origin: handle.url,
      'Sec-Fetch-Site': 'same-origin',
      Cookie: cookiePair,
      'X-Podpost-Csrf': csrfToken,
      'X-Podpost-Requested-With': 'podpost-panel',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ method: 'session.get' })
  })
  assert.equal(authedRpc.status, 200)
  assert.equal(JSON.parse(authedRpc.text).ok, true)

  // 9. Unauthenticated SSE is rejected.
  const badSse = await rawRequest(handle.port, {
    method: 'GET',
    path: '/api/events',
    headers: { Host: `127.0.0.1:${handle.port}` }
  })
  assert.equal(badSse.status, 401)
})

test('standalone 4-Tab RPC, live SSE push, and bidirectional PluginAccount sync with CLI/MCP', async t => {
  const lite = await startLiteServer()
  const podpostHome = await mkdtemp(join(tmpdir(), 'podpost-4tab-'))
  const mockAdapter: HostAdapter = {
    id: 'mock-host',
    kind: 'claude-code',
    displayName: 'Mock Host',
    capabilities: { bots: true, sessions: false, newSession: false, terminalTyping: false, settings: false, remoteHosts: false },
    start() {},
    stop() {},
    async isAvailable() { return true },
    async tree() {
      return {
        bots: [{ name: 'Local Claude Bot', agent: 'claude', host: { kind: 'local' }, self: false, projects: [] }],
        unowned: [],
        unreachable: [],
        at: Date.now()
      }
    },
    async installedAgents() { return { environment: 'local', agents: [{ id: 'claude', name: 'Claude Code', default: true }] } },
    async canHandoff() { return { ok: true } },
    async handoffs() { return [] },
    async handoffBot() { throw new Error('unused') },
    async handoffAgent() { throw new Error('unused') },
    async startWorker() { throw new Error('unused') }
  }

  let handle = await startStandaloneServer({ podpostHome, adapters: [mockAdapter] })
  t.after(async () => {
    await handle?.close()
    await lite.close()
    await rm(podpostHome, { recursive: true, force: true })
  })

  const rpc = async (method: string, params?: unknown) => {
    const res = await fetch(`${handle.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Podpost-Token': handle.token
      },
      body: JSON.stringify({ method, params })
    })
    const body = (await res.json()) as { ok: boolean; result: unknown; message?: string }
    assert.equal(res.status, 200, `RPC ${method} failed: ${body.message}`)
    assert.equal(body.ok, true)
    return body.result
  }

  // Subscribe to SSE stream before login to verify live push events arrive.
  const sseEvents: { name: string; payload: unknown }[] = []
  const sseAbort = new AbortController()
  const ssePromise = (async () => {
    const res = await fetch(`${handle.url}/api/events`, {
      headers: { 'X-Podpost-Token': handle.token },
      signal: sseAbort.signal
    })
    assert.equal(res.status, 200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        for (const chunk of buffer.split('\n\n')) {
          if (chunk.startsWith('data: ')) {
            try { sseEvents.push(JSON.parse(chunk.slice(6))) } catch {}
          }
        }
        const lastSep = buffer.lastIndexOf('\n\n')
        if (lastSep >= 0) buffer = buffer.slice(lastSep + 2)
      }
    } catch {
      // Aborted on teardown.
    }
  })()

  // Register & log in alice via RPC.
  const inviteAlice = lite.invite()
  const inviteBob = lite.invite()
  // Register bob directly on lite server.
  const bobReg = await fetch(`${lite.url}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'bob', password: 'password-bob', invite: inviteBob })
  })
  assert.equal(bobReg.status, 200)
  const loginRes = (await rpc('session.register', { url: lite.url, username: 'alice', password: 'password-alice', inviteCode: inviteAlice })) as { ok: boolean; username: string }
  assert.equal(loginRes.username, 'alice')

  // Verify PluginAccount file was written automatically so CLI/MCP share credentials immediately!
  const { loadConfig } = requireModule('../../agent/lib/config.js')
  const cliConfig = loadConfig({}, podpostHome)
  assert.equal(cliConfig.owner, 'alice')
  assert.equal(cliConfig.url, lite.url)
  assert.ok(cliConfig.token)

  // Verify 4-Tab RPC calls: Messages, Contacts (peers + rooms + tree), KB (hindsight.get), Settings.
  const peers = (await rpc('peers.list')) as { peers: string[] }
  assert.deepEqual(peers.peers, ['bob'])

  await rpc('card.send', { to: 'bob', card: { kind: 'todo', title: 'Smoke Card', content: 'Hello from standalone panel', tags: ['test'] } })
  const chat = (await rpc('chat.list')) as { messages: { card?: { title: string } }[] }
  assert.ok(chat.messages.some(m => m.card?.title === 'Smoke Card'))

  const tree = (await rpc('orca.tree')) as { bots: { name: string }[] }
  assert.deepEqual(tree.bots.map(b => b.name), ['Local Claude Bot'])

  const hs = (await rpc('hindsight.get')) as { configured: boolean }
  assert.equal(hs.configured, false)

  const settings = (await rpc('orca.settings')) as { cli: { found: boolean } }
  assert.equal(settings.cli.found, false)

  // Wait briefly for SSE events to arrive.
  const until = Date.now() + 3000
  while (Date.now() < until && !sseEvents.some(e => e.name === 'ws.status' || e.name === 'session.changed')) {
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  assert.ok(sseEvents.some(e => e.name === 'session.changed' || e.name === 'ws.status' || e.name === 'chat.changed'))
  sseAbort.abort()
  await ssePromise

  // Bidirectional sync: start a brand-new daemon with fresh standalone storage pointing at same podpostHome!
  await handle.close()
  await rm(join(podpostHome, 'standalone'), { recursive: true, force: true })
  handle = await startStandaloneServer({ podpostHome })
  const restored = (await rpc('session.get')) as { username: string | null; hasToken: boolean }
  assert.equal(restored.username, 'alice')
  assert.equal(restored.hasToken, true)
})

test('podpost panel CLI enforces single-instance lock reuse, --status, and --stop', async t => {
  const podpostHome = await mkdtemp(join(tmpdir(), 'podpost-cli-panel-'))
  const cli = join(process.cwd(), 'agent', 'podpost.js')
  const env = { ...process.env, PODPOST_HOME: podpostHome }
  t.after(async () => {
    await execFileAsync(process.execPath, [cli, 'panel', '--stop', '--json'], { env }).catch(() => {})
    await rm(podpostHome, { recursive: true, force: true })
  })

  const statusBefore = JSON.parse((await execFileAsync(process.execPath, [cli, 'panel', '--status', '--json'], { env })).stdout)
  assert.equal(statusBefore.running, false)

  const first = JSON.parse((await execFileAsync(process.execPath, [cli, 'panel', '--no-open', '--json'], { env })).stdout)
  assert.equal(first.running, true)
  assert.equal(first.reused, false)
  assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+$/)

  // Second invocation reuses exact same PID & port!
  const second = JSON.parse((await execFileAsync(process.execPath, [cli, 'panel', '--no-open', '--json'], { env })).stdout)
  assert.equal(second.running, true)
  assert.equal(second.reused, true)
  assert.equal(second.pid, first.pid)
  assert.equal(second.port, first.port)

  const statusRunning = JSON.parse((await execFileAsync(process.execPath, [cli, 'panel', '--status', '--json'], { env })).stdout)
  assert.equal(statusRunning.running, true)
  assert.equal(statusRunning.pid, first.pid)

  const stopped = JSON.parse((await execFileAsync(process.execPath, [cli, 'panel', '--stop', '--json'], { env })).stdout)
  assert.equal(stopped.stopped, true)

  const statusAfter = JSON.parse((await execFileAsync(process.execPath, [cli, 'panel', '--status', '--json'], { env })).stdout)
  assert.equal(statusAfter.running, false)
})
