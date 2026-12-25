// Systemic resilience regression suite (T1-T7) with real 256 KiB Orca storage limit fault injection.
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { CACHE_KEY_BUDGET, ORCA_KEY_LIMIT_BYTES, utf8JsonBytes } from './bounded-storage'
import { CARD_STATUS_KEY } from './card-status'
import { draftDeliveryId, handoffDeliveryId, isUuid, roomBotReplyId, taskResultId } from './idempotency'
import { CHAT_CACHE_KEY, CHAT_META_KEY, InboxStore } from './inbox'
import { defaultFetch, LiteClient, ServerStream } from './lite-client'
import { MAX_DELIVERY_ATTEMPTS, OrcaBridge, OrcaCli, type SpawnResult } from './orca-bridge'
import { OUTBOX_INDEX_KEY, outboxItemKey, OutboxService } from './outbox'
import type { ChatMessage, OrcaHandoff, Room, RoomMessage } from './protocol'
import { RoomStore } from './rooms'
import {
  HANDOFFS_ACTIVE_KEY,
  HANDOFFS_RECENT_KEY,
  LEGACY_CARD_STATUS_KEY,
  LEGACY_CHAT_KEY,
  LEGACY_HANDOFFS_KEY,
  LEGACY_WORK_KEY,
  migrateAccountStorage,
  STORAGE_SCHEMA_VERSION,
  STORAGE_SCHEMA_VERSION_KEY
} from './storage-migration'
import { SyncCoordinator } from './sync-coordinator'
import { evaluateVersionPolicy } from './version-policy'
import { WORK_KEY } from './work-store'
import { start, type ContextDesk, type WorkerOptions } from './worker'

const requireModule = createRequire(import.meta.url)
const loadServer = (file: string) => requireModule('../server/' + file)

/** Wraps an OrcaWorkerApi so `storage.set` enforces Orca's real 256 KiB `too_large` contract
 *  and optionally injects failures on matching keys. */
function withStorageFaults(
  api: OrcaWorkerApi,
  options: {
    maxKeyBytes?: number
    failSet?: (key: string, value: JsonValue) => Error | null
  } = {}
): OrcaWorkerApi {
  const maxBytes = options.maxKeyBytes ?? ORCA_KEY_LIMIT_BYTES
  return {
    ...api,
    storage: {
      ...api.storage,
      set: async (key: string, value: JsonValue) => {
        const injected = options.failSet?.(key, value)
        if (injected) throw injected
        const bytes = utf8JsonBytes(value)
        if (bytes > maxBytes) {
          const err = new Error(`too_large: storage key "${key}" is ${bytes} bytes (limit ${maxBytes})`)
          ;(err as { code?: string }).code = 'too_large'
          throw err
        }
        return api.storage.set(key, value)
      }
    }
  }
}

function memoryStorage(options: { seed?: Record<string, unknown>; maxKeyBytes?: number; failSet?: (key: string) => Error | null } = {}) {
  const data = new Map<string, JsonValue>(Object.entries(options.seed ?? {}) as [string, JsonValue][])
  const maxBytes = options.maxKeyBytes ?? ORCA_KEY_LIMIT_BYTES
  const storage: OrcaWorkerApi['storage'] = {
    get: async (key: string) => (data.has(key) ? structuredClone(data.get(key)!) : null),
    set: async (key: string, value: JsonValue) => {
      const injected = options.failSet?.(key)
      if (injected) throw injected
      const bytes = utf8JsonBytes(value)
      if (bytes > maxBytes) {
        const err = new Error(`too_large: ${key} (${bytes} B > ${maxBytes} B)`)
        ;(err as { code?: string }).code = 'too_large'
        throw err
      }
      data.set(key, structuredClone(value))
    },
    delete: async (key: string) => { data.delete(key) },
    keys: async () => [...data.keys()],
    onDidChange: () => ({ dispose: () => {} })
  }
  return { data, storage }
}

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}

async function startRealServer(options: Record<string, unknown> = {}) {
  const home = await mkdtemp(join(tmpdir(), 'podpost-resilience-srv-'))
  const { Store } = loadServer('store.js')
  const { Podpost } = loadServer('index.js')
  const app = new Podpost(new Store(home), options)
  const url = await listen(app.server)
  return {
    app,
    url,
    invite: () => app.accounts.invite(null),
    async close() {
      const done = once(app.server, 'close')
      app.close()
      app.server.closeAllConnections()
      await done
      await rm(home, { recursive: true, force: true })
    }
  }
}

async function eventually(check: () => unknown | Promise<unknown>, description: string, timeoutMs = 5_000) {
  const until = Date.now() + timeoutMs
  do {
    if (await check()) return
    await delay(20)
  } while (Date.now() < until)
  assert.fail(description)
}

