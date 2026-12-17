'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { startLite } = require('./support/lite-server')

const CLI = join(__dirname, '../bin/podpost.js')
const CARD = { kind: 'todo', title: '发布清单', content: '检查发布', tags: ['release'] }

function envFor(server, home, token, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    PODPOST_BACKEND: 'lite',
    PODPOST_URL: server.url,
    PODPOST_TOKEN: token,
    PODPOST_AGENT: 'claude',
    PODPOST_HOST: 'remote-a',
    PODPOST_WORKSPACE: 'ctx-desk',
    ...extra
  }
}

function run(args, environment) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

async function fixture(t) {
  const server = await startLite()
  const aliceHome = mkdtempSync(join(tmpdir(), 'podpost-cli-'))
  const bobHome = mkdtempSync(join(tmpdir(), 'podpost-cli-'))
  t.after(async () => {
    await server.close()
    rmSync(aliceHome, { recursive: true, force: true })
    rmSync(bobHome, { recursive: true, force: true })
  })
  return {
    server,
    aliceHome,
    alice: (args, extra) => run(args, envFor(server, aliceHome, server.users.alice, extra)),
    bob: (args, extra) => run(args, envFor(server, bobHome, server.users.bob, extra)),
    raw: (args, token, extra) => run(args, envFor(server, aliceHome, token, extra))
  }
}

