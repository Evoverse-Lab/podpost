'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { randomUUID } = require('node:crypto')
const { LiteBackend } = require('../lib/lite')
const { PodpostError, EXIT } = require('../lib/errors')
const { startLite } = require('./support/lite-server')

const CARD = { kind: 'todo', title: '发布清单', content: '检查发布', tags: ['release'] }

function backend(t, server, overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), 'podpost-endpoint-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return new LiteBackend({
    backend: 'lite',
    url: server.url,
    token: server.users.alice,
    agent: 'claude',
    host: 'remote-a',
    workspace: 'ctx-desk',
    home,
    configPath: join(home, 'config.json'),
    ...overrides
  })
}

test('inbox=open returns incoming unhandled cards newest first, with a limit', async (t) => {
  const server = await startLite()
  t.after(() => server.close())
  const first = await server.send('bob', 'alice', CARD)
  await new Promise(resolve => setTimeout(resolve, 3))
  const second = await server.send('bob', 'alice', { ...CARD, title: '第二张' })
  await server.send('alice', 'bob', { ...CARD, title: '我发出的' })

  const lite = backend(t, server)
  const all = await lite.inbox(20)
  assert.deepEqual(all.cards.map(card => card.id), [second, first])
  assert.equal(all.cards[0].threadId, 'bob')
  assert.deepEqual(all.cards[0].card, { ...CARD, title: '第二张' })

  const one = await lite.inbox(1)
  assert.deepEqual(one.cards.map(card => card.id), [second])

  await server.ok(`/api/messages/${second}/handled`, server.users.alice, { handled: true })
  const open = await lite.inbox(20)
  assert.deepEqual(open.cards.map(card => card.id), [first])
})

test('claim stores a lease, publishes working, and rejects another identity', async (t) => {
  const server = await startLite()
  t.after(() => server.close())
  const card = await server.send('bob', 'alice', CARD)

  const claude = backend(t, server)
  const result = await claude.claim(card)
  assert.equal(result.ok, true)
  assert.equal(result.claim.agent, 'claude')
  assert.equal(result.claim.host, 'remote-a')
  assert.ok(result.claim.expiresAt > result.claim.at)

  const stored = await server.card(server.users.alice, card)
  assert.equal(stored.claim.agent, 'claude')
  assert.equal(stored.claim.host, 'remote-a')
  assert.equal(stored.claim.expiresAt, result.claim.expiresAt)
  assert.equal((await server.card(server.users.bob, card)).remoteStatus.state, 'working')

  const codex = backend(t, server, { agent: 'codex' })
  await assert.rejects(
    () => codex.claim(card),
    (error) => error instanceof PodpostError && error.exitCode === EXIT.conflict && error.code === 'claimed'
  )
  await assert.rejects(
    () => backend(t, server, { host: 'other' }).claim(card),
    (error) => error.exitCode === EXIT.conflict
  )
})

test('the same agent and host renew the lease', async (t) => {
  const server = await startLite()
  t.after(() => server.close())
  const card = await server.send('bob', 'alice', CARD)
  const claude = backend(t, server)

  const first = (await claude.claim(card)).claim
  await new Promise(resolve => setTimeout(resolve, 3))
  const renewed = (await claude.claim(card)).claim
  assert.ok(renewed.expiresAt > first.expiresAt)
  assert.equal(renewed.agent, 'claude')
  assert.equal(renewed.host, 'remote-a')
})

test('release only clears a matching lease and frees the card for another agent', async (t) => {
  const server = await startLite()
  t.after(() => server.close())
  const card = await server.send('bob', 'alice', CARD)
  const claude = backend(t, server)
  await claude.claim(card)

  await backend(t, server, { agent: 'codex' }).release(card)
  assert.equal((await server.card(server.users.alice, card)).claim.agent, 'claude')

  assert.deepEqual(await claude.release(card), { ok: true })
  assert.equal((await server.card(server.users.alice, card)).claim, null)

  const codex = backend(t, server, { agent: 'codex' })
  assert.equal((await codex.claim(card)).claim.agent, 'codex')
})