async function startDesktop(
  host = mockHost(),
  options: WorkerOptions = {},
  wrapApi: (api: OrcaWorkerApi) => OrcaWorkerApi = api => withStorageFaults(api)
) {
  const home = await mkdtemp(join(tmpdir(), 'podpost-resilience-desk-'))
  const accountHome = join(home, '.podpost')
  let desk!: ContextDesk
  const worker = await mountWorker({
    default: api => {
      desk = start(wrapApi(api), {
        ...options,
        accountHome,
        orcaSpawn: async (_bin, args) => {
          const result = args[0] === 'status' ? { appRunning: true } : args[0] === 'agent' ? { agents: [] } : {}
          return { stdout: JSON.stringify({ ok: true, result }), code: 0, timedOut: false }
        }
      })
    },
    deactivate: () => desk.dispose()
  }, { host })
  return {
    worker,
    desk: () => desk,
    host,
    async close() {
      await worker.deactivate()
      await rm(home, { recursive: true, force: true })
    }
  }
}

function makeLargeCardMessage(index: number, bytes = 60 * 1024): ChatMessage {
  return {
    id: `card-${index}`,
    threadId: 'bob',
    from: 'bob',
    to: 'alice',
    type: 'card',
    card: { kind: 'todo', title: `Large Card ${index}`, content: 'A'.repeat(bytes), tags: ['big'] },
    at: 1_700_000_000_000 + index * 1000,
    read: false
  }
}

// ---------------------------------------------------------------------------
// T1: Continuous large cards in InboxStore & RoomStore under strict 256 KiB limit

test('T1: InboxStore and RoomStore handle 10x 64 KiB cards under strict 256 KiB limit without too_large', async () => {
  const { data, storage } = memoryStorage({ maxKeyBytes: ORCA_KEY_LIMIT_BYTES })
  const logs: string[] = []
  const fakeOrca = { storage, log: (m: string) => logs.push(m) } as unknown as OrcaWorkerApi
  const inbox = new InboxStore(fakeOrca)

  // Write 10 cards (~60 KiB each = ~600 KiB total > 256 KiB host limit).
  for (let i = 1; i <= 10; i++) {
    await inbox.merge([makeLargeCardMessage(i, 60 * 1024)], 'alice')
  }

  const persistedChat = data.get(CHAT_CACHE_KEY) as { messages: ChatMessage[] }
  assert.ok(persistedChat, 'chat:cache:v2 should be persisted')
  assert.ok(utf8JsonBytes(persistedChat) <= CACHE_KEY_BUDGET, 'chat:cache:v2 must stay <= 160 KiB')
  assert.equal(persistedChat.messages[0]?.id, 'card-10', 'newest card must be retained')

  // Single oversized 180 KiB card compacts to stub in Tier 2 cache without throwing.
  await inbox.merge([makeLargeCardMessage(11, 180 * 1024)], 'alice')
  const afterHuge = data.get(CHAT_CACHE_KEY) as { messages: ChatMessage[] }
  assert.ok(utf8JsonBytes(afterHuge) <= CACHE_KEY_BUDGET, 'single oversized card must compact below 160 KiB')
  assert.equal(afterHuge.messages[0]?.id, 'card-11')

  // RoomStore: 10 x 60 KiB cards under strict 256 KiB limit.
  const roomStore = new RoomStore(storage, 'alice', m => logs.push(m))
  const room: Room = {
    id: 'room-1', roomType: 'group', name: 'Big Room', createdBy: 'alice',
    createdAt: 1, updatedAt: 10, lastMessageAt: 10, lastSeq: 10, revision: 10,
    preview: 'Large', members: [], myReadSeq: 0, unreadCount: 0, hasUnreadMention: false, hasPendingCard: false
  }
  const roomMessages: RoomMessage[] = Array.from({ length: 10 }, (_, idx) => ({
    id: `rm-${idx + 1}`,
    roomId: 'room-1',
    seq: idx + 1,
    from: 'bob',
    senderKind: 'human',
    triggerDepth: 0,
    at: 1000 + idx,
    type: 'card',
    card: { kind: 'info', title: `Room Card ${idx + 1}`, content: 'B'.repeat(60 * 1024), tags: [], assignees: 'all' },
    cardState: { close: { status: 'open' }, statuses: [] }
  }))
  await roomStore.put({ room, through: 10, messages: roomMessages, cardMetaVersion: 1 })
  const roomKey = 'rooms-cache:alice:room-1'
  const persistedRoom = data.get(roomKey) as unknown as { messages: RoomMessage[] }
  assert.ok(persistedRoom, 'room cache should be persisted')
  assert.ok(utf8JsonBytes(persistedRoom) <= CACHE_KEY_BUDGET, 'room cache must stay <= 160 KiB')
  assert.equal(persistedRoom.messages.at(-1)?.id, 'rm-10', 'newest room message must be retained')
})

// ---------------------------------------------------------------------------
// T2: Tier 2 hot-cache write failure degrades cleanly without breaking SSE or Outbox

