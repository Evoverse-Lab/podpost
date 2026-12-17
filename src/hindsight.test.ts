import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DeskState } from './panel/state/core'
import type { JsonValue } from 'orca'
import { mockHost, mountWorker } from 'orca/testing'
import { HindsightClient, type RetainItem } from './hindsight'
import { start, type ContextDesk } from './worker'

const createPodpost = createRequire(import.meta.url)('../agent/test/support/lite-server.js').startLite
const bank = 'Case / study'
const prefix = '/knowledge'
const body = '# Report\n\n' + 'Original document text. '.repeat(880)
const first = { id: 'doc/one', content: 'Indexed summary', original_text: body, document_metadata: { title: 'From metadata', version: 2 },
  tags: ['review', 'release'], created_at: '2026-01-02T17:00:00Z', updated_at: '2026-01-03T18:00:00Z', memory_unit_count: 9 }
const rows = [
  first,
  ...Array.from({length: 205}, (_, i) => ({
    id: 'doc-' + i, content: i === 0 ? '# Heading title\nBody' : 'Preview',
    tags: i % 5 === 0 ? ['review', 'release'] : ['other'],
    created_at: i === 0 ? '2026-01-01' : '2026-01-02'
  }))
]
const archiveCard = { kind: 'todo' as const, title: 'Archive test', content: 'Keep the complete card content.', tags: ['fixture'] }

async function readJson(request: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const bytes of request) chunks.push(bytes)
  return JSON.parse(Buffer.concat(chunks).toString())
}

function send(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function fixture() {
  const key = 'fixture-' + randomUUID()
  const settings = { authenticated: false, shape: 'banks', down: false, bankCalls: 0 }
  const retention = new Map<string, RetainItem>()
  const paths: string[] = []
  let lastRecall: unknown
  let hold: Promise<void> | undefined
  const entered = deferred()
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://localhost')
      paths.push(url.pathname)
      if (!url.pathname.startsWith(prefix + '/')) return send(res, {}, 404)
      const path = url.pathname.slice(prefix.length)
      if (settings.down) return send(res, { message: 'private diagnostic text' }, 503)
      if (path === '/health') return send(res, { status: 'ok' })
      if (settings.authenticated && req.headers.authorization !== 'Bearer ' + key) {
        return send(res, { detail: 'internal diagnostic must stay hidden' }, 401)
      }
      if (path === '/v1/default/banks') {
        settings.bankCalls++
        const list = [{ bank_id: bank, name: 'Reference', description: 'Fixture', count: rows.length }, { id: 'tmp', can_write: false }]
        return send(res, settings.shape === 'array' ? list : { [settings.shape]: list })
      }
      const [id, resource, doc] = path.slice('/v1/default/banks/'.length).split('/').map(decodeURIComponent)
      if (id !== bank) return send(res, {}, 404)
      if (resource === 'documents' && doc === undefined && req.method === 'GET') {
        const limit = Math.min(Number(url.searchParams.get('limit')), 100)
        const offset = Number(url.searchParams.get('offset'))
        return send(res, { items: rows.slice(offset, offset + limit), total: rows.length, limit, offset })
      }
      if (resource === 'documents' && req.method === 'GET') {
        if (hold) { entered.resolve(); await hold }
        const row = rows.find(item => item.id === doc)
        return send(res, row ?? {}, row ? 200 : 404)
      }
      if (resource === 'memories' && doc === 'recall' && req.method === 'POST') {
        lastRecall = await readJson(req)
        const output = [{ id: 'm2', document_id: first.id, text: 'Best hit' },
          { id: 'm3', document_id: first.id, text: 'Duplicate document' },
          { id: 'm4', text: 'Detached excerpt' },
          { id: 'm5', document_id: 'doc-0', text: 'Another result' }]
        return send(res, settings.shape === 'items' ? { memories: output } : { results: output })
      }
      if (resource === 'memories' && !doc && req.method === 'POST') {
        const input = await readJson(req) as {items: RetainItem[]; async: boolean}
        if (input.async !== false || input.items.length !== 1) return send(res, {}, 400)
        for (const item of input.items) retention.set(item.document_id, item)
        return send(res, { success: true, async: false })
      }
      send(res, {}, 404)
    } catch { if (!res.destroyed) send(res, {}, 500) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + prefix,
    key, settings, retention, paths, get lastRecall() { return lastRecall },
    delayDocument(until: Promise<void>) { hold = until; return entered.promise },
    async close() {
      if (!server.listening) return
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    }
  }
}

