'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { LiteBackend } = require('../lib/lite')
const { loadConfig } = require('../lib/config')
const { EXIT, PodpostError } = require('../lib/errors')

function config(overrides = {}, env = {}) {
  const home = mkdtempSync(join(tmpdir(), 'podpost-lite-'))
  const base = loadConfig({
    PODPOST_URL: 'https://pod.test', PODPOST_TOKEN: 'tok', PODPOST_AGENT: 'claude',
    PODPOST_HOST: 'remote-a', PODPOST_WORKSPACE: 'ctx', ...env
  }, home)
  return { ...base, ...overrides }
}

/** Records every call and answers with the handler's {status, body}. */
function backend(handler, overrides) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const call = { url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body }
    calls.push(call)
    const answer = (await handler(call)) ?? {}
    return new Response(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? {}), {
      status: answer.status ?? 200,
      headers: { 'content-type': 'application/json' }
    })
  }
  return { backend: new LiteBackend(config(overrides), fetchImpl), calls }
}

const source = {
  id: 'card-1', threadId: 'chen', from: 'chen', to: 'lin', type: 'card', at: 100,
  card: { kind: 'todo', title: '发布清单', content: '检查', tags: ['release'] }
}

test('inbox keeps incoming, unhandled cards and sorts newest first', async () => {
  const { backend: lite, calls } = backend((call) => {
    if (call.url.endsWith('/api/me')) return { body: { username: 'lin' } }
    return {
      body: {
        messages: [
          { ...source, at: 100 },
          { ...source, id: 'card-2', at: 200 },
          { ...source, id: 'card-3', handled: { at: 1 } },
          { ...source, id: 'card-4', from: 'lin', to: 'chen' }
        ]
      }
    }
  })
  const result = await lite.inbox(20)
  assert.deepEqual(result.cards.map(card => card.id), ['card-2', 'card-1'])
  assert.equal(calls[0].url, 'https://pod.test/api/me')
  assert.equal(calls[1].url, 'https://pod.test/api/messages?inbox=open&limit=20')
  assert.equal(calls[1].headers.authorization, 'Bearer tok')
  assert.equal(result.cards[0].threadId, 'chen')
})

test('inbox honours the server-side cards shape', async () => {
  const { backend: lite } = backend((call) => {
    if (call.url.endsWith('/api/me')) return { body: { username: 'lin' } }
    return { body: { cards: [{ id: 'x', threadId: 'chen', from: 'chen', at: 1, card: source.card }] } }
  })
  assert.deepEqual((await lite.inbox()).cards.map(card => card.id), ['x'])
})

test('claim sends agent and host, and returns the lease', async () => {
  const { backend: lite, calls } = backend((call) => ({
    body: call.url.endsWith('/claim')
      ? { ok: true, claim: { agent: 'claude', host: 'remote-a', at: 1, expiresAt: 2 } }
      : {}
  }))
  const result = await lite.claim('card-1')
  assert.deepEqual(result, { ok: true, claim: { agent: 'claude', host: 'remote-a', at: 1, expiresAt: 2 } })
  assert.equal(calls[0].url, 'https://pod.test/api/messages/card-1/claim')
  assert.deepEqual(JSON.parse(calls[0].body), { agent: 'claude', host: 'remote-a' })
})

test('status sends cardId, state, note and the agent identity', async () => {
  const { backend: lite, calls } = backend(() => ({ body: { ok: true } }))
  assert.deepEqual(await lite.status('card-1', 'working', '看了'), { ok: true })
  const body = JSON.parse(calls[0].body)
  assert.equal(calls[0].url, 'https://pod.test/api/status')
  assert.equal(body.cardId, 'card-1')
  assert.equal(body.state, 'working')
  assert.equal(body.agent, 'claude')
  assert.equal(body.host, 'remote-a')
  assert.equal(body.workspaceName, 'ctx')
  assert.equal(body.note, '看了')
  assert.ok(Number.isSafeInteger(body.at))
})

test('handled toggles with the undo flag', async () => {
  const { backend: lite, calls } = backend(() => ({ body: { ok: true } }))
  await lite.handled('card-1', false)
  await lite.handled('card-1', true)
  assert.equal(calls[0].url, 'https://pod.test/api/messages/card-1/handled')
  assert.deepEqual(JSON.parse(calls[0].body), { handled: true })
  assert.deepEqual(JSON.parse(calls[1].body), { handled: false })
})