test('T2: Tier 2 hot-cache quota_exceeded degrades gracefully without interrupting SSE or Outbox sends', async () => {
  const srv = await startRealServer()
  const host = mockHost()
  let cacheFailures = 0
  const alice = await startDesktop(host, { syncThrottleMs: 100, outboxBaseBackoffMs: 20 }, api =>
    withStorageFaults(api, {
      failSet: key => {
        if (key.includes(CHAT_CACHE_KEY) || key.includes('rooms-cache:')) {
          cacheFailures += 1
          const err = new Error('quota_exceeded')
          ;(err as { code?: string }).code = 'quota_exceeded'
          return err
        }
        return null
      }
    })
  )
  const bob = await startDesktop()
  try {
    await alice.worker.request('session.register', { url: srv.url, inviteCode: srv.invite(), username: 'alice', password: 'password-fixture' })
    await bob.worker.request('session.register', { url: srv.url, inviteCode: srv.invite(), username: 'bob', password: 'password-fixture' })
    await eventually(async () => (await alice.worker.request('session.get')).ws === 'connected', 'alice SSE connected')
    await eventually(async () => (await bob.worker.request('session.get')).ws === 'connected', 'bob SSE connected')

    // Bob sends message -> Alice's Tier 2 cache write fails, yet message still renders in memory & SSE stays connected.
    const sent = await bob.worker.request('message.send', { to: 'alice', text: 'hello despite cache failure' })
    await eventually(async () => (await alice.worker.request('chat.list')).messages.some(m => m.id === sent.memoryId), 'alice received message in memory')
    assert.ok(cacheFailures > 0, 'Tier 2 cache write failures should have been injected')
    assert.equal((await alice.worker.request('session.get')).ws, 'connected', 'SSE must remain connected')

    // Alice can still send via independent Tier 1 Outbox despite Tier 2 cache being broken!
    const reply = await alice.worker.request('message.send', { to: 'bob', text: 'outbox works independently' })
    await eventually(async () => (await bob.worker.request('chat.list')).messages.some(m => m.id === reply.memoryId), 'bob received alice outbox message')
  } finally {
    await Promise.all([alice.close(), bob.close()])
    await srv.close()
  }
})

// ---------------------------------------------------------------------------
// T3: Critical state write failure rollback invariant (zero ghost 'sending' items)

test('T3: Outbox WAL write failure leaves zero ghost sending entries in memory and triggers zero HTTP sends', async () => {
  const { storage } = memoryStorage({
    failSet: key => (key.startsWith('outbox:item:') ? Object.assign(new Error('too_large'), { code: 'too_large' }) : null)
  })
  let deliverCalls = 0
  const outbox = new OutboxService({
    storage,
    me: () => 'alice',
    deliver: async () => { deliverCalls += 1 },
    classifyError: () => ({ retryable: true, message: 'err' }),
    onSent: async () => {},
    onChanged: () => {},
    log: () => {}
  })
  try {
    await assert.rejects(
      outbox.enqueue({ id: randomUUID(), owner: 'alice', to: 'bob', type: 'text', text: 'must not become ghost' }),
      /too_large/
    )
    assert.equal(outbox.listMessages('alice').length, 0, 'memory must contain zero ghost outbox entries')
    outbox.kick()
    await delay(30)
    assert.equal(deliverCalls, 0, 'kick() must make zero HTTP delivery attempts')
  } finally {
    outbox.dispose()
  }
})

// ---------------------------------------------------------------------------
// T4: OrcaBridge Handoff delivery failure, restart idempotency, and 5-retry fallback draft

