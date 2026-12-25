'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync, existsSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { randomBytes, randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { execFileSync } = require('node:child_process')
const { Store } = require('../store')
const { Podpost } = require('../index')
const { PART } = require('../attachments')

class Instance {
  async start() {
    this.app = new Podpost(new Store(this.dir), { rateLimit: { disabled: true } })
    this.server = this.app.server
    this.server.listen(0, '127.0.0.1')
    await once(this.server, 'listening')
    this.url = 'http://127.0.0.1:' + this.server.address().port
  }

  async stop() {
    const closed = once(this.server, 'close')
    this.app.close()
    this.server.closeAllConnections()
    await closed
  }

  raw(path, token, options = {}) {
    const headers = { ...options.headers }
    if (token) headers.authorization = 'Bearer ' + token
    return fetch(this.url + '/api' + path, { ...options, headers })
  }

  async request(path, token, body, method = body === undefined ? 'GET' : 'POST') {
    const response = await this.raw(path, token, body === undefined ? { method } :
      { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
    return { status: response.status, data: await response.json() }
  }

  async ok(...args) {
    const { status, data } = await this.request(...args)
    assert.equal(status, 200, data.error)
    return data
  }

  async error(code, status, ...args) {
    const result = await this.request(...args)
    assert.equal(result.status, status)
    assert.equal(result.data.error, code)
    assert.equal(typeof result.data.message, 'string')
  }

  async user(username) {
    const password = randomUUID()
    const invite = this.app.accounts.invite(null)
    await this.ok('/register', null, { username, password, invite })
    return (await this.ok('/login', null, { username, password })).token
  }

  part(token, id, n, body) {
    return this.raw('/attachments/' + id + '/parts/' + n, token, { method: 'POST', body })
  }

  async upload(token, data, name = 'résumé.txt', binding = {}) {
    const uploadId = randomUUID()
    for (let offset = 0; offset < data.length; offset += PART) {
      const res = await this.part(token, uploadId, offset / PART, data.subarray(offset, offset + PART))
      assert.equal(res.status, 200)
      await res.text()
    }
    return this.ok('/attachments/commit', token, { uploadId, name, size: data.length, mime: 'text/plain', ...binding })
  }

  async stream(token, last) {
    const control = new AbortController()
    this.controllers.push(control)
    const res = await this.raw('/stream', token, { signal: AbortSignal.any([control.signal, AbortSignal.timeout(5000)]),
      headers: last === undefined ? {} : { 'Last-Event-ID': String(last) } })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /^text\/event-stream/)
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    return {
      cursor: res.headers.get('X-Podpost-Event-ID'),
      close: () => control.abort(),
      async next() {
        for (;;) {
          const end = buffer.indexOf('\n\n')
          if (end < 0) {
            const { value, done } = await reader.read()
            assert.equal(done, false, 'stream closed before event')
            buffer += value
            continue
          }
          const block = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          if (block.startsWith(':')) continue
          const [id, event, data] = block.split('\n')
          return { seq: Number(id.slice(4)), kind: event.slice(7), data: JSON.parse(data.slice(6)) }
        }
      },
    }
  }
}

async function fixture(t, ...names) {
  const app = new Instance()
  app.dir = mkdtempSync(join(tmpdir(), 'podpost-'))
  app.controllers = []
  await app.start()
  t.after(async () => {
    for (const controller of app.controllers) controller.abort()
    await app.stop()
    rmSync(app.dir, { recursive: true, force: true })
  })
  for (const name of names) app[name] = await app.user(name)
  return app
}

const card = { kind: 'todo', title: 'Review', content: 'Check the release', tags: ['release'] }
const agent = { agent: 'codex', host: 'laptop' }
const expectedCapabilities = {
  dm: true, cards: true, attachments: true, hiddenConversations: true, selfCopy: true,
  knowledge: false, archives: false, rooms: true, botTriggers: true, inviteRegister: true, selfCopySplit: false
}

test('two sender streams get one copy per id and a disconnected sender can recover its history', async t => {
  const f = await fixture(t, 'alice', 'bob')
  const a = await f.stream(f.alice)
  const b = await f.stream(f.alice)
  const peer = await f.stream(f.bob)
  for (const payload of [{ id: 'text', text: '同步' }, { id: 'card', card }]) {
    const start = performance.now()
    const message = { ...payload, to: 'bob' }
    await f.ok('/messages', f.alice, message)
    await f.ok('/messages', f.alice, message)
    const [one, two, incoming] = await Promise.all([a.next(), b.next(), peer.next()])
    assert.deepEqual(one, two)
    assert.equal(two.data.id, payload.id)
    assert.equal(two.data.threadId, 'bob')
    assert.equal(incoming.data.threadId, 'alice')
    t.diagnostic(`SSE ${payload.id} A+B+recipient ${Math.round(performance.now() - start)} ms`)
  }
  b.close()
  await f.ok('/messages', f.alice, { id: 'away', to: 'bob', text: '离线补收' })
  const start = performance.now()
  const history = await f.ok('/messages?after=card', f.alice)
  assert.deepEqual(history.messages, [(await a.next()).data])
  assert.equal(history.messages[0].id, 'away')
  assert.equal((await f.ok('/me', f.alice)).unread, 0)
  t.diagnostic(`GET /api/messages recovered away ${Math.round(performance.now() - start)} ms`)
})

test('agent origin round-trips through both histories and SSE; identity and claim are server-controlled', async t => {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  const origin = { ...agent, workspace: 'review' }
  const live = await f.stream(f.bob)
  const send = { id: 'task', from: 'carl', to: 'bob', card, origin, claim: agent }
  await f.ok('/messages', f.alice, send)
  await f.error('id_conflict', 409, '/messages', f.alice, { ...send, origin: { ...agent, host: 'different' } })
  const received = (await f.ok('/messages', f.bob)).messages[0]
  assert.equal(received.from, 'alice')
  assert.deepEqual(received.origin, origin)
  assert.equal(received.claim, null)
  const event = await live.next()
  assert.equal(event.kind, 'new_message')
  assert.deepEqual(event.data, received)
  const sent = (await f.ok('/messages', f.alice)).messages[0]
  assert.deepEqual(sent.origin, origin)
  assert.ok(!('claim' in sent))
  assert.deepEqual(await f.ok('/messages', f.carl), { messages: [] })
  for (const invalid of [null, { host: 'dev' }, { ...agent, workspace: 1 }]) {
    assert.equal((await f.request('/messages', f.alice, { ...send, id: 'bad', origin: invalid })).status, 400)
  }
})

test('concurrent claims are exclusive; the same agent and host renew after restart and only they can release', async t => {
  const f = await fixture(t, 'alice', 'bob')
  await f.ok('/messages', f.alice, { id: 'job', to: 'bob', card })
  const beforeClaims = f.app.store.query('SELECT max(seq) seq FROM events').get().seq
  const claimPath = '/messages/job/claim'
  const agents = [agent, { ...agent, host: 'desktop' }]
  const results = await Promise.all(agents.map(identity => f.request(claimPath, f.bob, identity)))
  const winner = results.findIndex(result => result.status === 200)
  assert.notEqual(winner, -1)
  const first = results[winner].data.claim
  assert.equal(first.expiresAt - first.at, 600000)
  assert.deepEqual(first, { ...agents[winner], at: first.at, expiresAt: first.expiresAt })
  const conflict = results[1 - winner]
  assert.equal(conflict.status, 409)
  assert.equal(conflict.data.error, 'claimed')
  assert.deepEqual(conflict.data.claim, first)
  await f.stop()
  await f.start()
  const current = async () => (await f.ok('/messages?inbox=open', f.bob)).messages[0].claim
  assert.deepEqual(await current(), { ...agents[winner], expiresAt: first.expiresAt })
  const renewed = (await f.ok(claimPath, f.bob, agents[winner])).claim
  assert.ok(renewed.expiresAt > first.expiresAt)
  assert.equal(renewed.expiresAt - renewed.at, 600000)
  const sender = await f.stream(f.alice, beforeClaims)
  for (const claim of [first, renewed]) {
    const event = await sender.next()
    assert.equal(event.kind, 'card_status')
    assert.deepEqual(event.data, { cardId: 'job', by: 'bob', state: 'working', ...agents[winner], at: claim.at })
  }
  for (const other of [agents[1 - winner], { ...agents[winner], agent: 'claude' }]) {
    await f.error('claimed', 409, claimPath, f.bob, other)
    await f.ok('/messages/job/release', f.bob, other)
    assert.deepEqual(await current(), { ...agents[winner], expiresAt: renewed.expiresAt })
  }
  assert.deepEqual(await f.ok('/messages/job/release', f.bob, agents[winner]), { ok: true })
  assert.equal(await current(), null)
  await f.ok(claimPath, f.bob, agents[1 - winner])
})

test('both recipient devices receive the same versioned claim, renewal and release', async t => {
  const f = await fixture(t, 'alice', 'bob')
  const file = await f.upload(f.alice, Buffer.from('review'))
  await f.ok('/messages', f.alice, { id: 'job', to: 'bob', card, origin: agent, files: [file] })
  const devices = [agent, { ...agent, host: 'desktop' }]
  const streams = await Promise.all(devices.map(() => f.stream(f.bob)))
  const attempts = await Promise.all(devices.map(device => f.request('/messages/job/claim', f.bob, device)))
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409])
  const winner = devices[attempts.findIndex(r => r.status === 200)]

