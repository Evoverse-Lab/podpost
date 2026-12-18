// Zero-dependency real headless Chrome verification for:
//   1. Standalone 127.0.0.1 4-Tab panel (Messages, Contacts, Knowledge Base, Settings)
//   2. MCP Apps (SEP-1865 ui://podpost/panel.html) iframe postMessage JSON-RPC 2.0 bridge
// Run: node --test verification/standalone-and-mcp-apps.browser.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const { startLite } = require('../agent/test/support/lite-server')
const { PluginAccount } = require('../agent/lib/plugin-account')
const daemon = require('../agent/panel-daemon.cjs')

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean)
  const hit = candidates.find(bin => existsSync(bin))
  if (!hit) throw new Error('Chrome binary not found; set CHROME_BIN')
  return hit
}

async function launchChrome(t) {
  const profileDir = await mkdtemp(path.join(tmpdir(), 'podpost-chrome-'))
  const child = spawn(
    findChrome(),
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], shell: false }
  )

  let stderr = ''
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome DevTools timeout: ' + stderr)), 15_000)
    child.stderr.on('data', chunk => {
      stderr += chunk.toString()
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match) {
        clearTimeout(timer)
        resolve(match[1])
      }
    })
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`Chrome exited early (${code}): ${stderr}`))
    })
  })

  const debugBase = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/.*$/, '')
  t.after(async () => {
    child.kill('SIGTERM')
    await new Promise(resolve => {
      child.once('exit', resolve)
      setTimeout(() => { child.kill('SIGKILL'); resolve() }, 2000)
    })
    await rm(profileDir, { recursive: true, force: true })
  })

  return {
    async openPage(url) {
      const targetRes = await fetch(`${debugBase}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })
      const target = await targetRes.json()
      const ws = new WebSocket(target.webSocketDebuggerUrl)
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true })
        ws.addEventListener('error', reject, { once: true })
      })

      let seq = 0
      const pending = new Map()
      const consoleErrors = []
      const pageErrors = []

      ws.addEventListener('message', event => {
        const msg = JSON.parse(String(event.data))
        if (msg.id && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id)
          pending.delete(msg.id)
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
          else resolve(msg.result)
          return
        }
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          const text = (msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' ')
          consoleErrors.push(text)
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'exception'
          pageErrors.push(desc)
        }
      })

      const send = (method, params = {}) =>
        new Promise((resolve, reject) => {
          const id = ++seq
          pending.set(id, { resolve, reject })
          ws.send(JSON.stringify({ id, method, params }))
        })

      await send('Page.enable')
      await send('Runtime.enable')
      await send('Emulation.setDeviceMetricsOverride', { width: 460, height: 820, deviceScaleFactor: 2, mobile: false })

      const evaluate = async expression => {
        const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
        }
        return res.result?.value
      }

      const waitFor = async (expression, label, timeoutMs = 10_000) => {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          const ok = await evaluate(`Boolean(${expression})`)
          if (ok) return
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        throw new Error(`Timeout waiting for: ${label}`)
      }

      return {
        send,
        evaluate,
        waitFor,
        consoleErrors,
        pageErrors,
        async close() {
          ws.close()
          await fetch(`${debugBase}/json/close/${target.id}`).catch(() => {})
        }
      }
    }
  }
}

async function startMockHindsight() {
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/health') return res.end(JSON.stringify({ status: 'ok' }))
    if (url.pathname === '/v1/default/banks') {
      return res.end(JSON.stringify({ banks: [{ bank_id: 'team-kb', name: 'Team KB', mission: 'Shared team docs' }] }))
    }
    if (url.pathname === '/v1/default/banks/team-kb/documents') {
      return res.end(JSON.stringify({
        items: [{ id: 'doc-1', original_text: '# Release Notes\nPodpost v0.5.0 multi-host foundation', tags: ['v0.5'], created_at: new Date().toISOString() }],
        total: 1
      }))
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: 'not_found' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      const done = once(server, 'close')
      server.close()
      server.closeAllConnections?.()
      await done
    }
  }
}

test('headless Chrome renders standalone 127.0.0.1 4-Tab panel with zero console/page errors', async t => {
  const lite = await startLite()
  const hs = await startMockHindsight()
  const podpostHome = await mkdtemp(path.join(tmpdir(), 'podpost-chrome-standalone-'))
  new PluginAccount(podpostHome).write('alice', lite.url, lite.users.alice)
  await lite.send('bob', 'alice', { kind: 'todo', title: 'Chrome 4-Tab Verification', content: 'Verify standalone rendering', tags: ['chrome'] })

  const mockAdapter = {
    id: 'chrome-mock-host',
    kind: 'claude-code',
    displayName: 'Claude Code',
    capabilities: { bots: true, sessions: false, newSession: false, terminalTyping: false, settings: false, remoteHosts: false },
    start() {},
    stop() {},
    async isAvailable() { return true },
    async tree() {
      return {
        bots: [{ name: 'Claude Reviewer', agent: 'claude', host: { kind: 'local' }, self: false, projects: [] }],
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

  const standalone = await daemon.startStandaloneServer({
    podpostHome,
    panelHtmlPath: path.resolve('agent/panel-ui.html'),
    adapters: [mockAdapter]
  })
  // Configure Hindsight so all 4 tabs (消息, 通讯录, 知识库, 设置) are visible!
  await standalone.runtime.dispatch('hindsight.configure', { url: hs.url })

  const chrome = await launchChrome(t)
  t.after(async () => {
    await standalone.close()
    await hs.close()
    await lite.close()
    await rm(podpostHome, { recursive: true, force: true })
  })

  const page = await chrome.openPage(standalone.launchUrl)
  t.after(() => page.close())

  // Wait for 4 tabs and Bob's conversation to load over real HTTP+SSE.
  await page.waitFor(`document.querySelectorAll('[role="tab"]').length === 4`, '4 navigation tabs rendered')
  await page.waitFor(`document.body.innerText.includes('bob')`, 'Bob conversation loaded in Messages tab')

  // Verify URL hash token was stripped cleanly after handshake!
  assert.equal(await page.evaluate(`window.location.hash`), '')

  // Tab 1: Messages — click Bob and verify card renders.
  await page.evaluate(`document.querySelector('[data-peer="bob"]').click()`)
  await page.waitFor(`document.body.innerText.includes('Chrome 4-Tab Verification')`, 'Card visible in thread')

  // Tab 2: Contacts — verify Claude Reviewer bot & colleague bob render.
  await page.evaluate(`document.querySelector('[data-focus-key="tab:contacts"]').click()`)
  await page.waitFor(`document.body.innerText.includes('Claude Reviewer') && document.body.innerText.includes('bob')`, 'Contacts tab shows Bot and colleague')

  // Tab 3: Knowledge Base — verify Team KB bank renders.
  await page.evaluate(`document.querySelector('[data-focus-key="tab:kb"]').click()`)
  await page.waitFor(`document.body.innerText.includes('Team KB')`, 'Knowledge Base tab shows Team KB')

  // Tab 4: Settings — verify alice & connected status render.
  await page.evaluate(`document.querySelector('[data-focus-key="tab:settings"]').click()`)
  await page.waitFor(`document.body.innerText.includes('alice')`, 'Settings tab shows signed-in user alice')

  assert.deepEqual(page.consoleErrors, [], 'Expected zero console errors in standalone panel')
  assert.deepEqual(page.pageErrors, [], 'Expected zero page errors in standalone panel')
})

test('headless Chrome renders MCP Apps ui://podpost/panel.html in iframe over postMessage JSON-RPC 2.0', async t => {
  const lite = await startLite()
  const home = await mkdtemp(path.join(tmpdir(), 'podpost-chrome-mcp-'))
  const podpostHome = path.join(home, '.podpost')
  new PluginAccount(podpostHome).write('alice', lite.url, lite.users.alice)
  const cardId = await lite.send('bob', 'alice', { kind: 'todo', title: 'Iframe MCP Card', content: 'Handle via postMessage', tags: ['sep-1865'] })

  // Start real stdio agent/mcp.js child process.
  const mcpChild = spawn(process.execPath, [path.resolve('agent/mcp.js')], {
    env: { ...process.env, HOME: home, PODPOST_HOME: podpostHome, PODPOST_AGENT: 'codex', PODPOST_HOST: 'local' },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false
  })
  const mcpLines = readline.createInterface({ input: mcpChild.stdout })
  const mcpWaiters = new Map()
  let mcpSeq = 0
  mcpLines.on('line', line => {
    if (!line.trim()) return
    const msg = JSON.parse(line)
    const waiter = mcpWaiters.get(msg.id)
    if (waiter) {
      mcpWaiters.delete(msg.id)
      waiter(msg)
    }
  })
  const mcpRpc = (method, params) =>
    new Promise(resolve => {
      const id = ++mcpSeq
      mcpWaiters.set(id, resolve)
      mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })

  await mcpRpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    clientInfo: { name: 'chrome-mcp-host', version: '1.0' }
  })
  const resource = await mcpRpc('resources/read', { uri: 'ui://podpost/panel.html' })
  const appHtml = resource.result.contents[0].text
  assert.match(appHtml, /window\.__PODPOST_MCP_APP__=true/)

  // Host page simulating Codex/Claude Desktop MCP Apps iframe container.
  const hostServer = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/mcp-tools-call') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const params = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const reply = await mcpRpc('tools/call', params)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(reply))
      return
    }
    if (req.method === 'GET' && req.url === '/app.html') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(appHtml)
      return
    }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><html><body style="margin:0">
      <iframe id="mcp-frame" src="/app.html" style="width:440px;height:800px;border:0"></iframe>
      <script>
        window.__mcpLog = [];
        const frame = document.getElementById('mcp-frame');
        window.addEventListener('message', async (event) => {
          const msg = event.data;
          if (!msg || msg.jsonrpc !== '2.0') return;
          window.__mcpLog.push({ method: msg.method, name: msg.params && msg.params.name });
          if (msg.method === 'ui/initialize') {
            frame.contentWindow.postMessage({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: '2026-01-26',
                hostInfo: { name: 'test-desktop', version: '1.0' },
                hostContext: { theme: 'dark', locale: 'zh-CN' }
              }
            }, '*');
            return;
          }
          if (msg.method === 'tools/call') {
            const resp = await fetch('/mcp-tools-call', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(msg.params)
            });
            const data = await resp.json();
            frame.contentWindow.postMessage({ jsonrpc: '2.0', id: msg.id, result: data.result, error: data.error }, '*');
          }
        });
      </script>
    </body></html>`)
  })
  hostServer.listen(0, '127.0.0.1')
  await once(hostServer, 'listening')
  const hostUrl = `http://127.0.0.1:${hostServer.address().port}`

  const chrome = await launchChrome(t)
  t.after(async () => {
    const done = once(hostServer, 'close')
    hostServer.close()
    hostServer.closeAllConnections?.()
    await done
    mcpChild.stdin.end()
    mcpChild.kill('SIGTERM')
    await lite.close()
    await rm(home, { recursive: true, force: true })
  })

  const page = await chrome.openPage(hostUrl)
  t.after(() => page.close())

  // Wait for ui/initialize + ui/notifications/initialized + Bob conversation inside the iframe!
  await page.waitFor(
    `window.__mcpLog.some(x => x.method === 'ui/initialize') && window.__mcpLog.some(x => x.method === 'ui/notifications/initialized')`,
    'SEP-1865 ui/initialize handshake'
  )
  await page.waitFor(
    `document.getElementById('mcp-frame').contentDocument.body.innerText.includes('bob')`,
    'Iframe loaded Bob thread over MCP postMessage tools/call'
  )

  // Verify dark theme applied from hostContext!
  const theme = await page.evaluate(`document.getElementById('mcp-frame').contentDocument.documentElement.dataset.theme`)
  assert.equal(theme, 'dark')

  // Open Bob thread inside iframe, verify card appears, click 标记已处理!
  await page.evaluate(`document.getElementById('mcp-frame').contentDocument.querySelector('[data-peer="bob"]').click()`)
  await page.waitFor(
    `document.getElementById('mcp-frame').contentDocument.body.innerText.includes('Iframe MCP Card')`,
    'Iframe thread shows Iframe MCP Card'
  )
  await page.evaluate(`
    (() => {
      const doc = document.getElementById('mcp-frame').contentDocument;
      const btn = Array.from(doc.querySelectorAll('button')).find(b => b.textContent.includes('标记已处理') || b.textContent.includes('已处理'));
      if (!btn) throw new Error('mark handled button not found');
      btn.click();
    })()
  `)
  await page.waitFor(
    `window.__mcpLog.some(x => x.method === 'tools/call' && x.name === 'podpost_handled')`,
    'Iframe dispatched podpost_handled over postMessage'
  )

  // Confirm card is truly marked handled on the Lite server!
  const deadline = Date.now() + 5000
  let handled = false
  while (Date.now() < deadline) {
    const card = await lite.card(lite.users.alice, cardId)
    if (card?.handled) { handled = true; break }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal(handled, true, 'Card must be marked handled on real Lite server via MCP Apps iframe')

  assert.deepEqual(page.consoleErrors, [], 'Expected zero console errors in MCP Apps iframe')
  assert.deepEqual(page.pageErrors, [], 'Expected zero page errors in MCP Apps iframe')
})