test('T4: OrcaBridge uses deterministic UUIDv5 across failures/restart and stops polling after 5 failures with fallback draft', async () => {
  // Part A: deliver fails once (503), succeeds on retry, then store.put fails, then process restarts.
  // Server receives strictly 1 message because deterministic UUIDv5 is preserved!
  const srv = await startRealServer()
  try {
    const anon = new LiteClient(srv.url, null)
    await anon.register({ invite: srv.invite(), username: 'alice', password: 'password-fixture' })
    await anon.register({ invite: srv.invite(), username: 'bob', password: 'password-fixture' })
    const { token } = await anon.login({ username: 'alice', password: 'password-fixture' })
    const aliceClient = new LiteClient(srv.url, token, undefined, 'alice')

    let now = 1_700_000_000_000
    let failStorePut = false
    const { storage } = memoryStorage({
      seed: { 'orca-identity': 'term_id' },
      failSet: key => (failStorePut && key === HANDOFFS_ACTIVE_KEY ? new Error('too_large') : null)
    })

    const cliReplies: SpawnResult[] = []
    const spawn = async (_bin: string, args: string[]): Promise<SpawnResult> => {
      const plain = args.slice(0, -1)
      if (plain[0] === 'terminal' && plain[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [{ handle: 'term_id', connected: true }] } }), code: 0, timedOut: false }
      if (plain[0] === 'worktree' && plain[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ id: 'folder:h', hostId: 'local', workspaceKind: 'folder', displayName: 'Bots', path: '/bots' }] } }), code: 0, timedOut: false }
      if (plain[0] === 'worktree' && plain[1] === 'ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: 'folder:h', hostId: 'local', workspaceKind: 'folder', botHome: true, path: '/bots' }] } }), code: 0, timedOut: false }
      if (plain[0] === 'orchestration' && plain[1] === 'run-current') return { stdout: JSON.stringify({ ok: true, result: { runId: 'run_1', objective: 'Podpost 交接回信' } }), code: 0, timedOut: false }
      if (plain[0] === 'bot' && plain[1] === 'chats') return { stdout: JSON.stringify({ ok: true, result: { chats: [{ id: 'chat_home', title: 'Home', home: true }] } }), code: 0, timedOut: false }
      if (plain[0] === 'orchestration' && plain[1] === 'send') return { stdout: JSON.stringify({ ok: true, result: { messageId: 'msg_bot_1' } }), code: 0, timedOut: false }
      if (plain[0] === 'orchestration' && (plain[1] === 'check' || plain[1] === 'inbox')) {
        return cliReplies[0] ?? { stdout: JSON.stringify({ ok: true, result: { messages: [] } }), code: 0, timedOut: false }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), code: 0, timedOut: false }
    }

    let transient503 = true
    const deliveryIds: string[] = []
    const makeBridge = () => new OrcaBridge({
      cli: new OrcaCli(spawn, 'orca'),
      storage,
      now: () => now,
      log: () => {},
      me: () => 'alice',
      changed: () => {},
      systemLine: async () => {},
      markHandled: async () => {},
      deliveryBackoffMs: 1_000,
      deliver: async (_owner, handoff, _inc, deliveryId) => {
        assert.ok(deliveryId && isUuid(deliveryId), 'deliveryId must be a valid UUIDv5')
        deliveryIds.push(deliveryId)
        if (transient503) {
          transient503 = false
          throw new Error('503 Service Unavailable')
        }
        await aliceClient.sendMessage({
          id: deliveryId,
          to: handoff.threadId,
          card: { kind: 'info', title: `Re: ${handoff.cardTitle}`, content: handoff.result ?? '', tags: ['agent-result'] }
        })
      },
      probeOrca: async () => ({ ok: true })
    })

    const bridge1 = makeBridge()
    const created = await bridge1.handoffBot({
      bot: 'reviewer',
      host: { kind: 'local' },
      threadId: 'bob',
      autoSend: true,
      card: { kind: 'todo', title: 'Audit', content: 'Please audit', tags: [] }
    })
    const expectedId = handoffDeliveryId(created.id)
    cliReplies.push({
      stdout: JSON.stringify({ ok: true, result: { messages: [{ id: 'r1', type: 'reply', from: 'bot:reviewer', thread_id: 'msg_bot_1', body: 'Audit complete!' }] } }),
      code: 0,
      timedOut: false
    })

    // Poll 1: fails with 503 -> schedules backoff 1s
    await bridge1.poll()
    assert.equal(deliveryIds.length, 1)
    assert.equal(deliveryIds[0], expectedId)
    // Poll 2 immediately (before backoff expires): must NOT retry yet
    await bridge1.poll()
    assert.equal(deliveryIds.length, 1)

    // Advance clock past backoff; inject store.put failure right after deliver() succeeds!
    now += 2_000
    failStorePut = true
    await bridge1.poll()
    assert.equal(deliveryIds.length, 2)
    // Poll 3 in same process: in-memory `deliveredIds` guard blocks any repeat!
    now += 10_000
    await bridge1.poll()
    assert.equal(deliveryIds.length, 2, 'in-memory deliveredIds guard must block same-process repeat')

    // Simulate process restart with new OrcaBridge reading un-updated storage (still undelivered)
    failStorePut = false
    const bridge2 = makeBridge()
    await bridge2.poll()
    // Even though bridge2 re-delivered after crash, it used the EXACT same deterministic UUIDv5,
    // so the server deduplicated it to STRICTLY 1 stored message!
    assert.equal(deliveryIds.at(-1), expectedId)
    const serverMsgs = (await aliceClient.messages()).messages
    assert.equal(serverMsgs.length, 1, 'server must hold strictly 1 message despite 503 + storage failure + restart')
    bridge1.stop()
    bridge2.stop()

    // Part B: 5 consecutive failures -> stops polling and triggers fallback manual draft!
    const { storage: storage2 } = memoryStorage({ seed: { 'orca-identity': 'term_id' } })
    let failCount = 0
    const fallbackDrafts: { handoff: OrcaHandoff; reason: string }[] = []
    const bridge3 = new OrcaBridge({
      cli: new OrcaCli(spawn, 'orca'),
      storage: storage2,
      now: () => now,
      log: () => {},
      me: () => 'alice',
      changed: () => {},
      systemLine: async () => {},
      markHandled: async () => {},
      deliveryBackoffMs: 1_000,
      deliver: async () => {
        failCount += 1
        throw new Error('permanent peer error')
      },
      deliverFallbackDraft: async (_owner, handoff, reason) => {
        fallbackDrafts.push({ handoff, reason })
      },
      probeOrca: async () => ({ ok: true })
    })
    await bridge3.handoffBot({
      bot: 'reviewer',
      host: { kind: 'local' },
      threadId: 'bob',
      autoSend: true,
      card: { kind: 'todo', title: 'Will Fail', content: 'content', tags: [] }
    })
    for (let i = 0; i < MAX_DELIVERY_ATTEMPTS + 3; i++) {
      now += 600_000
      await bridge3.poll()
    }
    assert.equal(failCount, MAX_DELIVERY_ATTEMPTS, 'must stop after exactly 5 delivery attempts')
    assert.equal(fallbackDrafts.length, 1, 'must create exactly 1 fallback manual draft')
    assert.equal(bridge3.tracking, false, 'background polling must stop once delivery enters failed state')
    bridge3.stop()
  } finally {
    await srv.close()
  }
})