async function desktop(seed = mockHost()) {
  const root = await mkdtemp(join(tmpdir(), 'podpost-hindsight-worker-'))
  let desk: ContextDesk
  const worker = await mountWorker({
    default: api => {
      desk = start(api, { accountHome: root, orcaSpawn: async () => ({ code: 1, stdout: '{}', timedOut: false }) })
    },
    deactivate: () => desk.dispose()
  }, { host: seed })
  return { worker, host: seed, async close() { await worker.deactivate(); await rm(root, { recursive: true, force: true }) } }
}

test('Hindsight REST probes all bank envelopes, preserves ranked links, and browses accessible documents', async () => {
  const service = await fixture()
  const app = await desktop()
  const { worker } = app
  try {
    await assert.rejects(worker.request('kb.banks'), /配置 Hindsight/)
    assert.deepEqual(service.paths, [])
    for (const shape of ['array', 'banks', 'items']) {
      service.settings.shape = shape
      assert.deepEqual(await worker.request('hindsight.test', { url: service.url }), { ok: true, bankCount: 2 })
      assert.equal((await worker.request('hindsight.get')).configured, false)
    }
    const configured = await worker.request('hindsight.configure', { url: service.url + '/' })
    assert.equal(configured.hindsight.url, service.url)
    assert.equal(configured.hindsight.connected, true)
    assert.equal(configured.capabilities.knowledge, true)
    assert.equal(configured.capabilities.archives, true)
    assert.deepEqual((await worker.request('kb.banks')).banks, [
      { id: bank, name: 'Reference', description: 'Fixture', count: rows.length },
      { id: 'tmp', name: 'tmp', canWrite: false }
    ])
    await assert.rejects(worker.request('kb.page', { limit: 2 }), /请选择/)
    const list = await worker.request('kb.page', { bank, offset: 0, limit: 2 })
    assert.deepEqual(list.items.map(item => item.title), ['From metadata', 'Heading title'])
    assert.equal(list.total, rows.length)
    assert.equal(list.hasMore, true)
    assert.equal(list.items[0].snippet, 'Indexed summary')
    assert.equal(list.items[0].content, undefined)
    const tail = await worker.request('kb.page', { bank, offset: rows.length - 1, limit: 2 })
    assert.equal(tail.items.length, 1)
    assert.equal(tail.hasMore, false)
    const filter = { bank, limit: 20, tags: ['review', 'release'], start: '2026-01-02', end: '2026-01-02' }
    const expected = rows.filter(obj => obj.tags.includes('review') && obj.created_at !== '2026-01-01').map(obj => obj.id)
    const pages = []
    for (let offset = 0; offset <= expected.length; offset += 20) {
      const page = await worker.request('kb.page', { ...filter, offset })
      pages.push(...page.items.map(item => item.id))
      assert.equal(page.hasMore, offset + 20 < expected.length)
      assert.equal(page.total, page.hasMore ? null : expected.length)
    }
    assert.deepEqual(pages, expected)
    const full = (await worker.request('kb.get', { bank, id: first.id })).memory!
    assert.equal(full.content, body)
    assert.deepEqual(full.documentMetadata, first.document_metadata)
    assert.deepEqual(full.tags, first.tags)
    assert.equal(full.at, Date.parse(first.created_at))
    assert.equal(full.updatedAt, Date.parse(first.updated_at))
    assert.equal(full.memoryUnitCount, 9)
    assert.equal((await worker.request('kb.get', { bank, id: 'missing' })).memory, null)
    for (const shape of ['items', 'banks']) {
      service.settings.shape = shape
      const search = await worker.request('kb.search', { bank, query: 'rank these' })
      assert.deepEqual(search.items.map(item => [item.id, item.snippet]),
        [[first.id, 'Best hit'], ['m4', 'Detached excerpt'], ['doc-0', 'Another result']])
      assert.equal(search.items[1].hasDocument, false)
      assert.equal(search.items[0].hasDocument, undefined)
    }
    await new HindsightClient(service.url).recall(bank, { query: 'budget test', budget: 'mid', max_tokens: 777 })
    assert.deepEqual(service.lastRecall, { query: 'budget test', budget: 'mid', max_tokens: 777 })
  } finally { await app.close(); await service.close() }
})