  async function checkBoth(version, holder) {
    const [a, b] = await Promise.all(streams.map(s => s.next()))
    assert.deepEqual(a, b)
    const [message] = (await f.ok('/messages?inbox=open', f.bob)).messages
    assert.equal(a.kind, 'card_status')
    assert.deepEqual(a.data, { cardId: 'job', message })
    assert.equal(message.claimVersion, version)
    assert.equal(message.claim && message.claim.host, holder)
    assert.deepEqual(message.origin, agent)
    assert.deepEqual(message.attachments, [file.id])
  }
  await checkBoth(1, winner.host)
  await f.ok('/messages/job/claim', f.bob, winner)
  await checkBoth(2, winner.host)
  await Promise.all(devices.map(device => f.ok('/messages/job/release', f.bob, device)))
  await checkBoth(3, null)
  assert.equal(f.app.store.query("SELECT count(*) n FROM events WHERE owner='bob' AND kind='card_status'").get().n, 3)
})

test('expired claims disappear and can be acquired before cleanup; cleanup preserves active leases', async t => {
  const f = await fixture(t, 'alice', 'bob')
  for (const id of ['reclaim', 'clean']) {
    await f.ok('/messages', f.alice, { id, to: 'bob', card })
    await f.ok('/messages/' + id + '/claim', f.bob, agent)
  }
  f.app.store.db.exec("UPDATE messages SET claim=json_set(claim,'$.expiresAt',0)")
  assert.deepEqual((await f.ok('/messages', f.bob)).messages.map(m => m.claim), [null, null])
  const other = { agent: 'claude', host: 'desktop' }
  const { claim } = await f.ok('/messages/reclaim/claim', f.bob, other)
  f.app.clean()
  assert.equal(f.app.store.query("SELECT claim FROM messages WHERE id='clean'").get().claim, null)
  assert.deepEqual((await f.ok('/messages', f.bob)).messages[0].claim, { ...other, expiresAt: claim.expiresAt })
})