// ---------------------------------------------------------------------------
// T5: Deterministic UUIDv5 across all send entry points

test('T5: all deterministic idempotency helpers emit valid RFC 4122 UUIDv5 and deduplicate on real server', async () => {
  const ids = [
    handoffDeliveryId('oh_abc'),
    taskResultId('task_123'),
    draftDeliveryId('draft_456'),
    roomBotReplyId('room-1', 'trig-9')
  ]
  for (const id of ids) {
    assert.ok(isUuid(id), `expected UUID: ${id}`)
    assert.equal(id[14], '5', 'UUID version nibble must be 5')
  }
  assert.equal(handoffDeliveryId('oh_abc'), handoffDeliveryId('oh_abc'))
  assert.notEqual(handoffDeliveryId('oh_abc'), draftDeliveryId('oh_abc'))

  const srv = await startRealServer()
  const alice = await startDesktop()
  const bob = await startDesktop()
  try {
    await alice.worker.request('session.register', { url: srv.url, inviteCode: srv.invite(), username: 'alice', password: 'password-fixture' })
    await bob.worker.request('session.register', { url: srv.url, inviteCode: srv.invite(), username: 'bob', password: 'password-fixture' })
    await eventually(async () => (await alice.worker.request('session.get')).ws === 'connected', 'alice connected')
    await eventually(async () => (await bob.worker.request('session.get')).ws === 'connected', 'bob connected')

    // DM card with explicit id sent twice -> strictly 1 stored message on server.
    const cardId = draftDeliveryId('draft-repeat-1')
    const card = { kind: 'info' as const, title: 'Idempotent Card', content: 'Same body', tags: ['test'] }
    await alice.worker.request('card.send', { to: 'bob', card, id: cardId })
    await alice.worker.request('card.send', { to: 'bob', card, id: cardId })

    // DM text with explicit id sent twice -> strictly 1 stored message on server.
    const textId = randomUUID()
    await alice.worker.request('message.send', { to: 'bob', text: 'Idempotent text', id: textId })
    await alice.worker.request('message.send', { to: 'bob', text: 'Idempotent text', id: textId })

    await eventually(async () => {
      const msgs = (await bob.worker.request('chat.list')).messages
      return msgs.some(m => m.id === cardId) && msgs.some(m => m.id === textId)
    }, 'bob received both idempotent messages')
    const bobMsgs = (await bob.worker.request('chat.list')).messages
    assert.equal(bobMsgs.filter(m => m.id === cardId).length, 1)
    assert.equal(bobMsgs.filter(m => m.id === textId).length, 1)
  } finally {
    await Promise.all([alice.close(), bob.close()])
    await srv.close()
  }
})

// ---------------------------------------------------------------------------
// T6: ServerStream poison event isolation, exponential backoff on flapping, SyncCoordinator throttle

