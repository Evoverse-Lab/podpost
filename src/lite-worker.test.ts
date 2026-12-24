import { strict as assert } from 'node:assert'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { hostError, mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { accountScope } from './backend'
import { InboxCheckpoint, InboxStore } from './inbox'
import { LiteClient, ServerStream, defaultFetch } from './lite-client'
import { start, type ContextDesk, type WorkerOptions } from './worker'
import { installer } from './mcp-installer'
import type { BotTriggerRecord } from './protocol'

const requireModule = createRequire(import.meta.url)
const serverRoot = process.env.PODPOST_TEST_SERVER
const loadServer = (file: string) => requireModule(serverRoot ? join(serverRoot, file) : '../server/' + file)
const password = 'fixture-password-only'
const card = { kind: 'todo' as const, title: 'Review the fixture', content: 'Please review this test card.', tags: [] }

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}

async function realLite() {
  const home = await mkdtemp(join(tmpdir(), 'podpost-lite-http-'))
  const { Store } = loadServer('store.js')
  const { Podpost } = loadServer('index.js')
  const app = new Podpost(new Store(home))
  const url = await listen(app.server)
  return {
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

async function desktop(host = mockHost(), options: WorkerOptions = {}, withApi = (api: OrcaWorkerApi) => api) {
  const home = await mkdtemp(join(tmpdir(), 'podpost-lite-worker-'))
  const accountHome = join(home, '.podpost')
  let desk: ContextDesk
  const worker = await mountWorker({
    default: api => {
      desk = start(withApi(api), { ...options, accountHome, orcaSpawn: async (_bin, args) => {
        const result = args[0] === 'status' ? { appRunning: true } : args[0] === 'agent' ? { agents: [] } : {}
        return { stdout: JSON.stringify({ ok: true, result }), code: 0, timedOut: false }
      } })
    },
    deactivate: () => desk.dispose()
  }, { host })
  return { worker, accountHome, home,
    token: () => {
      const token = host.data().secrets.podpost_token
      if (typeof token !== 'string') throw new Error('Test desktop has no verified credential')
      return token
    },
    async close() {
      await worker.deactivate()
      await rm(home, { recursive: true, force: true })
    }
  }
}

async function eventually(check: () => unknown | Promise<unknown>, description: string) {
  const until = Date.now() + 6_000
  do {
    if (await check()) return
    await delay(25)
  } while (Date.now() < until)
  assert.fail(description)
}

async function register(desk: Awaited<ReturnType<typeof desktop>>, server: Awaited<ReturnType<typeof realLite>>, username: string) {
  const result = await desk.worker.request('session.register', {
    url: server.url, inviteCode: server.invite(), username, password
  })
  assert.equal(result.username, username)
  await eventually(async () => (await desk.worker.request('session.get')).ws === 'connected', 'Lite SSE did not connect')
  return new LiteClient(server.url, desk.token(), undefined, username)
}

async function stage(desk: Awaited<ReturnType<typeof desktop>>, owner: string) {
  const bytes = Buffer.alloc(540_000, 51)
  const id = randomUUID()
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    await desk.worker.request('attachment.stage', { owner, id, part: offset / 32768, data: bytes.subarray(offset, offset + 32768).toString('base64') })
  }
  const hash = createHash('sha256').update(bytes).digest('hex')
  return { id, size: bytes.length, name: 'fixture.txt', mime: 'text/plain', hash }
}

test('Orca sends and checkpoints DM history beyond its per-value storage limit', async () => {
  const server = await realLite()
  const client = new LiteClient(server.url, null)
  await client.register({ invite: server.invite(), username: 'alice', password })
  await client.register({ invite: server.invite(), username: 'bob', password })
  const { token } = await client.login({ username: 'alice', password })
  const backend = { backend: 'lite' as const, serverUrl: server.url }
  const scope = accountScope(backend, 'alice')
  const legacyKey = 'account:' + scope + ':chat'
  const device = randomUUID()
  const messages = Array.from({ length: 4 }, (_, index) => ({
    id: randomUUID(), threadId: 'bob', from: 'bob', to: 'alice', type: 'text',
    text: '旧'.repeat(21_000), at: index + 1, read: true
  }))
  const legacy = { messages, unread: 0, marks: {}, notified: [] }
  const quota = 256 * 1024
  const text = '新'.repeat(4_000)
  assert(Buffer.byteLength(JSON.stringify(legacy)) < quota)
  assert(Buffer.byteLength(JSON.stringify(legacy)) + Buffer.byteLength(text) > quota)
  const host = mockHost({ storage: {
    username: 'alice', 'session.backend': backend, 'relay-device-id': device, [legacyKey]: legacy
  }, secrets: { podpost_token: token } })
  let storage: OrcaWorkerApi['storage']
  const desk = await desktop(host, { fileInbox: true }, api => {
    storage = { ...api.storage, set: async (key, value) => {
      if (Buffer.byteLength(JSON.stringify(value)) > quota) throw hostError('action_failed', 'value exceeds 262144 bytes')
      return api.storage.set(key, value)
    } }
    return { ...api, storage }
  })
  try {
    await eventually(async () => (await desk.worker.request('session.get')).ws === 'connected', 'Lite SSE did not connect')
    const id = randomUUID()
    await desk.worker.request('message.send', { to: 'bob', id, text })
    await eventually(async () => (await desk.worker.request('chat.list')).messages.some(
      message => message.id === id && message.sendState === 'sent'
    ), 'DM did not reach sent state')
    const recipient = await client.login({ username: 'bob', password })
    const recipientClient = new LiteClient(server.url, recipient.token)
    const received = (await recipientClient.messages()).messages.find(message => message.id === id)
    assert.equal(received?.text, text)
    assert.equal(received?.from, 'alice')
    assert.equal(received?.to, 'bob')
    const reopened = new InboxStore(storage!, new InboxCheckpoint(desk.accountHome, device, scope))
    await reopened.load()
    assert.equal(reopened.find(id)?.sendState, 'sent')
    assert.deepEqual(reopened.messages.filter(message => message.id !== id), messages)
    assert.deepEqual(host.data().storage[legacyKey], legacy)
  } finally {
    await desk.close()
    await server.close()
  }
})

test('desktop Lite logs in against SQLite, synchronizes DM cards and attachments, and isolates servers', async () => {
  const first = await realLite()
  const second = await realLite()
  const alice = await desktop()
  const bob = await desktop()
  try {
    const fresh = await alice.worker.request('session.get')
    assert.equal(fresh.backend, null)
    assert.equal(fresh.serverUrl, undefined)
    assert.equal(fresh.ws, 'disconnected')
    const health = await alice.worker.request('session.test', { url: first.url })
    assert.equal(health.capabilities?.inviteRegister, true)
    assert.equal((await alice.worker.request('session.get')).backend, null)
    const a = await register(alice, first, 'alice')
    const b = await register(bob, first, 'bob')
    assert.deepEqual((await alice.worker.request('peers.list')).peers, ['bob'])
    assert.equal((await alice.worker.request('session.get')).capabilities?.knowledge, false)
    await assert.rejects(alice.worker.request('kb.banks'), /Hindsight/)
    await assert.rejects(alice.worker.request('rooms.cardArchive', { roomId: randomUUID(), cardId: randomUUID(), bank: 'example' }), /Hindsight/)
    const profile = join(alice.accountHome, 'plugin-account', 'account.json')
    await assert.rejects(readFile(profile), { code: 'ENOENT' })

    const sent = await alice.worker.request('card.send', { to: 'bob', card })
    const id = sent.memoryId!
    await eventually(async () => (await bob.worker.request('chat.list')).messages.some(m => m.id === id), 'SSE card delivery missing')
    const lease = await b.claim(id, { agent: 'fixture', host: 'test-device' })
    assert(lease.claim.expiresAt > Date.now())
    await b.release(id, { agent: 'fixture', host: 'test-device' })
    await bob.worker.request('card.markHandled', { id, handled: true })
    assert((await b.messages()).messages.find(m => m.id === id)?.handled)
    await bob.worker.request('card.markHandled', { id, handled: false })
    assert.equal((await b.messages()).messages.find(m => m.id === id)?.handled, undefined)
    await bob.worker.request('chat.markRead', { threadId: 'alice', upTo: id })
    await eventually(async () => (await alice.worker.request('chat.list')).messages.find(m => m.id === id)?.peerRead, 'SSE read receipt missing')

    const file = await stage(alice, 'alice')
    const messageId = randomUUID()
    await alice.worker.request('message.send', { to: 'bob', text: 'with a file', id: messageId, files: [file] })
    await eventually(async () => (await bob.worker.request('chat.list')).messages.some(m => m.id === messageId), 'SSE attachment delivery missing')
    const stored = (await bob.worker.request('chat.list')).messages.find(m => m.id === messageId)!
    const attachment = stored.attachments![0]
    const metadata = await bob.worker.request('attachment.read', { messageId, id: attachment })
    assert('info' in metadata && metadata.info.hash === file.hash)
    const part = await bob.worker.request('attachment.read', { messageId, id: attachment, part: 1 })
    assert('data' in part && Buffer.from(part.data, 'base64').length === file.size - 512 * 1024)
    assert.equal((await a.messages()).messages.find(m => m.id === messageId)?.attachments?.[0], attachment)

    await register(alice, second, 'alice')
    assert.deepEqual((await alice.worker.request('chat.list')).messages, [])
    assert.deepEqual((await alice.worker.request('peers.list')).peers, [])
    await alice.worker.request('session.login', { url: first.url, username: 'alice', password })
    await eventually(async () => (await alice.worker.request('chat.list')).messages.some(m => m.id === messageId), 'first instance history was not restored')
  } finally {
    await Promise.all([alice.close(), bob.close()])
    await Promise.all([first.close(), second.close()])
  }
})

test('reconnects SSE with the processed cursor and handles CRLF split across chunks', async () => {
  const seen: string[] = []
  const headers: (string | undefined)[] = []
  let checkpoint: string | null = null
  const server = createServer((request, response) => {
    headers.push(request.headers['last-event-id'] as string | undefined)
    response.writeHead(200, { 'content-type': 'text/event-stream', 'x-podpost-event-id': '4' })
    if (headers.length === 1) {
      response.write('id: 5\r\nevent: room_message\r\ndata: {}\r')
      setTimeout(() => response.end('\n\r\n'), 10)
    } else {
      response.write('id: 5\nevent: room_message\ndata: {}\n\nid: 6\nevent: room_updated\ndata: {}\n\n')
    }
  })
  const stream = new ServerStream(await listen(server), 'fixture-auth', defaultFetch, {
    onEvent: event => { seen.push(event.event) },
    saveCursor: async id => { checkpoint = id },
    onState: () => {}, log: () => {}
  }, { initial: 10, max: 40 })
  try {
    stream.connect()
    await eventually(() => checkpoint === '6', 'did not replay through sequence 6')
    assert.deepEqual(seen, ['room_message', 'room_updated'])
    assert.deepEqual(headers, [undefined, '5'])
  } finally {
    stream.close()
    const done = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await done
  }
})

test('desktop Lite room integration and preferences against a room-capable server', async t => {
  const server = await realLite()
  const alice = await desktop()
  const bob = await desktop()
  try {
    if (!(await new LiteClient(server.url, null).health()).capabilities?.rooms) {
      t.skip('Lite API 1 checkout. Use PODPOST_TEST_SERVER to run against the room server during parallel development.')
      return
    }
    const a = await register(alice, server, 'alice')
    const b = await register(bob, server, 'bob')
    const roomId = randomUUID()
    const beta = { botName: 'reviewer', host: { kind: 'remote' as const, environment: 'fixture-remote' }, agent: 'fixture', autoTrigger: false }
    const { room } = await alice.worker.request('rooms.create', { roomId, roomType: 'group', name: 'Fixture group', usernames: ['bob'], bots: [beta] })
    const bot = room.members.find(m => m.kind === 'bot')!
    assert(bot.kind === 'bot')
    await a.reportPresence('fixture-device', [{ name: beta.botName, agent: beta.agent, hostKey: 'remote:fixture-remote:reviewer' }])
    assert.deepEqual((await bob.worker.request('rooms.presence', { roomId })).online.alice.bots, ['remote:fixture-remote:reviewer'])

    const { message } = await bob.worker.request('rooms.sendCard', { roomId, id: randomUUID(), card, mentions: [
      { kind: 'bot', id: bot.id, owner: 'alice', botName: beta.botName }
    ] })
    const triggers = await alice.worker.request('rooms.botTriggers', { roomId })
    const triggerId = triggers.triggers[0].id
    assert.equal(triggers.triggers[0].status, 'pending_approval')
    await alice.worker.request('rooms.botApprove', { roomId, triggerId })
    const deviceId = 'fixture-device'
    const lease = await a.room<{granted:boolean;trigger:BotTriggerRecord;leaseToken:string;replyId:string}>({
      action: 'bot_trigger_claim', roomId, triggerId, deviceId, attemptId: 'fixture-attempt'
    })
    assert(lease.granted)
    const credentials = { roomId, triggerId, deviceId, leaseToken: lease.leaseToken }
    const began = await a.room<{started:boolean}>({ action: 'bot_trigger_start', ...credentials })
    assert(began.started)
    await a.room({ action: 'bot_trigger_renew', ...credentials })
    const reply = { action: 'message_send', ...credentials, id: lease.replyId, type: 'text', text: 'Fixture reply',
      senderKind: 'bot', senderBotId: bot.id, replyTo: message.id }
    await a.room(reply)
    await a.room({ action: 'bot_trigger_finish', ...credentials, status: 'done', replyMessageId: lease.replyId })
    const retry = await a.room<{message:{id:string}}>(reply)
    assert.equal(retry.message.id, lease.replyId)
    assert.equal((await bob.worker.request('rooms.messages', { roomId })).messages.length, 2)
    await alice.worker.request('rooms.cardMarkHandled', { roomId, cardId: message.id, handled: true })
    await bob.worker.request('rooms.cardClose', { roomId, cardId: message.id })
    await bob.worker.request('rooms.cardReopen', { roomId, cardId: message.id })

    const file = await stage(alice, 'alice')
    const threadId = randomUUID()
    const rootId = randomUUID()
    const thread = await alice.worker.request('rooms.create', { roomId: threadId, roomType: 'thread', usernames: ['bob'], rootCard: {
      id: rootId, card, files: [file]
    } })
    assert.equal(thread.room.rootCardId, rootId)
    const root = (await bob.worker.request('rooms.messages', { roomId: threadId })).messages[0]
    assert.equal(root.seq, 1)
    assert.equal(root.id, rootId)
    const attachment = root.attachments![0]
    const read = await bob.worker.request('attachment.read', { messageId: rootId, id: attachment })
    assert('info' in read && read.info.hash === file.hash)
    await alice.worker.request('rooms.removeMember', { roomId: threadId, username: 'bob' })
    await assert.rejects(b.attachmentPart(attachment, 0), /附件不可用/)

    await alice.worker.request('conversations.hide', { key: 'dm:bob' })
    await eventually(async () => (await a.hidden()).entries['dm:bob']?.hidden, 'preference was not written to Lite')
    const sent = await alice.worker.request('message.send', { to: 'bob', text: 'Own send keeps preference' })
    await eventually(async () => (await a.messages()).messages.some(message => message.id === sent.memoryId), 'own message was not delivered')
    assert((await a.hidden()).entries['dm:bob']?.hidden)
    assert((await alice.worker.request('conversations.hidden')).hidden['dm:bob'])
    const sibling = await desktop()
    try {
      await sibling.worker.request('session.login', { url: server.url, username: 'alice', password })
      await eventually(async () => !!(await sibling.worker.request('conversations.hidden')).hidden['dm:bob'], 'sibling did not recover hidden preference')
      await b.sendMessage({ id: randomUUID(), to: 'alice', text: 'Wake conversation' })
      await eventually(async () => (await sibling.worker.request('conversations.hidden')).hidden['dm:bob'] === undefined, 'new DM did not restore hidden conversation')
    } finally { await sibling.close() }
  } finally {
    await Promise.all([alice.close(), bob.close()])
    await server.close()
  }
})

test('credential recovery keeps the secret private and reconnects through the saved Podpost URL', async () => {
  const server = await realLite()
  const anonymous = new LiteClient(server.url, null)
  await anonymous.register({ invite: server.invite(), username: 'alice', password })
  const { token } = await anonymous.login({ username: 'alice', password })
  let late: ((value: string) => void) | undefined
  let calls = 0
  const host = mockHost({ storage: { username: 'alice', 'session.backend': { backend: 'lite', serverUrl: server.url } },
    secrets: { podpost_token: token }, results: {
      'secrets.get': () => { throw hostError('not_permitted', 'Locked secret: ' + token) }
    } })
  const app = await desktop(host, { credentialReadTimeoutMs: 200, credentialRetryMs: 30_000 }, api => ({
    ...api, secrets: { ...api.secrets, get: key => {
      if (key === 'podpost_token' && ++calls === 2) return new Promise(resolve => { late = resolve })
      return api.secrets.get(key)
    } }
  }))
  try {
    const denied = await app.worker.request('session.get')
    assert.equal(denied.hasToken, null)
    assert.match(denied.tokenError ?? '', /登录凭据/)
    assert(!JSON.stringify([denied, app.worker.logs]).includes(token))

    const timedOut = await app.worker.request('session.reloadToken')
    assert.equal(timedOut.hasToken, null)
    assert.match(timedOut.tokenError ?? '', /超时/)

    host.respond('secrets.get', { value: token })
    const states = await Promise.all([app.worker.request('session.reloadToken'), app.worker.request('session.reloadToken')])
    assert.equal(calls, 3)
    for (const recovered of states) {
      assert.equal(recovered.hasToken, true)
      assert.equal(recovered.tokenError, undefined)
    }
    late?.('late-test-value')
    await eventually(async () => (await app.worker.request('session.get')).ws === 'connected', 'credential recovery did not connect')
    assert(app.worker.posts.some(post => post.event === 'session.changed'))
  } finally { late?.('late-test-value'); await app.close(); await server.close() }
})

test('the worker computes deterministic avatars without a network request', async () => {
  const app = await desktop()
  try {
    const first = await app.worker.request('avatar.get', { name: 'alice' })
    assert.match(first.dataUrl ?? '', /^data:image\/svg\+xml;base64,/)
    assert.deepEqual(await app.worker.request('avatar.get', { name: 'alice' }), first)
    assert.notDeepEqual(await app.worker.request('avatar.get', { name: 'bob' }), first)
    assert(!Buffer.from(first.dataUrl!.split(',')[1], 'base64').toString().includes('alice'))
  } finally { await app.close() }
})

test('desktop Lite credentials run all eleven tools from the standalone agent and installed MCP launcher', async () => {
  const { startLite } = requireModule('../agent/test/support/lite-server.js')
  const { start: client, exerciseRoomTools } = requireModule('../agent/test/support/room-mcp.js')
  const server = await startLite(['bob'])
  const desktopAlice = await desktop()
  try {
    await desktopAlice.worker.request('session.register', {
      url: server.url, inviteCode: server.app.accounts.invite(null), username: 'alice', password
    })
    const installed = installer.target(desktopAlice.accountHome)
    const preview = await desktopAlice.worker.request('mcp.localPreview', { mode: 'once' })
    await desktopAlice.worker.request('mcp.syncLocal', { consentId: preview.consentId })
    for (const entry of [requireModule.resolve('../agent/mcp.js'), installed.launcher]) {
      const mcp = client({
        PATH: process.env.PATH, HOME: desktopAlice.home, USERPROFILE: desktopAlice.home,
        SystemRoot: process.env.SystemRoot, PODPOST_AGENT: 'claude'
      }, entry)
      try {
        await exerciseRoomTools(server, mcp, card)
      } finally {
        await mcp.close()
      }
    }
  } finally {
    try { await desktopAlice.close() } finally { await server.close() }
  }
})