test('lease operations require the card recipient and handled cards reject acquisition', async t => {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  await f.ok('/messages', f.alice, { id: 'job', to: 'bob', card, origin: agent })
  await f.ok('/messages', f.alice, { id: 'text', to: 'bob', text: 'hi' })
  await f.ok('/messages/job/claim', f.bob, agent)
  for (const action of ['claim', 'release']) {
    const path = '/messages/job/' + action
    await f.error('unauthorized', 401, path, null, agent)
    for (const outsider of [f.alice, f.carl]) await f.error('message_not_found', 404, path, outsider, agent)
    for (const id of ['missing', 'text']) await f.error('message_not_found', 404, '/messages/' + id + '/' + action, f.bob, agent)
    await f.error('invalid_agent', 400, path, f.bob, { agent: 'codex' })
  }
  assert.deepEqual((await f.ok('/messages', f.bob)).messages[0].claim.host, agent.host)
  await f.ok('/messages/job/handled', f.bob, { handled: true })
  await f.error('already_handled', 409, '/messages/job/claim', f.bob, agent)
})

test('open inbox filters before limiting, newest first, with a 20-card default and 100-card cap', async t => {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  const ids = []
  for (let i = 0; i < 101; ++i) {
    const id = 'card-' + i
    await f.ok('/messages', i % 2 ? f.carl : f.alice, { id, to: 'bob', card })
    ids.unshift(id)
  }
  await f.ok('/messages/card-100/claim', f.bob, agent)
  await f.ok('/messages', f.alice, { id: 'private', to: 'carl', card })
  await f.ok('/messages', f.alice, { id: 'done', to: 'bob', card })
  await f.ok('/messages/done/handled', f.bob, { handled: true })
  await f.ok('/messages', f.alice, { id: 'text', to: 'bob', text: 'hello' })
  await f.ok('/messages', f.bob, { id: 'sent', to: 'alice', card })
  const inbox = '/messages?inbox=open'
  const list = async query => (await f.ok(inbox + query, f.bob)).messages.map(m => m.id)
  assert.deepEqual(await list(''), ids.slice(0, 20))
  assert.deepEqual(await list('&limit=1'), ids.slice(0, 1))
  assert.deepEqual(await list('&limit=101'), ids.slice(0, 100))
  assert.deepEqual(await list('&after=card-1'), ids.slice(100))
})

test('status notes are limited to 500 Unicode characters and reach only the sender', async t => {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  await f.ok('/messages', f.alice, { id: 'job', to: 'bob', card })
  const stream = await f.stream(f.alice)
  const status = { cardId: 'job', state: 'done', at: Date.now(), note: '🙂'.repeat(500) }
  await f.ok('/status', f.bob, status)
  await f.error('forbidden', 403, '/status', f.carl, status)
  for (const note of [status.note + '字', 42, null]) {
    await f.error('invalid_status', 400, '/status', f.bob, { ...status, note })
  }
  const expected = { ...status, by: 'bob' }
  assert.deepEqual((await f.ok('/messages', f.alice)).messages[0].remoteStatus, expected)
  assert.deepEqual((await stream.next()).data, expected)
  assert.equal((await f.ok('/messages', f.carl)).messages.length, 0)
  assert.equal(f.app.store.query("SELECT count(*) n FROM events WHERE owner<>'alice' AND kind='card_status'").get().n, 0)
})

test('upgrading an existing message database preserves cards and permits new origin and lease data', async t => {
  const f = await fixture(t, 'alice', 'bob')
  const file = await f.upload(f.alice, Buffer.from('before upgrade'))
  await f.ok('/messages', f.alice, { id: 'old', to: 'bob', card, files: [file] })
  // Recreate the pre-rooms schema on disk with real users, tokens, DM history and a bound file.
  for (const table of ['room_attachment_bindings', 'room_bot_triggers', 'room_card_marks',
    'room_card_statuses', 'room_card_state', 'room_messages', 'room_read_cursors', 'room_members', 'rooms',
    'room_bot_settings', 'room_presence_devices', 'hidden_preferences', 'event_replay_floor']) {
    f.app.store.db.exec('DROP TABLE ' + table)
  }
  f.app.store.db.exec('ALTER TABLE attachments DROP COLUMN declared_mime')
  f.app.store.db.exec('DROP INDEX msg_claim_expiry; ALTER TABLE messages DROP COLUMN claim; ALTER TABLE messages DROP COLUMN origin; ALTER TABLE messages DROP COLUMN claim_version')
  await f.stop()
  await f.start()
  const old = (await f.ok('/messages?inbox=open', f.bob)).messages[0]
  assert.deepEqual(old.card, card)
  assert.deepEqual(old.attachments, [file.id])
  assert.equal(await (await f.raw('/attachments/' + file.id, f.bob)).text(), 'before upgrade')
  assert.deepEqual(await f.ok('/rooms', f.bob), { rooms: [], nextCursor: null })
  assert.ok(!('origin' in old))
  assert.equal(old.claim, null)
  assert.equal(old.claimVersion, undefined)
  await f.ok('/messages/old/claim', f.bob, agent)
  await f.ok('/messages', f.bob, { id: 'new', to: 'alice', card, origin: agent })
  assert.deepEqual((await f.ok('/messages', f.alice)).messages[1].origin, agent)
  await f.stop()
  await f.start()
  const [leased] = (await f.ok('/messages?inbox=open', f.bob)).messages
  assert.equal(leased.claimVersion, 1)
  assert.equal(leased.claim.host, agent.host)
  assert.deepEqual(leased.card, card)
})