test('an expired lease is invisible and can be taken over; cleanup drops it', async (t) => {
  const server = await startLite()
  t.after(() => server.close())
  const card = await server.send('bob', 'alice', CARD)
  await backend(t, server).claim(card)

  server.app.store.query(`UPDATE messages SET claim=json_set(claim,'$.expiresAt',0) WHERE id=?`).run(card)
  assert.equal((await server.card(server.users.alice, card)).claim, null)

  const codex = backend(t, server, { agent: 'codex' })
  const takeover = await codex.claim(card)
  assert.equal(takeover.claim.agent, 'codex')

  // Cleanup drops an expired stored claim; an active lease survives it.
  server.app.store.query(`UPDATE messages SET claim=json_set(claim,'$.expiresAt',0) WHERE id=?`).run(card)
  server.app.messages.cleanClaims()
  assert.equal(server.app.store.query('SELECT claim FROM messages WHERE id=?').get(card).claim, null)
  assert.equal((await codex.claim(card)).claim.agent, 'codex')
})

test('claim rejects handled cards, text messages and missing cards', async (t) => {
  const server = await startLite()
  t.after(() => server.close())
  const card = await server.send('bob', 'alice', CARD)
  const text = randomUUID()
  await server.ok('/api/messages', server.users.bob, { id: text, to: 'alice', text: '只读文本' })
  await server.ok(`/api/messages/${card}/handled`, server.users.alice, { handled: true })

  const lite = backend(t, server)
  await assert.rejects(() => lite.claim(card), (error) => error.exitCode === EXIT.conflict && error.code === 'already_handled')
  await assert.rejects(() => lite.claim('missing-card'), (error) => error.exitCode === EXIT.missing)
  await assert.rejects(() => lite.claim(text), (error) => error.exitCode === EXIT.missing)
})

test('status writes the real note and the sender sees it', async (t) => {
  const server = await startLite()
  t.after(() => server.close())
  const card = await server.send('bob', 'alice', CARD)

  const result = await backend(t, server).status(card, 'done', '检查完成')
  assert.deepEqual(result, { ok: true })
  const sent = await server.card(server.users.bob, card)
  assert.equal(sent.remoteStatus.state, 'done')
  assert.equal(sent.remoteStatus.note, '检查完成')
  assert.equal(sent.remoteStatus.agent, 'claude')
})

test('send carries origin through the real message page', async (t) => {
  const server = await startLite()
  t.after(() => server.close())
  const result = await backend(t, server).send({
    to: 'bob', kind: 'info', title: 'T', content: 'C', tags: ['x'], files: []
  })
  const received = await server.card(server.users.bob, result.messageId)
  assert.deepEqual(received.card, { kind: 'info', title: 'T', content: 'C', tags: ['x'] })
  assert.deepEqual(received.origin, { agent: 'claude', host: 'remote-a', workspace: 'ctx-desk' })
})

test('reply sends a Re card, marks handled and reports done (or not with noStatus)', async (t) => {
  const server = await startLite()
  t.after(() => server.close())
  const card = await server.send('bob', 'alice', CARD)
  const lite = backend(t, server)

  const result = await lite.reply(card, { text: '完成了', files: [], noStatus: false })
  const re = await server.card(server.users.bob, result.messageId)
  assert.equal(re.card.title, 'Re: 发布清单')
  assert.deepEqual(re.card.tags, ['agent-result'])
  assert.equal((await server.card(server.users.bob, card)).remoteStatus.state, 'done')
  assert.ok((await server.card(server.users.alice, card)).handled?.at)

  const quiet = await server.send('bob', 'alice', CARD)
  await lite.reply(quiet, { text: 'ok', files: [], noStatus: true })
  assert.equal((await server.card(server.users.bob, quiet)).remoteStatus, undefined)
  assert.ok((await server.card(server.users.alice, quiet)).handled?.at)
})

test('reply finds an incoming card beyond 10,000 messages in a lite history', async t => {
  const server = await startLite()
  t.after(() => server.close())
  const first = await server.send('bob', 'alice', CARD)
  const store = server.app.store
  store.query(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<9999)
    INSERT INTO messages(id,sender,recipient,card,at)
    SELECT 'history-'||i,sender,recipient,card,at FROM messages,n WHERE id=?`).run(first)
  const last = await server.send('bob', 'alice', CARD)
  const response = await backend(t, server).reply(last, { text: '检查完成' })
  assert.equal(response.ok, true)
  assert.ok(store.query('SELECT handled_at FROM messages WHERE id=?').get(last).handled_at)
})
