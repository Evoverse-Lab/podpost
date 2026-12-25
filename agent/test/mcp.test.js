'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { PluginAccount } = require('../lib/plugin-account')
const { startLite } = require('./support/lite-server')

const { start, toolCall, exerciseRoomTools } = require('./support/room-mcp')
const CARD = { kind: 'todo', title: '发布清单', content: '检查发布', tags: ['release'] }

async function fixture(t) {
  const server = await startLite()
  const home = mkdtempSync(join(tmpdir(), 'podpost-mcp-'))
  new PluginAccount(join(home, '.podpost')).write('alice', server.url, server.users.alice)
  const mcp = start({ PATH: process.env.PATH, HOME: home, PODPOST_AGENT: 'claude', PODPOST_HOST: 'remote-a',
    PODPOST_WORKSPACE: 'release' })
  t.after(async () => {
    await mcp.close()
    await server.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { server, mcp }
}

test('initialize, tools/list, tools/call and error mapping over real stdio', async (t) => {
  const { server, mcp } = await fixture(t)

  const init = await mcp.request({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
  })
  assert.equal(init.result.protocolVersion, '2025-06-18')
  assert.equal(init.result.serverInfo.name, 'podpost')
  assert.deepEqual(init.result.capabilities, {
    tools: { listChanged: false },
    resources: { subscribe: false, listChanged: false }
  })
  assert.match(init.result.instructions, /podpost_inbox/)

  mcp.request({ jsonrpc: '2.0', method: 'notifications/initialized' })

  const list = await mcp.request({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.deepEqual(list.result.tools.map(tool => tool.name), [
    'podpost_inbox', 'podpost_claim', 'podpost_release', 'podpost_status',
    'podpost_handled', 'podpost_reply', 'podpost_send',
    'podpost_rooms', 'podpost_room_messages', 'podpost_room_manage', 'podpost_card_close',
    'podpost_panel'
  ])

  const bad = await mcp.request(toolCall(3, 'podpost_status', { id: 'card-1' }))
  assert.equal(bad.result.isError, true)
  const failure = JSON.parse(bad.result.content[0].text)
  assert.equal(failure.exitCode, 2)
  assert.equal(failure.ok, false)

  const unknown = await mcp.request({ jsonrpc: '2.0', id: 4, method: 'nope' })
  assert.equal(unknown.error.code, -32601)

  const code = await mcp.close()
  assert.equal(code, 0)
  for (const line of mcp.lines) assert.doesNotThrow(() => JSON.parse(line))
  assert.ok(!mcp.stderr().includes(server.users.alice))
})

test('stdio initialize negotiates supported, future and missing protocol versions', async t => {
  const { mcp } = await fixture(t)
  for (const [requested, expected] of [
    ['2024-11-05', '2024-11-05'], ['2025-03-26', '2025-03-26'], ['2025-06-18', '2025-06-18'],
    ['2099-01-01', '2025-06-18'], ['', '2025-06-18'], [undefined, '2025-06-18']
  ]) {
    const response = await mcp.request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: requested } })
    assert.equal(response.result.protocolVersion, expected)
  }
})

test('MCP inbox, claim, status, reply and send hit the real endpoints', async (t) => {
  const { server, mcp } = await fixture(t)
  await mcp.request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })

  const card = await server.send('bob', 'alice', CARD)

  const inbox = await mcp.request(toolCall(2, 'podpost_inbox', { limit: 20 }))
  const cards = JSON.parse(inbox.result.content[0].text).cards
  assert.deepEqual(cards.map(item => item.id), [card])
  assert.deepEqual(cards[0].card, CARD)

  const claim = await mcp.request(toolCall(3, 'podpost_claim', { id: card }))
  const lease = JSON.parse(claim.result.content[0].text).claim
  assert.equal(lease.agent, 'claude')
  assert.equal(lease.host, 'remote-a')

  const status = await mcp.request(toolCall(4, 'podpost_status', { id: card, state: 'working', note: '处理中' }))
  assert.equal(status.result.isError, undefined)
  const sent = await server.card(server.users.bob, card)
  assert.equal(sent.remoteStatus.state, 'working')
  assert.equal(sent.remoteStatus.note, '处理中')

  const reply = await mcp.request(toolCall(5, 'podpost_reply', { id: card, text: '完成了' }))
  const replyId = JSON.parse(reply.result.content[0].text).messageId
  const re = await server.card(server.users.bob, replyId)
  assert.equal(re.card.title, 'Re: 发布清单')
  assert.equal((await server.card(server.users.bob, card)).remoteStatus.state, 'done')

  const send = await mcp.request(toolCall(6, 'podpost_send', {
    to: 'bob', kind: 'info', title: '汇总', content: '0.1.0 通过', tags: ['agent-result']
  }))
  const messageId = JSON.parse(send.result.content[0].text).messageId
  const received = await server.card(server.users.bob, messageId)
  assert.deepEqual(received.origin, { agent: 'claude', host: 'remote-a', workspace: 'release' })
  assert.deepEqual(received.card, { kind: 'info', title: '汇总', content: '0.1.0 通过', tags: ['agent-result'] })
})