test('health, static entry and bearer requirement on private routes', async t => {
  const f = await fixture(t)
  assert.deepEqual(await f.ok('/health'), { ok: true, api: 2, capabilities: expectedCapabilities })
  assert.match(await (await fetch(f.url)).text(), /Podpost/)
  for (const path of ['/me', '/messages', '/attachments/any', '/stream']) {
    await f.error('unauthorized', 401, path)
  }
  const response = await f.raw('/register', null, { method: 'POST', body: 'broken' })
  assert.equal((await response.json()).error, 'invalid_json')
})

test('CLI invite works with live WAL database, validators preserve invite, logout revokes token', async t => {
  const f = await fixture(t)
  const invite = execFileSync(process.execPath, [join(__dirname, '../index.js'), 'invite', '--note', 'integration'],
    { env: { ...process.env, DATA_DIR: f.dir }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
  const data = { username: 'user-01', password: randomUUID(), invite }
  await f.error('invalid_username', 400, '/register', null, { ...data, username: 'A' })
  await f.error('weak_password', 400, '/register', null, { ...data, password: 'short' })
  await f.ok('/register', null, data)
  await f.error('invalid_invite', 400, '/register', null, { ...data, username: 'another' })
  const second = f.app.accounts.invite(null)
  await f.error('username_taken', 409, '/register', null, { ...data, invite: second })
  await f.ok('/register', null, { ...data, invite: second, username: 'another' })
  await f.error('invalid_credentials', 401, '/login', null, { ...data, password: randomUUID() })
  const { token } = await f.ok('/login', null, data)
  assert.equal(Buffer.from(token, 'base64url').length, 32)
  assert.deepEqual(await f.ok('/me', token), { username: 'user-01', unread: 0, peers: [{ name: 'another', at: 0 }], capabilities: expectedCapabilities })
  const stored = f.app.store.query('SELECT * FROM tokens').get()
  assert.ok(stored.hash !== token && stored.last_used_at >= stored.created_at)
  assert.ok(f.app.store.query('SELECT password_hash FROM users WHERE name=?').get(data.username).password_hash !== data.password)
  await f.ok('/logout', token, {})
  await f.error('unauthorized', 401, '/me', token)
})

test('concurrent redemptions consume exactly one invitation', async t => {
  const f = await fixture(t)
  const invite = f.app.accounts.invite(null)
  const results = await Promise.all(['one', 'two'].map(username =>
    f.request('/register', null, { invite, username, password: randomUUID() })))
  assert.deepEqual(results.map(r => r.data.ok || r.data.error).sort(), [true, 'invalid_invite'].sort())
})

test('concurrent message retries emit once and conflicting senders cannot claim an ID', async t => {
  const f = await fixture(t, 'alice', 'bob')
  const payload = { id: 'one', to: 'bob', text: 'Hello' }
  const results = await Promise.all([f.ok('/messages', f.alice, payload), f.ok('/messages', f.alice, payload)])
  assert.deepEqual(results, [{ ok: true, id: 'one' }, { ok: true, id: 'one' }])
  await f.error('id_conflict', 409, '/messages', f.bob, { ...payload, to: 'alice' })
  assert.deepEqual(f.app.store.query('SELECT owner FROM events ORDER BY owner').all().map(row => row.owner), ['alice', 'bob'])
  const { messages } = await f.ok('/messages', f.bob)
  assert.deepEqual(messages, [{ id: 'one', threadId: 'alice', from: 'alice', to: 'bob', type: 'text',
    text: 'Hello', at: messages[0].at, read: false }])
  assert.deepEqual(await f.ok('/me', f.bob), { username: 'bob', unread: 1, peers: [{ name: 'alice', at: messages[0].at }], capabilities: expectedCapabilities })
})

test('same-ID retries compare recipient, text, type, card and ordered attachment IDs across restarts', async t => {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  const one = await f.upload(f.alice, Buffer.from('one'))
  const two = await f.upload(f.alice, Buffer.from('two'))
  const payload = { id: 'repeat', to: 'bob', text: 'original', card, files: [one, two] }
  const receipt = await f.ok('/messages', f.alice, payload)
  await f.stop()
  await f.start()
  const reorderedCard = Object.fromEntries(Object.entries(card).reverse())
  assert.deepEqual(await f.ok('/messages', f.alice, { ...payload, type: 'card', card: reorderedCard }), receipt)
  for (const change of [{ to: 'carl' }, { text: 'edited' }, { type: 'text' }, { card: undefined },
    { card: { ...card, title: 'edited' } }, { files: [two, one] }, { files: [one] }]) {
    await f.error('id_conflict', 409, '/messages', f.alice, { ...payload, ...change })
  }
  const bob = (await f.ok('/messages', f.bob)).messages
  assert.equal(bob.length, 1)
  assert.equal(bob[0].text, payload.text)
  assert.deepEqual(bob[0].card, card)
  assert.deepEqual(bob[0].attachments, [one.id, two.id])
  assert.deepEqual((await f.ok('/messages', f.carl)).messages, [])
  assert.equal(f.app.store.query('SELECT count(*) n FROM events').get().n, 2)
})

test('pagination isolates conversations and omits next on the last page', async t => {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  for (const [id, from, to] of [['z', 'alice', 'bob'], ['hidden', 'alice', 'carl'], ['a', 'bob', 'alice'], ['x', 'carl', 'bob']]) {
    await f.ok('/messages', f[from], { id, to, text: id })
  }
  const first = await f.ok('/messages?limit=2', f.bob)
  assert.deepEqual(first.messages.map(m => [m.id, m.threadId]), [['z', 'alice'], ['a', 'alice']])
  assert.equal(first.next, 'a')
  const second = await f.ok('/messages?after=a&limit=1', f.bob)
  assert.deepEqual(second.messages.map(m => m.id), ['x'])
  assert.ok(!('next' in second))
  assert.deepEqual(await f.ok('/messages?after=x', f.bob), { messages: [] })
  await f.error('invalid_cursor', 400, '/messages?after=hidden', f.bob)
  await f.error('invalid_limit', 400, '/messages?limit=0', f.bob)
})

test('reads are scoped to the incoming thread and receipt order follows server sequence', async t => {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  for (const [id, sender] of [['z', 'alice'], ['other', 'carl'], ['a', 'alice'], ['later', 'alice']]) {
    await f.ok('/messages', f[sender], { id, to: 'bob', text: id })
  }
  const stream = await f.stream(f.alice)
  await f.ok('/messages/a/read', f.bob, {})
  await f.ok('/messages/z/read', f.bob, {})
  const receipt = await stream.next()
  assert.equal(receipt.kind, 'read_receipt')
  assert.deepEqual(receipt.data, { threadId: 'bob', by: 'bob', upTo: 'a', at: receipt.data.at })
  assert.equal((await f.ok('/me', f.bob)).unread, 2)
  assert.deepEqual((await f.ok('/messages', f.alice)).messages.map(m => m.read), [true, true, false])
  await f.error('forbidden', 403, '/messages/a/read', f.carl, {})
  await f.ok('/messages', f.bob, { id: 'answer', to: 'alice', text: 'answer' })
  assert.equal((await stream.next()).kind, 'new_message')
  await f.ok('/messages/answer/read', f.bob, {})
  assert.equal((await stream.next()).kind, 'read_receipt')
  assert.equal((await f.ok('/me', f.bob)).unread, 1)
})

test('handled is private to the recipient and can be cleared', async t => {
  const f = await fixture(t, 'alice', 'bob')
  await f.ok('/messages', f.alice, { id: 'card', to: 'bob', card })
  await f.error('forbidden', 403, '/messages/card/handled', f.alice, { handled: true })
  await f.ok('/messages/card/handled', f.bob, { handled: true })
  assert.ok((await f.ok('/messages', f.bob)).messages[0].handled.at > 0)
  assert.ok(!('handled' in (await f.ok('/messages', f.alice)).messages[0]))
  await f.ok('/messages/card/handled', f.bob, { handled: false })
  assert.ok(!('handled' in (await f.ok('/messages', f.bob)).messages[0]))
  await f.ok('/messages', f.alice, { id: 'text', to: 'bob', text: 'text' })
  await f.error('not_card', 400, '/messages/text/handled', f.bob, { handled: true })
})

test('latest status is durable, delivered only to sender, actor is server-assigned', async t => {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  await f.ok('/messages', f.alice, { id: 'review', to: 'bob', card })
  const stream = await f.stream(f.alice)
  const input = { cardId: 'review', by: 'alice', state: 'working', at: Date.now(), workspaceName: 'review', agent: 'codex', host: 'dev' }
  await f.error('forbidden', 403, '/status', f.carl, input)
  await f.ok('/status', f.bob, input)
  const latest = { ...input, state: 'done', at: input.at + 1 }
  await f.ok('/status', f.bob, latest)
  await f.ok('/status', f.bob, input)
  await f.ok('/status', f.bob, latest)
  assert.deepEqual((await f.ok('/messages', f.alice)).messages[0].remoteStatus, { ...latest, by: 'bob' })
  assert.ok(!('remoteStatus' in (await f.ok('/messages', f.bob)).messages[0]))
  assert.equal((await stream.next()).kind, 'card_status')
  assert.deepEqual((await stream.next()).data, { ...latest, by: 'bob' })
  assert.deepEqual({ ...f.app.store.query("SELECT count(*) n,count(DISTINCT owner) users FROM events WHERE kind='card_status'").get() },
    { n: 2, users: 1 })
  assert.equal(f.app.store.query('SELECT count(*) n FROM statuses').get().n, 1)
})

test('attachment binding is atomic, reports metadata on retry, and protects downloads and info', async t => {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  const data = randomBytes(2 * PART)
  const file = await f.upload(f.alice, data)
  const path = '/attachments/' + file.id
  assert.deepEqual(Buffer.from(await (await f.raw(path, f.alice)).arrayBuffer()), data)
  await f.error('forbidden', 403, path, f.bob)
  const post = { id: 'document', to: 'bob', files: [{ id: file.id }] }
  await f.error('forbidden', 403, '/messages', f.carl, post)
  await f.error('attachment_not_found', 404, '/messages', f.alice, { ...post, files: [...post.files, { id: 'absent' }] })
  assert.deepEqual(await f.ok('/messages', f.bob), { messages: [] })
  const sent = await f.ok('/messages', f.alice, post)
  assert.deepEqual(sent, { ok: true, id: 'document', attachments: [file] })
  assert.deepEqual(await f.ok('/messages', f.alice, post), sent)
  await f.error('attachment_bound', 409, '/messages', f.alice, { ...post, id: 'reused' })
  const response = await f.raw(path, f.bob)
  assert.equal(response.headers.get('content-type'), 'text/plain')
  assert.match(response.headers.get('content-disposition'), /filename\*=UTF-8''r%C3%A9sum%C3%A9.txt/)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), data)
  assert.deepEqual(await f.ok(path + '/info', f.bob), { size: data.length, mime: 'text/plain', name: 'résumé.txt' })
  for (const endpoint of [path, path + '/info']) await f.error('forbidden', 403, endpoint, f.carl)
  const message = (await f.ok('/messages', f.bob)).messages[0]
  assert.deepEqual(message.attachments, [file.id])
  assert.deepEqual((await (await f.stream(f.bob, 0)).next()).data, message)
})