test('T6: ServerStream isolates poison onEvent errors without reconnecting and backs off exponentially on flapping', async () => {
  // Part A: Poison event throws in onEvent -> stream stays open (1 connection), lastId advances, SyncCoordinator coalesces.
  let connections = 0
  let savedCursor: string | null = null
  const errors: string[] = []
  let syncRuns = 0
  const sync = new SyncCoordinator({
    minIntervalMs: 500,
    log: () => {},
    run: async () => { syncRuns += 1 }
  })

  const poisonServer = createServer((_req, res) => {
    connections += 1
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-podpost-event-id': '0' })
    res.write('id: 1\nevent: new_message\ndata: {"poison":1}\n\n')
    res.write('id: 2\nevent: new_message\ndata: {"poison":2}\n\n')
    res.write('id: 3\nevent: new_message\ndata: {"poison":3}\n\n')
  })
  const poisonUrl = await listen(poisonServer)
  const poisonStream = new ServerStream(poisonUrl, 'tok', defaultFetch, {
    onEvent: event => { throw new Error(`boom-${event.id}`) },
    onEventError: event => {
      errors.push(event.id ?? '')
      sync.trigger('event_error')
    },
    saveCursor: async id => { savedCursor = id },
    onState: () => {},
    log: () => {}
  }, { initial: 20, max: 200, cursorFlushMs: 10 })

  try {
    poisonStream.connect()
    await eventually(() => poisonStream.lastId === '3' && savedCursor === '3', 'stream did not advance past poison events')
    await delay(80)
    assert.equal(connections, 1, 'poison event callbacks must NOT tear down the SSE socket')
    assert.deepEqual(errors, ['1', '2', '3'])
    assert.equal(syncRuns, 1, 'burst of event errors must coalesce into 1 throttled SyncCoordinator run')
  } finally {
    poisonStream.close()
    sync.dispose()
    const done = once(poisonServer, 'close')
    poisonServer.close()
    poisonServer.closeAllConnections()
    await done
  }

  // Part B: Flapping server immediately closes after HTTP 200 -> attempts must NOT reset to 0!
  const timestamps: number[] = []
  const flapServer = createServer((_req, res) => {
    timestamps.push(Date.now())
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-podpost-event-id': '1' })
    res.end()
  })
  const flapUrl = await listen(flapServer)
  const flapStream = new ServerStream(flapUrl, 'tok', defaultFetch, {
    onEvent: () => {},
    onState: () => {},
    log: () => {}
  }, { initial: 30, max: 400, healthyMs: 10_000 })

  try {
    flapStream.connect()
    await eventually(() => timestamps.length >= 4, 'flap stream did not reconnect 4 times')
    const gaps = [timestamps[1]! - timestamps[0]!, timestamps[2]! - timestamps[1]!, timestamps[3]! - timestamps[2]!]
    // Expected backoff sequence: 30ms, 60ms, 120ms (strictly increasing, NOT stuck at 30ms!).
    assert.ok(gaps[2]! >= 90, `third reconnect gap (${gaps[2]}ms) must reflect exponential backoff (expected >= 90ms, gaps=${gaps.join(',')})`)
    assert.ok(gaps[2]! > gaps[0]! * 2, `backoff must grow exponentially (gaps=${gaps.join(',')})`)
  } finally {
    flapStream.close()
    const done = once(flapServer, 'close')
    flapServer.close()
    flapServer.closeAllConnections()
    await done
  }
})

// ---------------------------------------------------------------------------
// T7: Legacy oversized storage self-healing migration