test('Hindsight authentication is scoped to one endpoint, and disconnect clears keys and aborts stale reads', async () => {
  const service = await fixture()
  const other = await fixture()
  const app = await desktop()
  const { worker, host } = app
  try {
    service.settings.authenticated = true
    const denied = await worker.request('hindsight.test', { url: service.url, apiKey: 'wrong' })
    assert.equal(denied.ok, false)
    assert.match(denied.error ?? '', /API Key/)
    assert(!JSON.stringify(denied).includes('internal diagnostic'))
    const saved = await worker.request('hindsight.configure', { url: service.url, apiKey: service.key })
    assert.equal(saved.hindsight.hasApiKey, true)
    assert.equal(saved.hindsight.bankCount, 2)
    assert(!JSON.stringify(saved).includes(service.key) && !JSON.stringify(host.data().storage).includes(service.key))
    assert(Object.values(host.data().secrets).includes(service.key))
    assert.equal((await worker.request('hindsight.test', { url: service.url + '/', useSavedApiKey: true })).ok, true)
    assert.equal((await worker.request('hindsight.test', { url: other.url, useSavedApiKey: true })).ok, false)
    assert.deepEqual(other.paths, [])
    await worker.request('hindsight.configure', { url: service.url, keepSavedApiKey: true })
    service.settings.down = true
    await assert.rejects(worker.request('kb.banks'), /暂不可用/)
    assert.equal((await worker.request('hindsight.get')).connected, false)
    assert.equal((await worker.request('session.get')).capabilities.knowledge, true)
    service.settings.down = false
    const gate = deferred()
    const entered = service.delayDocument(gate.promise)
    const pending = assert.rejects(worker.request('kb.get', { bank, id: first.id }), /配置已变更/)
    await entered
    const ended = await worker.request('hindsight.disconnect')
    gate.resolve()
    await pending
    assert.equal(ended.hindsight.url, null)
    assert.equal(ended.capabilities.knowledge, false)
    assert.equal(ended.capabilities.archives, false)
    assert(!Object.values(host.data().secrets).includes(service.key))
    assert(!JSON.stringify(host.data().storage).includes(service.url))
    const oldCalls = service.settings.bankCalls
    await assert.rejects(worker.request('kb.banks'), /配置 Hindsight/)
    assert.equal(service.settings.bankCalls, oldCalls)
    await other.close()
    assert.match((await worker.request('hindsight.test', { url: other.url })).error ?? '', /无法连接/)
  } finally { await app.close(); await service.close(); await other.close() }
})


test('explicit DM card, room card and whole-thread archives retain in Hindsight and logout clears the integration', async () => {
  const service = await fixture()
  const podpost = await createPodpost(['alice', 'bob'])
  const host = mockHost({ storage: { username: 'alice', 'session.backend': { backend: 'lite', serverUrl: podpost.url } },
    secrets: { podpost_token: podpost.users.alice } })
  const app = await desktop(host)
  const { worker } = app
  try {
    service.settings.authenticated = true
    await worker.request('hindsight.configure', { url: service.url, apiKey: service.key })
    const id = randomUUID()
    await podpost.ok('/api/messages', podpost.users.bob, { id, to: 'alice', card: archiveCard })
    await worker.request('chat.recall')
    const panel = new DeskState({
      request: (name, input) => worker.request(name, input as JsonValue),
      on: () => ({ dispose() {} })
    }, () => {})
    const session = await worker.request('session.get')
    panel.s.capabilities = session.capabilities
    panel.s.backend = session.backend
    const archives = panel.rooms.archives
    const archive = async (target: Parameters<typeof archives.open>[0]) => {
      await archives.open(target)
      const form = archives.get(target)!
      form.bank = bank
      await archives.submit(form)
      assert.equal(form.phase, 'saved', form.feedback)
    }
    await archive({ peer: 'bob', cardId: id })
    assert.equal(service.retention.get('podpost:dm:card:' + id)?.metadata.cardId, id)

    const roomId = randomUUID(), cardId = randomUUID()
    await worker.request('rooms.create', { roomId, roomType: 'thread', usernames: ['bob'],
      rootCard: { id: cardId, card: archiveCard } })
    const reply = 'The entire thread keeps this reply.'
    await worker.request('rooms.send', { roomId, id: randomUUID(), text: reply })
    await archive({ roomId, cardId })
    await archive({ roomId })
    await archive({ roomId })
    const card = service.retention.get('podpost:room:' + roomId + ':card:' + cardId)
    const thread = service.retention.get('podpost:room:' + roomId + ':thread')
    assert(card?.content.includes(archiveCard.content))
    assert(thread?.content.includes(archiveCard.content) && thread.content.includes(reply))
    assert.equal(service.retention.size, 3)
    assert.equal((await worker.request('rooms.get', { roomId })).room.rootCardStatus, 'open')
    await worker.request('session.logout')
    const ended = await worker.request('session.get')
    assert.equal(ended.hindsight.configured, false)
    assert.equal(ended.capabilities.knowledge, false)
    assert.equal(ended.capabilities.archives, false)
    assert(!Object.values(host.data().secrets).includes(service.key))
    assert(!JSON.stringify(host.data().storage).includes(service.url))
  } finally { await app.close(); await podpost.close(); await service.close() }
})