test('part retries, gaps, lengths, commit replay, file limit and MIME fallback', async t => {
  const f = await fixture(t, 'alice', 'bob')
  const uploadId = randomUUID()
  const info = { uploadId, name: 'archive.exe', mime: 'text/html', size: PART + 1 }
  const chunk = randomBytes(PART)
  assert.equal((await f.part(f.alice, uploadId, 1, Buffer.of(2))).status, 200)
  await f.error('incomplete_upload', 409, '/attachments/commit', f.alice, info)
  assert.equal((await f.part(f.alice, uploadId, 0, chunk)).status, 200)
  assert.equal((await f.part(f.alice, uploadId, 0, chunk)).status, 200)
  assert.equal((await (await f.part(f.alice, uploadId, 0, Buffer.of(3))).json()).error, 'part_conflict')
  await f.error('incomplete_upload', 409, '/attachments/commit', f.bob, info)
  const result = await f.ok('/attachments/commit', f.alice, info)
  assert.equal(result.mime, 'application/octet-stream')
  assert.deepEqual(await f.ok('/attachments/commit', f.alice, info), result)
  await f.error('upload_conflict', 409, '/attachments/commit', f.alice, { ...info, mime: 'application/json' })
  await f.error('upload_conflict', 409, '/attachments/commit', f.alice, { ...info, name: 'changed.exe' })
  await f.error('file_too_large', 413, '/attachments/commit', f.alice, { ...info, size: 30_000_001 })
  assert.equal((await (await f.part(f.alice, uploadId, 2, Buffer.alloc(PART + 1))).json()).error, 'payload_too_large')
  await f.error('invalid_filename', 400, '/attachments/commit', f.alice, { ...info, name: '../a' })
  for (const mime of ['text', 'Text/HTML', 'text/plain; charset=utf-8']) {
    await f.error('invalid_mime', 400, '/attachments/commit', f.alice, { ...info, mime })
  }
})