test('inbox --json returns the real open inbox newest first and honours --limit', async (t) => {
  const { server, alice } = await fixture(t)
  const first = await server.send('bob', 'alice', CARD)
  await new Promise(resolve => setTimeout(resolve, 3))
  const second = await server.send('bob', 'alice', { ...CARD, title: '第二张' })

  const result = await alice(['inbox', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stderr, '')
  const cards = JSON.parse(result.stdout).cards
  assert.deepEqual(cards.map(card => card.id), [second, first])
  assert.equal(cards[0].from, 'bob')
  assert.equal(cards[0].card.title, '第二张')
  assert.ok(!result.stdout.includes(server.users.alice))

  const limited = await alice(['inbox', '--limit', '1', '--json'])
  assert.deepEqual(JSON.parse(limited.stdout).cards.map(card => card.id), [second])
})

test('usage errors exit 2 before any endpoint is touched', async (t) => {
  const { alice } = await fixture(t)
  const missing = await alice(['status', 'card-1'])
  assert.equal(missing.code, 2)
  assert.match(missing.stderr, /--state/)

  const unknown = await alice(['bogus', '--json'])
  assert.equal(unknown.code, 2)
  assert.equal(JSON.parse(unknown.stdout).exitCode, 2)
})

test('claim maps real 404/401/409 onto exit codes 3/5/4, and renews', async (t) => {
  const { server, alice, raw } = await fixture(t)

  const missing = await alice(['claim', 'does-not-exist', '--json'])
  assert.equal(missing.code, 3)
  assert.equal(JSON.parse(missing.stdout).error, 'message_not_found')

  const unauthorized = await raw(['inbox', '--json'], 'x')
  assert.equal(unauthorized.code, 5)
  assert.equal(JSON.parse(unauthorized.stdout).exitCode, 5)

  const card = await server.send('bob', 'alice', CARD)
  const first = await alice(['claim', card, '--json'])
  assert.equal(first.code, 0, first.stderr)
  const lease = JSON.parse(first.stdout).claim
  assert.equal(lease.agent, 'claude')
  assert.equal(lease.host, 'remote-a')
  assert.ok(lease.expiresAt > lease.at)

  const conflict = await alice(['claim', card, '--json'], { PODPOST_AGENT: 'codex' })
  assert.equal(conflict.code, 4)
  assert.equal(JSON.parse(conflict.stdout).error, 'claimed')

  await new Promise(resolve => setTimeout(resolve, 3))
  const renewed = await alice(['claim', card, '--json'])
  assert.equal(renewed.code, 0)
  assert.ok(JSON.parse(renewed.stdout).claim.expiresAt > lease.expiresAt)

  const handled = await server.send('bob', 'alice', CARD)
  await server.ok(`/api/messages/${handled}/handled`, server.users.alice, { handled: true })
  const alreadyHandled = await alice(['claim', handled, '--json'])
  assert.equal(alreadyHandled.code, 4)
  assert.equal(JSON.parse(alreadyHandled.stdout).error, 'already_handled')
})

test('status sends the real working state and note to the sender', async (t) => {
  const { server, alice } = await fixture(t)
  const card = await server.send('bob', 'alice', CARD)
  const result = await alice(['status', card, '--state', 'working', '--note', '开始检查', '--json'])
  assert.equal(result.code, 0, result.stderr)

  const sent = await server.card(server.users.bob, card)
  assert.equal(sent.remoteStatus.state, 'working')
  assert.equal(sent.remoteStatus.note, '开始检查')
  assert.equal(sent.remoteStatus.agent, 'claude')
  assert.equal(sent.remoteStatus.workspaceName, 'ctx-desk')
})

test('handled and --undo move the card out of and back into the real open inbox', async (t) => {
  const { server, alice } = await fixture(t)
  const card = await server.send('bob', 'alice', CARD)

  assert.equal((await alice(['handled', card, '--json'])).code, 0)
  assert.deepEqual(JSON.parse((await alice(['inbox', '--json'])).stdout).cards, [])
  assert.ok((await server.card(server.users.alice, card)).handled?.at)

  assert.equal((await alice(['handled', card, '--undo', '--json'])).code, 0)
  assert.deepEqual(JSON.parse((await alice(['inbox', '--json'])).stdout).cards.map(item => item.id), [card])
  assert.equal((await server.card(server.users.alice, card)).handled, undefined)
})

test('release frees the lease, a mismatched identity cannot, and expiry allows another agent', async (t) => {
  const { server, alice } = await fixture(t)
  const card = await server.send('bob', 'alice', CARD)
  const claim = (agent, host) => server.ok(`/api/messages/${card}/claim`, server.users.alice, { agent, host })

  await claim('claude', 'remote-a')
  assert.equal((await alice(['release', card, '--json'])).code, 0)
  assert.equal((await server.card(server.users.alice, card)).claim, null)

  const other = await alice(['claim', card, '--json'], { PODPOST_AGENT: 'codex', PODPOST_HOST: 'other' })
  assert.equal(other.code, 0)
  assert.equal(JSON.parse(other.stdout).claim.agent, 'codex')

  // A release from an identity that does not hold the lease is a no-op.
  assert.equal((await alice(['release', card, '--json'])).code, 0)
  assert.equal((await server.card(server.users.alice, card)).claim.agent, 'codex')

  // Simulate the lease running out: the next agent may claim without waiting 10 minutes.
  server.app.store.query(`UPDATE messages SET claim=json_set(claim,'$.expiresAt',0) WHERE id=?`).run(card)
  assert.equal((await server.card(server.users.alice, card)).claim, null)
  const takeover = await alice(['claim', card, '--json'])
  assert.equal(takeover.code, 0)
  assert.equal(JSON.parse(takeover.stdout).claim.agent, 'claude')
})

test('send --json writes the card and origin through the real server', async (t) => {
  const { server, alice } = await fixture(t)
  const result = await alice(['send', '--to', 'bob', '--kind', 'todo', '--title', 'T', '--content', 'C', '--tag', 'agent', '--json'])
  assert.equal(result.code, 0, result.stderr)
  const messageId = JSON.parse(result.stdout).messageId
  assert.match(messageId, /^[0-9a-f-]{36}$/)

  const received = await server.card(server.users.bob, messageId)
  assert.equal(received.from, 'alice')
  assert.deepEqual(received.card, { kind: 'todo', title: 'T', content: 'C', tags: ['agent'] })
  assert.deepEqual(received.origin, { agent: 'claude', host: 'remote-a', workspace: 'ctx-desk' })
})

test('reply --json sends a Re card, marks handled and reports done on the real server', async (t) => {
  const { server, alice } = await fixture(t)
  const card = await server.send('bob', 'alice', CARD)
  const result = await alice(['reply', card, '--text', '完成了', '--json'])
  assert.equal(result.code, 0, result.stderr)
  const messageId = JSON.parse(result.stdout).messageId

  const re = await server.card(server.users.bob, messageId)
  assert.equal(re.from, 'alice')
  assert.equal(re.card.title, 'Re: 发布清单')
  assert.equal(re.card.content, '完成了')
  assert.deepEqual(re.card.tags, ['agent-result'])
  assert.equal(re.origin.agent, 'claude')

  const original = await server.card(server.users.bob, card)
  assert.equal(original.remoteStatus.state, 'done')
  assert.ok((await server.card(server.users.alice, card)).handled?.at)
  assert.deepEqual(JSON.parse((await alice(['inbox', '--json'])).stdout).cards, [])
})

test('reply --no-status skips the done report', async (t) => {
  const { server, alice } = await fixture(t)
  const card = await server.send('bob', 'alice', CARD)
  const result = await alice(['reply', card, '--text', 'ok', '--no-status', '--json'])
  assert.equal(result.code, 0, result.stderr)
  const original = await server.card(server.users.bob, card)
  assert.equal(original.remoteStatus, undefined)
  assert.ok((await server.card(server.users.alice, card)).handled?.at)
})

test('send --file uploads a real attachment and binds it to the message', async (t) => {
  const { server, alice } = await fixture(t)
  const file = join(server.dir, 'note.bin')
  writeFileSync(file, Buffer.alloc(2048, 7))
  const result = await alice(['send', '--to', 'bob', '--kind', 'info', '--title', '附件', '--content', '见附件', '--file', file, '--json'])
  assert.equal(result.code, 0, result.stderr)
  const messageId = JSON.parse(result.stdout).messageId
  const received = await server.card(server.users.bob, messageId)
  assert.equal(received.attachments.length, 1)
  const info = await server.ok(`/api/attachments/${received.attachments[0]}/info`, server.users.bob)
  assert.equal(info.name, 'note.bin')
  assert.equal(info.size, 2048)
})

test('whoami shows identity without the token; doctor probes the real health endpoint', async (t) => {
  const { server, alice } = await fixture(t)
  const who = await alice(['whoami', '--json'])
  assert.equal(who.code, 0, who.stderr)
  const identity = JSON.parse(who.stdout)
  assert.equal(identity.backend, 'lite')
  assert.equal(identity.agent, 'claude')
  assert.equal(identity.host, 'remote-a')
  assert.equal(identity.url, server.url)
  assert.ok(!who.stdout.includes(server.users.alice))

  const doctor = await alice(['doctor', '--json'])
  assert.equal(doctor.code, 0, doctor.stderr)
  assert.deepEqual(JSON.parse(doctor.stdout).health, { ok: true, api: 2, capabilities: require('../../server/room-model').capabilities })
})

test('human output for an empty inbox', async (t) => {
  const { alice } = await fixture(t)
  const result = await alice(['inbox'])
  assert.equal(result.code, 0)
  assert.equal(result.stdout.trim(), '没有待处理卡片')
})

test('send accepts four real files and rejects five before uploading', async (t) => {
  const { server, alice } = await fixture(t)
  const send = count => alice(['send', '--to', 'bob', '--kind', 'info', '--title', '附件',
    ...Array.from({ length: count }, () => ['--file', __filename]).flat(), '--json'])
  const count = () => server.app.store.query('SELECT count(*) AS n FROM attachments').get().n
  const four = await send(4)
  assert.equal(four.code, 0, four.stderr)
  assert.equal(count(), 4)
  const five = await send(5)
  assert.equal(five.code, 2)
  assert.match(JSON.parse(five.stdout).message, /4 个附件/)
  assert.equal(count(), 4)
})

test('two CLI processes racing for one card observe one persistent lease', async t => {
  const { server, alice } = await fixture(t)
  const card = await server.send('bob', 'alice', CARD)
  const attempts = await Promise.all(['first', 'second'].map(agent =>
    alice(['claim', card, '--json'], { PODPOST_AGENT: agent })))
  assert.deepEqual(attempts.map(result => result.code).sort(), [0, 4])
  const winner = attempts.find(result => result.code === 0)
  const { claim } = JSON.parse(winner.stdout)
  const stored = await server.card(server.users.alice, card)
  assert.deepEqual(stored.claim, { agent: claim.agent, host: claim.host, expiresAt: claim.expiresAt })
})

test('Lite CLI shares room management, history and card close/reopen with MCP', async t => {
  const { alice, bob } = await fixture(t)
  const cli = async (user, ...args) => {
    const run = await user([...args, '--json'])
    assert.equal(run.code, 0, run.stderr || run.stdout)
    return JSON.parse(run.stdout)
  }
  const { room } = await cli(alice, 'room-manage', '--action', 'create', '--name', 'Sprint', '--usernames', '["bob"]')
  assert.deepEqual((await cli(bob, 'rooms')).rooms.map(r => r.id), [room.id])
  const to = ['--room-id', room.id]
  const { messageId } = await cli(alice, 'send', ...to, '--kind', 'todo', '--title', 'Review')
  assert.equal((await cli(bob, 'room-messages', ...to)).messages[0].id, messageId)
  assert.equal((await cli(bob, 'card-close', messageId, ...to)).message.cardState.close.status, 'closed')
  assert.equal((await cli(alice, 'card-close', messageId, ...to, '--reopen')).message.cardState.close.status, 'open')
})
