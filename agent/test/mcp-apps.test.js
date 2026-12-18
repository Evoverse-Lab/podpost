'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { PluginAccount } = require('../lib/plugin-account')
const { startLite } = require('./support/lite-server')
const { start, toolCall } = require('./support/room-mcp')

const CLI = join(__dirname, '../podpost.js')

async function fixture(t, extraEnv = {}) {
  const server = await startLite()
  const home = mkdtempSync(join(tmpdir(), 'podpost-mcp-apps-'))
  const podpostHome = join(home, '.podpost')
  new PluginAccount(podpostHome).write('alice', server.url, server.users.alice)
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    PODPOST_HOME: podpostHome,
    PODPOST_AGENT: 'codex',
    PODPOST_HOST: 'local-mac',
    ...extraEnv
  }
  const mcp = start(env)
  t.after(async () => {
    try {
      execFileSync(process.execPath, [CLI, 'panel', '--stop', '--json'], { env, stdio: 'ignore' })
    } catch {
      // Ignore if daemon was not started.
    }
    await mcp.close()
    await server.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { server, mcp, home, podpostHome, env }
}

test('MCP Apps exposes ui://podpost/panel.html resource and SEP-1865 _meta on podpost_panel', async t => {
  const { mcp } = await fixture(t)

  const init = await mcp.request({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
      clientInfo: { name: 'codex-desktop', version: '1.0.0' }
    }
  })
  assert.equal(init.result.capabilities.resources.listChanged, false)

  const resources = await mcp.request({ jsonrpc: '2.0', id: 2, method: 'resources/list' })
  assert.equal(resources.result.resources.length, 1)
  assert.equal(resources.result.resources[0].uri, 'ui://podpost/panel.html')
  assert.equal(resources.result.resources[0].mimeType, 'text/html;profile=mcp-app')

  const read = await mcp.request({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/read',
    params: { uri: 'ui://podpost/panel.html' }
  })
  assert.equal(read.result.contents.length, 1)
  const doc = read.result.contents[0]
  assert.equal(doc.uri, 'ui://podpost/panel.html')
  assert.equal(doc.mimeType, 'text/html;profile=mcp-app')
  assert.match(doc.text, /window\.__PODPOST_MCP_APP__=true/)
  assert.match(doc.text, /Podpost/)
  assert.ok(!/\beval\s*\(/.test(doc.text), 'ui:// HTML must not contain eval(')
  assert.ok(!/\bnew\s+Function\s*\(/.test(doc.text), 'ui:// HTML must not contain new Function(')

  const missing = await mcp.request({
    jsonrpc: '2.0',
    id: 4,
    method: 'resources/read',
    params: { uri: 'ui://podpost/does-not-exist.html' }
  })
  assert.equal(missing.error.code, -32002)

  const list = await mcp.request({ jsonrpc: '2.0', id: 5, method: 'tools/list' })
  const panelTool = list.result.tools.find(tool => tool.name === 'podpost_panel')
  assert.ok(panelTool)
  assert.deepEqual(panelTool._meta, {
    ui: { resourceUri: 'ui://podpost/panel.html' },
    'openai/ui': { entrypoints: [{ type: 'sidebar' }] }
  })

  // UI-capable host call returns _meta.ui and status summary without spawning standalone daemon.
  const panelCall = await mcp.request(toolCall(6, 'podpost_panel', { tab: 'chat' }))
  assert.deepEqual(panelCall.result._meta, panelTool._meta)
  const payload = JSON.parse(panelCall.result.content[0].text)
  assert.equal(payload.ok, true)
  assert.equal(payload.mode, 'mcp-app')
  assert.equal(payload.signedIn, true)
  assert.equal(payload.username, 'alice')
  assert.equal(payload.daemonRunning, false)
})

test('podpost_panel supports action=rpc for embedded 4-Tab panel and progressive CLI fallback', async t => {
  const { server, mcp } = await fixture(t)
  await server.send('bob', 'alice', { kind: 'todo', title: 'MCP Apps Card', content: 'Review from iframe', tags: ['mcp'] })

  // Initialize as a terminal-only client (no ui:// capability).
  await mcp.request({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'terminal-cli', version: '1.0.0' } }
  })

  // Terminal-only call with open: false ensures local standalone panel daemon starts and returns panelUrl.
  const opened = await mcp.request(toolCall(2, 'podpost_panel', { open: false }))
  const openedData = JSON.parse(opened.result.content[0].text)
  assert.equal(openedData.ok, true)
  assert.equal(openedData.mode, 'standalone-cli')
  assert.equal(openedData.daemonRunning, true)
  assert.match(openedData.panelUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(openedData.inboxCount, 1)
  assert.match(openedData.summary, /alice/)

  // Embedded panel RPC calls work end-to-end against the real Lite server.
  const sessionRes = await mcp.request(toolCall(3, 'podpost_panel', { action: 'rpc', method: 'session.get', params: {} }))
  const session = JSON.parse(sessionRes.result.content[0].text)
  assert.equal(session.username, 'alice')
  assert.equal(session.ws, 'connected')
  assert.equal(session.hasToken, true)

  const peersRes = await mcp.request(toolCall(4, 'podpost_panel', { action: 'rpc', method: 'peers.list', params: {} }))
  assert.deepEqual(JSON.parse(peersRes.result.content[0].text).peers, ['bob'])

  const chatRes = await mcp.request(toolCall(5, 'podpost_panel', { action: 'rpc', method: 'chat.page', params: {} }))
  const messages = JSON.parse(chatRes.result.content[0].text).messages
  assert.equal(messages.length, 1)
  assert.equal(messages[0].card.title, 'MCP Apps Card')

  const sendRes = await mcp.request(toolCall(6, 'podpost_panel', {
    action: 'rpc',
    method: 'message.send',
    params: { to: 'bob', text: 'Reply from MCP Apps RPC' }
  }))
  assert.equal(JSON.parse(sendRes.result.content[0].text).ok, true)
})