test('send posts a card with origin and returns the message id', async () => {
  const { backend: lite, calls } = backend((call) => {
    const body = JSON.parse(call.body)
    return { body: { ok: true, id: body.id } }
  })
  const result = await lite.send({ to: 'chen', kind: 'todo', title: 'T', content: 'C', tags: ['x'], files: [] })
  assert.match(result.messageId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
  const body = JSON.parse(calls[0].body)
  assert.equal(calls[0].url, 'https://pod.test/api/messages')
  assert.equal(body.to, 'chen')
  assert.deepEqual(body.card, { kind: 'todo', title: 'T', content: 'C', tags: ['x'] })
  assert.deepEqual(body.origin, { agent: 'claude', host: 'remote-a', workspace: 'ctx' })
  assert.equal(body.files, undefined)
})

test('reply sends a Re card, marks handled and reports done', async () => {
  const { backend: lite, calls } = backend((call) => {
    if (call.url.endsWith('/api/me')) return { body: { username: 'lin' } }
    if (call.url.includes('/api/messages?limit=')) return { body: { messages: [source] } }
    if (call.url.endsWith('/api/messages')) return { body: { ok: true, id: JSON.parse(call.body).id } }
    return { body: { ok: true } }
  })
  const result = await lite.reply('card-1', { text: '已完成', files: [], noStatus: false })
  assert.match(result.messageId, /^[0-9a-f-]{36}$/)
  assert.deepEqual(calls.map(call => `${call.method} ${new URL(call.url).pathname}`), [
    'GET /api/me',
    'GET /api/messages',
    'POST /api/messages',
    'POST /api/messages/card-1/handled',
    'POST /api/status'
  ])
  const sent = JSON.parse(calls[2].body)
  assert.equal(sent.to, 'chen')
  assert.deepEqual(sent.card, { kind: 'info', title: 'Re: 发布清单', content: '已完成', tags: ['agent-result'] })
  assert.deepEqual(JSON.parse(calls[3].body), { handled: true })
  assert.equal(JSON.parse(calls[4].body).state, 'done')
})

test('reply --no-status skips the done report', async () => {
  const { backend: lite, calls } = backend((call) => {
    if (call.url.endsWith('/api/me')) return { body: { username: 'lin' } }
    if (call.url.includes('/api/messages?limit=')) return { body: { messages: [source] } }
    if (call.url.endsWith('/api/messages')) return { body: { ok: true, id: JSON.parse(call.body).id } }
    return { body: { ok: true } }
  })
  await lite.reply('card-1', { text: 'ok', files: [], noStatus: true })
  assert.equal(calls.some(call => call.url.endsWith('/api/status')), false)
  assert.equal(calls.some(call => call.url.endsWith('/handled')), true)
})

test('reply to an unknown card exits 3', async () => {
  const { backend: lite } = backend((call) => {
    if (call.url.endsWith('/api/me')) return { body: { username: 'lin' } }
    return { body: { messages: [] } }
  })
  await assert.rejects(() => lite.reply('missing', { text: '', files: [] }), (error) => error instanceof PodpostError && error.exitCode === EXIT.missing)
})

test('lite error statuses map onto the contract exit codes', async () => {
  const cases = [[400, EXIT.usage], [401, EXIT.auth], [403, EXIT.auth], [404, EXIT.missing], [409, EXIT.conflict], [500, EXIT.error]]
  for (const [status, exitCode] of cases) {
    const { backend: lite } = backend(() => ({ status, body: { error: status === 409 ? 'claimed' : 'problem', message: '失败' } }))
    await assert.rejects(
      () => lite.claim('card-1'),
      (error) => error instanceof PodpostError && error.exitCode === exitCode,
      `status ${status}`
    )
  }
})

test('attachments upload in 512 KiB parts, commit, then bind to the message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'podpost-file-'))
  const file = join(dir, 'note.bin')
  writeFileSync(file, Buffer.alloc(600 * 1024, 1))
  try {
    const { backend: lite, calls } = backend((call) => {
      if (call.url.endsWith('/commit')) return { body: { id: 'att-1', name: 'note.bin' } }
      if (call.url.endsWith('/api/messages')) return { body: { ok: true, id: JSON.parse(call.body).id } }
      return { body: { ok: true } }
    })
    const result = await lite.send({ to: 'chen', kind: 'info', title: 'T', content: 'C', tags: [], files: [file] })
    assert.ok(result.messageId)
    const parts = calls.filter(call => call.url.includes('/parts/'))
    assert.deepEqual(parts.map(call => new URL(call.url).pathname.split('/').pop()), ['0', '1'])
    assert.equal(parts[0].body.length, 512 * 1024)
    assert.equal(parts[1].body.length, 600 * 1024 - 512 * 1024)
    const commit = calls.find(call => call.url.endsWith('/commit'))
    assert.deepEqual(JSON.parse(commit.body), { uploadId: commit.body && JSON.parse(commit.body).uploadId, name: 'note.bin', size: 600 * 1024, mime: 'application/octet-stream' })
    const message = calls.find(call => call.url.endsWith('/api/messages'))
    assert.deepEqual(JSON.parse(message.body).files, [{ id: 'att-1' }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('send and reply derive deterministic UUIDv5 ids when idempotencyKey is supplied and include client version header', async () => {
  const { backend: lite, calls } = backend((call) => {
    if (call.url.endsWith('/api/messages')) return { body: { ok: true, id: JSON.parse(call.body).id } }
    return { body: { ok: true } }
  })
  const first = await lite.send({ to: 'chen', kind: 'info', title: 'T', content: 'C', tags: [], idempotencyKey: 'retry-key-1' })
  const second = await lite.send({ to: 'chen', kind: 'info', title: 'T', content: 'C', tags: [], idempotencyKey: 'retry-key-1' })
  assert.equal(first.messageId, second.messageId)
  assert.match(first.messageId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.ok(calls[0].headers['x-podpost-client-version'], 'expected X-Podpost-Client-Version header')
})