test('T7: migrateAccountStorage auto-heals bloated legacy keys under 256 KiB limit, collapses duplicate auto-returns, and preserves login', async () => {
  const duplicateCard = { kind: 'info' as const, title: 'Re: Build report', content: 'Done!', tags: ['agent-result', 're:src-1'] }
  const legacyChatMessages: ChatMessage[] = [
    // 3 duplicate unsent agent-result cards (simulating pre-fix burst residue)
    { id: 'dup-1', threadId: 'bob', from: 'alice', to: 'bob', type: 'card', card: duplicateCard, at: 1001, read: true, sendState: 'sending' },
    { id: 'dup-2', threadId: 'bob', from: 'alice', to: 'bob', type: 'card', card: duplicateCard, at: 1002, read: true, sendState: 'sending' },
    { id: 'dup-3', threadId: 'bob', from: 'alice', to: 'bob', type: 'card', card: duplicateCard, at: 1003, read: true, sendState: 'failed', sendError: 'err' },
    // 1 distinct user text message still pending
    { id: 'pending-text', threadId: 'bob', from: 'alice', to: 'bob', type: 'text', text: 'do not lose me', at: 1004, read: true, sendState: 'sending' },
    // 4 large synced cards (~200 KiB total)
    makeLargeCardMessage(1, 50 * 1024),
    makeLargeCardMessage(2, 50 * 1024),
    makeLargeCardMessage(3, 50 * 1024),
    makeLargeCardMessage(4, 50 * 1024)
  ]
  const legacyMarks: Record<string, { at: number }> = {}
  for (let i = 0; i < 800; i++) legacyMarks[JSON.stringify(['alice', `m-${i}`])] = { at: 1000 + i }
  const legacyNotified = Array.from({ length: 800 }, (_, i) => `notif-${i}`)

  const legacyHandoffs = [
    {
      owner: 'alice',
      handoff: {
        id: 'oh_active', threadId: 'bob', cardTitle: 'Open task',
        target: { kind: 'bot', bot: 'reviewer', host: { kind: 'local' } },
        ref: 'ref_1', state: 'working', autoSend: true, at: 2000, updatedAt: 2000
      }
    },
    ...Array.from({ length: 40 }, (_, i) => ({
      owner: 'alice',
      delivered: true,
      report: 'R'.repeat(4096),
      handoff: {
        id: `oh_done_${i}`, threadId: 'bob', cardTitle: `Done ${i}`,
        target: { kind: 'bot', bot: 'reviewer', host: { kind: 'local' } },
        ref: `ref_done_${i}`, state: 'done', result: 'X'.repeat(4096), autoSend: true, at: 100 + i, updatedAt: 100 + i
      }
    }))
  ]

  const legacyWork = {
    tasks: Array.from({ length: 60 }, (_, i) => ({
      workspaceId: 'w', agent: 'claude', prompt: 'P'.repeat(2000), threadId: 'bob',
      terminalId: `t-${i}`, state: 'done', at: 100 + i, owner: 'alice', resultHandled: true
    })),
    drafts: Array.from({ length: 40 }, (_, i) => ({
      id: `d-${i}`, version: 1, owner: 'alice', to: 'bob', agent: 'claude',
      request: 'R'.repeat(1000), terminalId: `t-${i}`, at: 100 + i,
      handled: { at: 200 + i },
      card: { kind: 'info', title: `Draft ${i}`, content: 'D'.repeat(3000), tags: [] }
    }))
  }

  const legacyCardStatus: Record<string, unknown> = {}
  for (let i = 0; i < 300; i++) {
    legacyCardStatus[`k-${i}`] = { to: 'bob', pending: i < 2, event: { cardId: `c-${i}`, by: 'alice', state: 'done', at: 1000 + i } }
  }

  const oversizedRoomCache = {
    room: { id: 'r1', roomType: 'group', name: 'R1', createdBy: 'alice', createdAt: 1, updatedAt: 1, lastMessageAt: 1, lastSeq: 4, revision: 1, preview: '', members: [], myReadSeq: 0, unreadCount: 0, hasUnreadMention: false, hasPendingCard: false },
    through: 4,
    messages: Array.from({ length: 4 }, (_, i) => ({
      id: `rm-${i}`, roomId: 'r1', seq: i + 1, from: 'bob', senderKind: 'human', triggerDepth: 0, at: 10 + i,
      type: 'card', card: { kind: 'info', title: `C${i}`, content: 'Z'.repeat(55 * 1024), tags: [], assignees: 'all' },
      cardState: { close: { status: 'open' }, statuses: [] }
    }))
  }

  const { data, storage } = memoryStorage({
    maxKeyBytes: ORCA_KEY_LIMIT_BYTES,
    seed: {
      username: 'alice',
      'session.backend': { backend: 'lite', serverUrl: 'http://127.0.0.1:8177' },
      [LEGACY_CHAT_KEY]: { messages: legacyChatMessages, unread: 4, marks: legacyMarks, notified: legacyNotified },
      [LEGACY_HANDOFFS_KEY]: legacyHandoffs,
      [LEGACY_WORK_KEY]: legacyWork,
      [LEGACY_CARD_STATUS_KEY]: legacyCardStatus,
      'rooms-cache:alice:r1': oversizedRoomCache,
      'rooms-cache:alice:corrupt': 'not-an-object'
    }
  })

  const logs: string[] = []
  const first = await migrateAccountStorage(storage, m => logs.push(m))
  assert.equal(first.migrated, true)
  assert.equal(first.duplicatesCollapsed, 2, '3 duplicate unsent agent-result cards must collapse to 1')
  assert.equal(first.outboxExtracted, 2, '1 deduplicated auto-result + 1 pending user text')
  assert.equal(first.handoffsActive, 1)
  assert.equal(first.handoffsRecent, 40)
  assert.equal(first.roomsTrimmed, 2, 'oversized room trimmed + corrupt room deleted')

  // Auth/global keys untouched
  assert.equal(data.get('username'), 'alice')
  assert.deepEqual(data.get('session.backend'), { backend: 'lite', serverUrl: 'http://127.0.0.1:8177' })

  // Legacy keys deleted
  assert.equal(data.has(LEGACY_CHAT_KEY), false)
  assert.equal(data.has(LEGACY_HANDOFFS_KEY), false)
  assert.equal(data.has(LEGACY_WORK_KEY), false)
  assert.equal(data.has(LEGACY_CARD_STATUS_KEY), false)
  assert.equal(data.has('rooms-cache:alice:corrupt'), false)

  // New v2 keys exist and stay well within budgets
  assert.equal(data.get(STORAGE_SCHEMA_VERSION_KEY), STORAGE_SCHEMA_VERSION)
  const outboxIds = data.get(OUTBOX_INDEX_KEY) as string[]
  assert.deepEqual(outboxIds.sort(), ['dup-1', 'pending-text'])
  assert.ok(data.has(outboxItemKey('dup-1')))
  assert.ok(data.has(outboxItemKey('pending-text')))
  assert.ok(utf8JsonBytes(data.get(CHAT_CACHE_KEY)) <= CACHE_KEY_BUDGET)
  assert.ok(utf8JsonBytes(data.get(CHAT_META_KEY)) <= 32 * 1024)
  assert.ok(utf8JsonBytes(data.get(HANDOFFS_ACTIVE_KEY)) <= 64 * 1024)
  assert.ok(utf8JsonBytes(data.get(HANDOFFS_RECENT_KEY)) <= 32 * 1024)
  assert.ok(utf8JsonBytes(data.get(WORK_KEY)) <= 96 * 1024)
  assert.ok(utf8JsonBytes(data.get(CARD_STATUS_KEY)) <= 32 * 1024)
  assert.ok(utf8JsonBytes(data.get('rooms-cache:alice:r1')) <= CACHE_KEY_BUDGET)

  // Second run is a clean idempotent no-op
  const second = await migrateAccountStorage(storage, m => logs.push(m))
  assert.equal(second.migrated, false)
})