test('64 KiB byte limits on UTF-8 text and serialized cards; invalid payloads leave no rows', async t => {
  const f = await fixture(t, 'alice', 'bob')
  const text = '🙂'.repeat(16384)
  await f.ok('/messages', f.alice, { id: 'boundary', to: 'bob', text })
  const message = { id: 'bad', to: 'bob' }
  await f.error('text_too_large', 413, '/messages', f.alice, { ...message, text: text + 'a' })
  await f.error('card_too_large', 413, '/messages', f.alice, { ...message, card: { ...card, content: text } })
  await f.error('invalid_card', 400, '/messages', f.alice, { ...message, card: { ...card, tags: 'no' } })
  await f.error('empty_message', 400, '/messages', f.alice, message)
  await f.error('invalid_recipient', 400, '/messages', f.alice, { ...message, to: 'gone', text: 'hi' })
  assert.equal((await f.ok('/messages', f.alice)).messages.length, 1)
})

test('disconnect before the first SSE event resumes from the response header', async t => {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  await f.ok('/messages', f.alice, { id: 'old', to: 'bob', text: 'before opening' })
  const live = await f.stream(f.bob)
  assert.match(live.cursor, /^[1-9]\d*$/)
  live.close()
  await f.ok('/messages', f.alice, { id: 'private', to: 'carl', text: 'other recipient' })
  await f.ok('/messages', f.alice, { id: 'missed', to: 'bob', text: 'while disconnected' })
  const resumed = await f.stream(f.bob, live.cursor)
  assert.equal(resumed.cursor, live.cursor)
  const event = await resumed.next()
  assert.equal(event.data.id, 'missed')
  assert.ok(event.seq > Number(live.cursor))
})

test('SSE resumes exclusively after Last-Event-ID across restart, then streams new messages', async t => {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  const live = await f.stream(f.bob)
  await f.ok('/messages', f.alice, { id: 'first', to: 'bob', text: 'first' })
  const first = await live.next()
  assert.ok(first.seq > 0)
  assert.equal(first.kind, 'new_message')
  live.close()
  await f.ok('/messages', f.alice, { id: 'private', to: 'carl', text: 'private' })
  await f.ok('/messages', f.alice, { id: 'missed', to: 'bob', text: 'offline' })
  await f.stop()
  await f.start()
  const resumed = await f.stream(f.bob, first.seq)
  const missed = await resumed.next()
  assert.equal(missed.data.id, 'missed')
  assert.ok(missed.seq > first.seq)
  await f.ok('/messages', f.alice, { id: 'next', to: 'bob', text: 'online' })
  assert.equal((await resumed.next()).data.id, 'next')
  assert.equal((await f.raw('/stream', f.bob, { headers: { 'Last-Event-ID': 'wrong' } })).status, 400)
})

test('cleanup expires abandoned uploads and old events, preserves bound files and recent events', async t => {
  const f = await fixture(t, 'alice', 'bob')
  const one = await f.upload(f.alice, Buffer.from('keep'))
  const two = await f.upload(f.alice, Buffer.from('expire'))
  await f.ok('/messages', f.alice, { id: 'file', to: 'bob', files: [{ id: one.id }] })
  await f.ok('/messages', f.alice, { id: 'recent', to: 'bob', text: 'recent' })
  await f.part(f.bob, 'orphan', 0, Buffer.of(4))
  const store = f.app.store
  store.db.exec('UPDATE attachments SET created_at=0; UPDATE attachment_parts SET at=0; UPDATE events SET created_at=0 WHERE seq=1')
  f.app.attachments.clean()
  assert.equal(existsSync(join(store.files, two.id)), false)
  assert.equal(store.query('SELECT count(*) n FROM attachment_parts').get().n, 0)
  assert.equal(await (await f.raw('/attachments/' + one.id, f.bob)).text(), 'keep')
  assert.equal((await (await f.stream(f.bob, 0)).next()).kind, 'stream_reset')
  assert.equal((await (await f.stream(f.bob, 1)).next()).data.id, 'recent')
})

