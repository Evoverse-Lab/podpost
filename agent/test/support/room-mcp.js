'use strict'

const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { join } = require('node:path')
const readline = require('node:readline')

function start(environment, entry = join(__dirname, '../../mcp.js')) {
  const child = spawn(process.execPath, [entry], { env: environment, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const reader = readline.createInterface({ input: child.stdout })
  const queue = []
  const waiters = []
  reader.on('line', (line) => {
    lines.push(line)
    if (waiters.length) waiters.shift()(line)
    else queue.push(line)
  })
  const next = () => new Promise((resolve, reject) => {
    if (queue.length) return resolve(queue.shift())
    const timer = setTimeout(() => reject(new Error('timeout waiting for MCP response')), 5000)
    waiters.push((line) => { clearTimeout(timer); resolve(line) })
  })
  const request = async (payload) => {
    child.stdin.write(JSON.stringify(payload) + '\n')
    if (payload.id === undefined) return null
    return JSON.parse(await next())
  }
  let closing = null
  const close = () => (closing ??= new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode)
    child.once('close', resolve)
    child.stdin.end()
  }))
  return { request, close, lines, stderr: () => stderr }
}

const toolCall = (id, name, args) => ({
  jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args }
})

async function exerciseRoomTools(server, mcp, card) {
  const expected = (await mcp.request({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools.map(t => t.name)
  assert.equal(expected.length, 12)
  const seen = new Set()
  let id = 1
  const call = async (name, args, shouldFail = false) => {
    seen.add('podpost_' + name)
    const { result } = await mcp.request(toolCall(++id, 'podpost_' + name, args))
    const value = JSON.parse(result.content[0].text)
    assert.equal(!!result.isError, shouldFail, JSON.stringify(value))
    return value
  }
  const { room } = await call('room_manage', { action: 'create', name: 'release', usernames: ['bob'] })
  const room_id = room.id, base = '/api/rooms/' + room_id
  assert.deepEqual((await call('rooms', { room_type: 'group' })).rooms.map(r => r.id), [room_id])
  assert.equal((await call('room_manage', { action: 'rename', room_id, name: 'Sprint' })).room.name, 'Sprint')
  const source = (await server.ok(base + '/messages', server.users.bob, {
    id: require('node:crypto').randomUUID(), type: 'card', card, assignees: ['user:alice']
  })).message
  const target = { room_id, id: source.id }
  const { cards } = await call('inbox', { room_id })
  assert.deepEqual(cards.map(c => [c.id, c.roomId, c.roomName]), [[source.id, room_id, 'Sprint']])
  assert.equal((await call('claim', target)).claim.agent, 'claude')
  assert.equal((await call('release', target)).ok, true)
  await call('status', { ...target, state: 'working' })
  await call('handled', target)
  assert.deepEqual((await call('inbox', {})).cards, [])
  await call('handled', { ...target, undo: true })
  await call('card_close', { ...target, bank: 'archive' }, true)
  assert.equal((await call('room_messages', { room_id })).messages[0].cardState.close.status, 'open')
  const reply = await call('reply', { ...target, text: 'reviewed', files: [__filename] })
  const history = await call('room_messages', { room_id })
  assert.equal(history.messages[1].id, reply.messageId)
  assert.equal(history.messages[1].replyTo, source.id)
  assert.equal(history.messages[1].origin.agent, 'claude')
  assert.equal(history.messages[0].cardState.statuses[0].state, 'done')
  assert.equal(history.messages[1].attachments.length, 1)
  assert.equal((await call('card_close', target)).message.cardState.close.status, 'closed')
  assert.equal((await call('card_close', { ...target, reopen: true })).message.cardState.close.status, 'open')
  const sent = await call('send', { ...card, room_id })
  assert.equal((await server.ok(base + '/messages/' + sent.messageId, server.users.bob)).message.seq, 3)
  const thread = await call('send', { ...card, to_list: ['bob'], files: [__filename] })
  const root = (await call('room_messages', { room_id: thread.roomId })).messages[0]
  assert.equal(root.id, thread.messageId)
  assert.equal(root.seq, 1)
  const bytes = await fetch(server.url + '/api/attachments/' + root.attachments[0], {
    headers: { authorization: 'Bearer ' + server.users.bob }
  })
  assert.equal(bytes.status, 200)
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), require('node:fs').readFileSync(__filename))
  assert.equal((await call('room_manage', { action: 'remove_member', room_id, username: 'bob' })).room.members.length, 1)
  assert.equal((await call('room_manage', { action: 'add_members', room_id, usernames: ['bob'] })).room.members.length, 2)
  assert.equal((await call('room_manage', { action: 'leave', room_id })).ok, true)
  assert.equal((await call('panel', { action: 'status' })).ok, true)
  assert.deepEqual([...seen].sort(), expected.sort())
}

module.exports = { start, toolCall, exerciseRoomTools }
