'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { Store } = require('../store')
const { Podpost } = require('../index')

async function startServer(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'podpost-policy-test-'))
  const store = new Store(dir)
  const app = new Podpost(store, options)
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const url = 'http://127.0.0.1:' + app.server.address().port
  async function request(method, path, { token, body, version } = {}) {
    const headers = { accept: 'application/json' }
    if (token) headers.authorization = 'Bearer ' + token
    if (version !== undefined) headers['x-podpost-client-version'] = version
    let payload
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    const res = await fetch(url + path, { method, headers, ...(payload !== undefined ? { body: payload } : {}) })
    const text = await res.text()
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null }
  }
  async function signup(username) {
    const invite = app.accounts.invite(null)
    await request('POST', '/api/register', { body: { invite, username, password: 'password-fixture' } })
    const login = await request('POST', '/api/login', { body: { username, password: 'password-fixture' } })
    return login.body.token
  }
  return {
    app,
    url,
    request,
    signup,
    async close() {
      const done = once(app.server, 'close')
      app.close()
      app.server.closeAllConnections()
      await done
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

async function readFirstSseEvents(url, token, { version, timeoutMs = 400 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const headers = { accept: 'text/event-stream', authorization: 'Bearer ' + token }
  if (version !== undefined) headers['x-podpost-client-version'] = version
  let raw = ''
  try {
    const res = await fetch(url + '/api/stream', { headers, signal: controller.signal })
    assert.equal(res.status, 200)
    const decoder = new TextDecoder()
    for await (const chunk of res.body) {
      raw += decoder.decode(chunk, { stream: true })
      if (raw.includes('event: new_message')) {
        controller.abort()
        break
      }
    }
  } catch (err) {
    if (err?.name !== 'AbortError') throw err
  } finally {
    clearTimeout(timer)
  }
  return raw
}

test('T8a: per-sender token bucket rate limits DM and Room sends (429 + Retry-After) without blocking idempotent retries or other users', async () => {
  let now = 1_700_000_000_000
  const srv = await startServer({ rateLimit: { burst: 3, perSec: 1, now: () => now } })
  try {
    const alice = await srv.signup('alice')
    const bob = await srv.signup('bob')
    const roomId = randomUUID()
    const created = await srv.request('POST', '/api/rooms', {
      token: alice,
      body: { roomId, roomType: 'group', name: 'Rate Room', usernames: ['bob'] }
    })
    assert.equal(created.status, 200)

    const firstId = randomUUID()
    assert.equal((await srv.request('POST', '/api/messages', { token: alice, body: { id: firstId, to: 'bob', text: '1' } })).status, 200)
    assert.equal((await srv.request('POST', '/api/messages', { token: alice, body: { id: randomUUID(), to: 'bob', text: '2' } })).status, 200)
    const roomMsgId = randomUUID()
    assert.equal((await srv.request('POST', `/api/rooms/${roomId}/messages`, { token: alice, body: { id: roomMsgId, type: 'text', text: '3' } })).status, 200)

    // 4th distinct message exceeds burst=3 -> HTTP 429 + Retry-After + upgrade guidance.
    const limitedDm = await srv.request('POST', '/api/messages', { token: alice, body: { id: randomUUID(), to: 'bob', text: '4' } })
    assert.equal(limitedDm.status, 429)
    assert.equal(limitedDm.body.error, 'rate_limited')
    assert.ok(Number(limitedDm.headers.get('retry-after')) >= 1)
    assert.match(limitedDm.body.message, /升级/)

    const limitedRoom = await srv.request('POST', `/api/rooms/${roomId}/messages`, { token: alice, body: { id: randomUUID(), type: 'text', text: '5' } })
    assert.equal(limitedRoom.status, 429)
    assert.equal(limitedRoom.body.error, 'rate_limited')

    // Idempotent retry of already-stored IDs still succeeds cleanly!
    const retryDm = await srv.request('POST', '/api/messages', { token: alice, body: { id: firstId, to: 'bob', text: '1' } })
    assert.equal(retryDm.status, 200)
    const retryRoom = await srv.request('POST', `/api/rooms/${roomId}/messages`, { token: alice, body: { id: roomMsgId, type: 'text', text: '3' } })
    assert.equal(retryRoom.status, 200)

    // Bob's bucket is completely independent.
    const bobSend = await srv.request('POST', '/api/messages', { token: bob, body: { id: randomUUID(), to: 'alice', text: 'hi' } })
    assert.equal(bobSend.status, 200)

    // After 1 second refill, alice can send again.
    now += 1_100
    const refilled = await srv.request('POST', '/api/messages', { token: alice, body: { id: randomUUID(), to: 'bob', text: 'after refill' } })
    assert.equal(refilled.status, 200)
  } finally {
    await srv.close()
  }
})

test('T8b: soft upgrade prompt mode advertises clientVersionPolicy, pushes visible 24h-deduped card to legacy clients, and skips 0.5.1+', async () => {
  let now = 1_700_000_000_000
  const srv = await startServer({
    versionPolicy: {
      recommendedVersion: '0.5.1',
      downloadUrl: 'https://example.com/podpost/releases',
      noticeIntervalMs: 24 * 60 * 60 * 1000,
      now: () => now
    }
  })
  try {
    const alice = await srv.signup('alice')
    const bob = await srv.signup('bob')

    // /api/health and /api/me expose structured clientVersionPolicy.
    const health = await srv.request('GET', '/api/health')
    assert.equal(health.body.clientVersionPolicy.recommendedVersion, '0.5.1')
    assert.equal(health.body.clientVersionPolicy.downloadUrl, 'https://example.com/podpost/releases')

    const meNew = await srv.request('GET', '/api/me', { token: bob, version: '0.5.1' })
    assert.equal(meNew.body.clientVersionPolicy.recommendedVersion, '0.5.1')

    // Upgraded 0.5.1 client connecting to SSE receives NO synthetic upgrade card.
    const newClientSse = await readFirstSseEvents(srv.url, bob, { version: '0.5.1', timeoutMs: 200 })
    assert.ok(!newClientSse.includes('podpost-upgrade:'), '0.5.1 client must not receive synthetic legacy card')

    // Legacy client (no version header, matching v0.4.x / v0.5.0) connecting to SSE receives visible card!
    const legacySse1 = await readFirstSseEvents(srv.url, alice, { timeoutMs: 500 })
    assert.ok(legacySse1.includes('event: new_message'), 'legacy client must receive visible new_message event')
    assert.ok(legacySse1.includes('podpost-upgrade:0.5.1:'), 'notice id must carry podpost-upgrade prefix')
    const dataLine = legacySse1.split('\n').find(l => l.startsWith('data: '))
    const payload = JSON.parse(dataLine.slice(6))
    assert.equal(payload.from, 'podpost-system')
    assert.equal(payload.to, 'alice')
    assert.equal(payload.type, 'card')
    assert.match(payload.card.title, /0\.5\.1/)

    // Clicking read/handled on the synthetic upgrade card in v0.5.0 succeeds cleanly (no 404).
    assert.equal((await srv.request('POST', `/api/messages/${encodeURIComponent(payload.id)}/read`, { token: alice, body: {} })).status, 200)
    assert.equal((await srv.request('POST', `/api/messages/${encodeURIComponent(payload.id)}/handled`, { token: alice, body: { handled: true } })).status, 200)

    // Reconnecting within 24h does NOT push a second card (SQLite persisted dedup).
    const legacySse2 = await readFirstSseEvents(srv.url, alice, { timeoutMs: 200 })
    assert.ok(!legacySse2.includes('podpost-upgrade:'), 'must not repeat within 24h window')

    // After 24h, a fresh prompt is delivered once again.
    now += 24 * 60 * 60 * 1000 + 1_000
    const legacySse3 = await readFirstSseEvents(srv.url, alice, { timeoutMs: 500 })
    assert.ok(legacySse3.includes('podpost-upgrade:0.5.1:'), 'should re-notify after 24h interval')

    // Soft mode does NOT block sending from legacy clients.
    const legacySend = await srv.request('POST', '/api/messages', { token: alice, body: { id: randomUUID(), to: 'bob', text: 'soft mode still sends' } })
    assert.equal(legacySend.status, 200)
  } finally {
    await srv.close()
  }
})

test('T8c: hard interception mode returns HTTP 426 on send for outdated clients while default OSS mode stays zero-intrusion', async () => {
  const hard = await startServer({
    versionPolicy: {
      minVersion: '0.5.1',
      recommendedVersion: '0.5.1',
      downloadUrl: 'https://example.com/podpost/releases'
    }
  })
  const ossDefault = await startServer()
  try {
    const alice = await hard.signup('alice')
    const bob = await hard.signup('bob')
    const roomId = randomUUID()
    await hard.request('POST', '/api/rooms', {
      token: alice,
      version: '0.5.1',
      body: { roomId, roomType: 'group', name: 'Hard Room', usernames: ['bob'] }
    })

    // Missing header and 0.5.0 both get 426 upgrade_required on DM and Room sends.
    const dmMissing = await hard.request('POST', '/api/messages', { token: alice, body: { id: randomUUID(), to: 'bob', text: 'blocked' } })
    assert.equal(dmMissing.status, 426)
    assert.equal(dmMissing.body.error, 'upgrade_required')
    assert.equal(dmMissing.body.minVersion, '0.5.1')
    assert.match(dmMissing.body.message, /0\.5\.1/)

    const roomOld = await hard.request('POST', `/api/rooms/${roomId}/messages`, {
      token: alice,
      version: '0.5.0',
      body: { id: randomUUID(), type: 'text', text: 'blocked' }
    })
    assert.equal(roomOld.status, 426)
    assert.equal(roomOld.body.error, 'upgrade_required')

    // 0.5.1 client succeeds on both DM and Room sends.
    const dmOk = await hard.request('POST', '/api/messages', {
      token: alice,
      version: '0.5.1',
      body: { id: randomUUID(), to: 'bob', text: 'allowed' }
    })
    assert.equal(dmOk.status, 200)
    const roomOk = await hard.request('POST', `/api/rooms/${roomId}/messages`, {
      token: alice,
      version: '0.5.1',
      body: { id: randomUUID(), type: 'text', text: 'allowed' }
    })
    assert.equal(roomOk.status, 200)

    // Default OSS server without env vars omits clientVersionPolicy and accepts headerless clients.
    const ossHealth = await ossDefault.request('GET', '/api/health')
    assert.equal(ossHealth.body.clientVersionPolicy, undefined)
    const u1 = await ossDefault.signup('alice')
    await ossDefault.signup('bob')
    const ossSend = await ossDefault.request('POST', '/api/messages', { token: u1, body: { id: randomUUID(), to: 'bob', text: 'ok' } })
    assert.equal(ossSend.status, 200)
  } finally {
    await Promise.all([hard.close(), ossDefault.close()])
  }
})