test('opaque message IDs and UTF-8 text survive encoded paths and embedded NUL', async t => {
  const f = await fixture(t, 'alice', 'bob')
  const id = 'chat:早/1'
  const text = 'Hello\0there 🙂'
  await f.ok('/messages', f.alice, { id, to: 'bob', text })
  assert.equal((await f.ok('/messages', f.bob)).messages[0].text, text)
  await f.ok('/messages/' + encodeURIComponent(id) + '/read', f.bob, {})
  assert.equal((await f.ok('/messages', f.alice)).messages[0].read, true)
})

test('idle SSE sends a 25-second heartbeat and logout closes the open stream', { timeout: 35000 }, async t => {
  const f = await fixture(t, 'alice')
  const start = Date.now()
  const response = await f.raw('/stream', f.alice, { signal: AbortSignal.timeout(32000) })
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  while (!buffer.includes(': ping\n\n')) {
    const chunk = await reader.read()
    assert.equal(chunk.done, false)
    buffer += chunk.value
  }
  const elapsed = Date.now() - start
  assert.ok(elapsed > 22000 && elapsed < 32000)
  await f.ok('/logout', f.alice, {})
  let ended
  try { ended = (await reader.read()).done } catch { ended = true }
  assert.equal(ended, true)
})

test('a history page loads ordered attachment ids without a separate query per message', async t => {
  const f = await fixture(t, 'alice', 'bob')
  const one = await f.upload(f.alice, randomBytes(16))
  const two = await f.upload(f.alice, randomBytes(32))
  await f.ok('/messages', f.alice, { id: 'with-files', to: 'bob', files: [two, one] })
  for (let i = 0; i < 20; i++) await f.ok('/messages', f.alice, { id: 'text-' + i, to: 'bob', text: 'hi' })

  let queries = 0
  const store = f.app.store
  const query = store.query.bind(store)
  store.query = sql => { queries++; return query(sql) }
  const { messages } = f.app.messages.page('bob', new URLSearchParams())
  assert.deepEqual(messages[0].attachments, [two.id, one.id])
  assert.equal(messages[1].attachments, undefined)
  assert.equal(messages.length, 21)
  t.diagnostic(`21 messages required ${queries} SQL statements`)
  assert.ok(queries <= 2, `21 messages required ${queries} SQL statements`)
})

require('./room-cases')(fixture)
require('./bot-cases')(fixture)

test('API2 message pages enforce UTF-8 byte budgets before allocating a sequence or publishing events', async t => {
  const f = await fixture(t, 'alice', 'bob')
  const roomId = randomUUID()
  const path = '/rooms/' + roomId + '/messages'
  await f.ok('/rooms', f.alice, { roomId, roomType: 'group', name: 'Budget', usernames: ['bob'] })
  const entry = { type: 'text', text: '猫'.repeat(135000), id: randomUUID() }
  const a = (await f.ok(path, f.alice, entry)).message
  const b = (await f.ok(path, f.alice, { ...entry, id: randomUUID() })).message
  const tail = await f.ok(path, f.bob)
  assert.deepEqual(tail.messages.map(m => m.seq), [b.seq])
  assert.equal(tail.hasMore, true)
  assert.ok(Buffer.byteLength(JSON.stringify(tail)) <= 768 * 1024)
  const next = await f.ok(path + '?beforeSeq=' + b.seq, f.bob)
  assert.deepEqual(next.messages.map(m => m.seq), [a.seq])
  assert.equal(next.hasMore, false)
  const cursor = f.app.store.highWater()
  await f.error('payload_too_large', 413, path, f.alice, { ...entry, id: randomUUID(), text: '猫'.repeat(270000) })
  assert.equal(f.app.store.highWater(), cursor)
  assert.equal((await f.ok('/rooms/' + roomId, f.bob)).room.lastSeq, 2)
})

test('API2 DM hidden preferences merge atomically per account and restore only on newer peer messages', async t => {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  const path = '/preferences/hidden'
  const key = 'dm:bob'
  const hide = { action: 'hide', hidden: true, at: 1 }
  const snapshot = { entries: { [key]: hide } }
  await f.error('not_found', 404, path, f.alice, { entries: { ...snapshot.entries, 'dm:missing': hide } }, 'PUT')
  assert.deepEqual(await f.ok(path, f.alice), { entries: {} })
  assert.deepEqual(await f.ok(path, f.alice, snapshot, 'PUT'), snapshot)
  await f.ok('/messages', f.alice, { id: 'out', to: 'bob', text: 'hello' })
  assert.deepEqual(await f.ok(path, f.alice), snapshot)
  const live = await f.stream(f.alice)
  await f.ok('/messages', f.bob, { id: 'in', to: 'alice', text: 'hi' })
  const at = (await live.next()).data.at
  const merged = { entries: { [key]: { hidden: false, action: 'message', at } } }
  assert.deepEqual((await live.next()).data, merged)
  assert.deepEqual(await f.ok(path, f.alice, snapshot, 'PUT'), merged)
  assert.deepEqual(await f.ok(path, f.bob), { entries: {} })
  assert.deepEqual(await f.ok(path, f.carl), { entries: {} })
})