test('version policy evaluator distinguishes ok, recommended, and required upgrade states', () => {
  assert.equal(evaluateVersionPolicy('0.5.1', { recommendedVersion: '0.5.1' }).level, 'ok')
  assert.equal(evaluateVersionPolicy('0.5.0', { recommendedVersion: '0.5.1' }).level, 'recommended')
  assert.equal(evaluateVersionPolicy('0.5.0', { minVersion: '0.5.1', recommendedVersion: '0.5.2' }).level, 'required')
  assert.equal(evaluateVersionPolicy('0.5.1', { minVersion: '0.5.1', recommendedVersion: '0.5.2' }).level, 'recommended')
})

test('T8d: end-to-end client/server upgrade policy (0.5.1 native banner policy, 0.5.0 visible card, 426 terminal stop)', async () => {
  const softSrv = await startRealServer({
    versionPolicy: { recommendedVersion: '0.5.1', downloadUrl: 'https://example.com/releases' }
  })
  const hardSrv = await startRealServer({
    versionPolicy: { minVersion: '0.5.1', recommendedVersion: '0.5.1', downloadUrl: 'https://example.com/releases' }
  })
  const newClient = await startDesktop(mockHost(), { clientVersion: '0.5.1', syncThrottleMs: 50, outboxBaseBackoffMs: 20 })
  const oldClient = await startDesktop(mockHost(), { clientVersion: '0.5.0', syncThrottleMs: 50, outboxBaseBackoffMs: 20 })
  const blockedClient = await startDesktop(mockHost(), { clientVersion: '0.5.0', syncThrottleMs: 50, outboxBaseBackoffMs: 20 })
  try {
    // Soft mode: 0.5.1 receives structured clientVersionPolicy, no synthetic upgrade card.
    await newClient.worker.request('session.register', { url: softSrv.url, inviteCode: softSrv.invite(), username: 'alice', password: 'password-fixture' })
    await eventually(async () => (await newClient.worker.request('session.get')).ws === 'connected', '0.5.1 connected')
    await eventually(async () => (await newClient.worker.request('session.get')).clientVersionPolicy?.recommendedVersion === '0.5.1', '0.5.1 received clientVersionPolicy')
    await delay(100)
    assert.equal((await newClient.worker.request('chat.list')).messages.some(m => m.from === 'podpost-system'), false)

    // Soft mode: 0.5.0 client receives visible podpost-system upgrade card inside chat.list!
    await oldClient.worker.request('session.register', { url: softSrv.url, inviteCode: softSrv.invite(), username: 'bob', password: 'password-fixture' })
    await eventually(
      async () => (await oldClient.worker.request('chat.list')).messages.some(m => m.from === 'podpost-system' && m.card?.tags.includes('upgrade')),
      '0.5.0 client did not receive visible upgrade card'
    )

    // Hard mode: 0.5.0 sending gets 426 -> Outbox marks failed immediately (no retry storm) & sets upgradeRequiredMessage!
    await blockedClient.worker.request('session.register', { url: hardSrv.url, inviteCode: hardSrv.invite(), username: 'carol', password: 'password-fixture' })
    const peerAnon = new LiteClient(hardSrv.url, null)
    await peerAnon.register({ invite: hardSrv.invite(), username: 'dave', password: 'password-fixture' })
    await eventually(async () => (await blockedClient.worker.request('session.get')).ws === 'connected', 'blocked client connected')
    const sent = await blockedClient.worker.request('message.send', { to: 'dave', text: 'old client msg' })
    await eventually(async () => {
      const msg = (await blockedClient.worker.request('chat.list')).messages.find(m => m.id === sent.memoryId)
      return msg?.sendState === 'failed'
    }, '426 must immediately mark outbox item failed without retry storm')
    const state = await blockedClient.worker.request('session.get')
    assert.match(state.upgradeRequiredMessage ?? '', /0\.5\.1/)
  } finally {
    await Promise.all([newClient.close(), oldClient.close(), blockedClient.close()])
    await Promise.all([softSrv.close(), hardSrv.close()])
  }
})