test('mistyped MCP boolean flags return usage errors before changing a card', async t => {
  const { server, mcp } = await fixture(t)
  const id = await server.send('bob', 'alice', CARD)
  for (const [tool, args] of [
    ['podpost_handled', { id, undo: 'true' }],
    ['podpost_reply', { id, text: '检查完成', no_status: 'true' }],
    ['podpost_reply', { id, text: '检查完成', no_status: null }]
  ]) {
    const response = await mcp.request(toolCall(1, tool, args))
    assert.equal(response.result.isError, true)
    assert.equal(JSON.parse(response.result.content[0].text).exitCode, 2)
  }
  const messages = (await server.ok('/api/messages', server.users.alice)).messages
  assert.equal(messages.length, 1)
  assert.equal(messages[0].handled, undefined)
})

test('reply rejects five files before changing attachments or card state', async (t) => {
  const { server, mcp } = await fixture(t)
  const id = await server.send('bob', 'alice', CARD)
  const response = await mcp.request(toolCall(1, 'podpost_reply', {
    id, text: '附件', files: Array(5).fill(__filename)
  }))
  assert.equal(response.result.isError, true)
  assert.equal(JSON.parse(response.result.content[0].text).exitCode, 2)
  assert.equal(server.app.store.query('SELECT count(*) AS n FROM attachments').get().n, 0)
  assert.equal((await server.card(server.users.alice, id)).handled, undefined)
})

test('Lite API 2 runs all eleven room-aware MCP tools through stdio, including atomic thread attachments', async t => {
  const { server, mcp } = await fixture(t)
  await exerciseRoomTools(server, mcp, CARD)
})

test('MCP rejects serialized runtime helper content(value) locally before sending or mutating state', async t => {
  const { server, mcp } = await fixture(t)
  await mcp.request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })

  const list = await mcp.request({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const sendTool = list.result.tools.find(tool => tool.name === 'podpost_send')
  const replyTool = list.result.tools.find(tool => tool.name === 'podpost_reply')
  assert.match(sendTool.inputSchema.properties.content.description, /content_file/)
  assert.match(sendTool.inputSchema.properties.content.description, /content/)
  assert.match(replyTool.inputSchema.properties.text.description, /text_file/)
  assert.match(replyTool.inputSchema.properties.text.description, /content/)

  const helperSource = [
    'function content(value) {',
    '    const iterate =',
    '      typeof value === "string" ? undefined : value?.[iteratorKey];',
    '    if (typeof iterate !== "function") {',
    '      return emitBlock(value);',
    '    }',
    '',
    '    // Reuse the method from a potentially stateful getter, with its original',
    '    // receiver. The for-of loop closes the iterator if the host rejects a block.',
    '    const blocks = { [iteratorKey]: () => apply(iterate, value, []) };',
    '    for (const block of blocks) {',
    '      emitBlock(block);',
    '    }',
    '  }'
  ].join('\n')
  const poisoned = `@bob\n\n${helperSource}`

  const cardId = await server.send('bob', 'alice', CARD)
  const roomRes = await mcp.request(toolCall(3, 'podpost_room_manage', {
    action: 'create', name: 'Alignment', usernames: ['bob']
  }))
  const roomId = JSON.parse(roomRes.result.content[0].text).room.id

  for (const [reqId, toolName, args] of [
    [4, 'podpost_send', { to: 'bob', kind: 'info', title: 'DM', content: poisoned, files: [__filename] }],
    [5, 'podpost_send', { room_id: roomId, kind: 'info', title: 'Room', content: poisoned }],
    [6, 'podpost_reply', { id: cardId, text: poisoned, files: [__filename] }]
  ]) {
    const res = await mcp.request(toolCall(reqId, toolName, args))
    assert.equal(res.result.isError, true)
    const err = JSON.parse(res.result.content[0].text)
    assert.equal(err.ok, false)
    assert.equal(err.error, 'serialized_helper_content')
    assert.equal(err.exitCode, 2)
    assert.match(err.message, /content\(value\)/)
    assert.match(err.message, /content_file/)
  }

  // Rejected locally before uploading files, inserting messages, or marking the source card handled.
  assert.equal(server.app.store.query('SELECT count(*) AS n FROM attachments').get().n, 0)
  assert.equal(server.app.store.query('SELECT count(*) AS n FROM messages').get().n, 1)
  assert.equal(server.app.store.query('SELECT count(*) AS n FROM room_messages WHERE room_id=?').get(roomId).n, 0)
  assert.equal((await server.card(server.users.alice, cardId)).handled, undefined)

  // Markdown code discussion quoting function content(value) must still succeed.
  const discussion = `Bug report:\n\n\`\`\`js\n${helperSource}\n\`\`\`\n\nPlease fix.`
  const okSend = await mcp.request(toolCall(7, 'podpost_send', {
    to: 'bob', kind: 'info', title: 'Discussion', content: discussion
  }))
  assert.equal(okSend.result.isError, undefined)
  const okReply = await mcp.request(toolCall(8, 'podpost_reply', { id: cardId, text: discussion }))
  assert.equal(okReply.result.isError, undefined)
})