test('API2 ordered attachment signature, binding scope, retention and explicit dissolution', async t => {
  const f = await fixture(t, 'alice', 'bob')
  const roomId = randomUUID(), messageId = randomUUID(), binding = { roomId, messageId }
  const path = '/rooms/' + roomId
  await f.ok('/rooms', f.alice, { roomId, roomType: 'group', name: 'Files', usernames: ['bob'] })
  const a = await f.upload(f.alice, Buffer.from('a'), 'one.txt', binding)
  const b = await f.upload(f.alice, Buffer.from('b'), 'two.txt', binding)
  await f.error('attachment_bound', 409, '/messages', f.alice, { id: 'dm', to: 'bob', files: [a] })
  await f.error('not_found', 404, path + '/messages', f.bob, { id: messageId, type: 'text', text: '', attachments: [a.id] })
  const send = { id: messageId, type: 'text', text: '', attachments: [b.id, a.id] }
  const first = (await f.ok(path + '/messages', f.alice, send)).message
  assert.deepEqual(first.attachments, [b.id, a.id])
  await f.error('id_conflict', 409, path + '/messages', f.alice, { ...send, attachments: [a.id, b.id] })
  assert.deepEqual((await f.ok(path + '/messages', f.alice, send)).message, first)
  f.app.store.db.exec('UPDATE attachments SET created_at=0')
  f.app.attachments.clean()
  assert.equal(await (await f.raw('/attachments/' + b.id, f.bob)).text(), 'b')
  await f.ok(path, f.alice, undefined, 'DELETE')
  const response = await f.raw('/attachments/' + a.id, f.alice)
  assert.ok([403, 404].includes(response.status))
})

test('rejects serialized runtime helper content(value) across DM, rooms and threads without blocking code discussions', async t => {
  const f = await fixture(t, 'alice', 'bob')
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
  const mentionHelper = `@bob\n\n${helperSource}`
  const multiMentionHelper = `  @bob @alice\n\n${helperSource}\n`

  for (const [id, payload] of [
    ['dm-card-mention', { to: 'bob', card: { kind: 'info', title: 'Update', content: mentionHelper, tags: [] } }],
    ['dm-card-raw', { to: 'bob', card: { kind: 'todo', title: 'Task', content: helperSource, tags: [] } }],
    ['dm-text-mention', { to: 'bob', text: multiMentionHelper }],
    ['dm-self-guard', { to: 'alice', card: { kind: 'info', title: 'Self', content: mentionHelper, tags: [] } }]
  ]) {
    const res = await f.request('/messages', f.alice, { id, ...payload })
    assert.equal(res.status, 400)
    assert.equal(res.data.error, 'serialized_helper_content')
    assert.match(res.data.message, /content\(value\)/)
    assert.match(res.data.message, /content_file/)
  }
  assert.equal(f.app.store.query('SELECT count(*) n FROM messages').get().n, 0)

  const roomId = randomUUID()
  await f.ok('/rooms', f.alice, { roomId, roomType: 'group', name: 'Sync', usernames: ['bob'] })
  const roomPath = '/rooms/' + roomId + '/messages'
  for (const payload of [
    { id: randomUUID(), type: 'card', card: { kind: 'info', title: 'Sync', content: mentionHelper, tags: [] } },
    { id: randomUUID(), type: 'text', text: helperSource }
  ]) {
    const res = await f.request(roomPath, f.alice, payload)
    assert.equal(res.status, 400)
    assert.equal(res.data.error, 'serialized_helper_content')
  }
  assert.equal(f.app.store.query('SELECT count(*) n FROM room_messages WHERE room_id=?').get(roomId).n, 0)

  const threadId = randomUUID()
  const threadRes = await f.request('/rooms', f.alice, {
    roomId: threadId,
    roomType: 'thread',
    usernames: ['bob'],
    rootCard: { id: randomUUID(), card: { kind: 'todo', title: 'Thread', content: mentionHelper, tags: [] } }
  })
  assert.equal(threadRes.status, 400)
  assert.equal(threadRes.data.error, 'serialized_helper_content')
  assert.equal(f.app.store.query('SELECT 1 FROM rooms WHERE id=?').get(threadId), undefined)

  // Legitimate code discussions and markdown snippets must pass without false positives.
  const allowedSamples = [
    'Root cause analysis:\n\n```js\n' + helperSource + '\n```\n\nPlease rename your variable to `cardBody`.',
    '```js\n' + helperSource + '\n```',
    '@bob please inspect this snippet:\n\n' + helperSource,
    helperSource + '\n\nAbove is the runtime helper that caused the serialization bug.',
    helperSource + '\n\nExample payload: {"ok": true}',
    'function content(value) {\n  return String(value ?? "").trim()\n}'
  ]
  for (let i = 0; i < allowedSamples.length; i++) {
    await f.ok('/messages', f.alice, {
      id: 'allowed-dm-' + i,
      to: 'bob',
      card: { kind: 'info', title: 'Code discussion ' + i, content: allowedSamples[i], tags: ['code'] }
    })
    await f.ok(roomPath, f.alice, {
      id: randomUUID(),
      type: 'card',
      card: { kind: 'info', title: 'Room discussion ' + i, content: allowedSamples[i], tags: ['code'] }
    })
  }
  assert.equal(f.app.store.query('SELECT count(*) n FROM messages').get().n, allowedSamples.length)
  assert.equal(f.app.store.query('SELECT count(*) n FROM room_messages WHERE room_id=?').get(roomId).n, allowedSamples.length)
})
