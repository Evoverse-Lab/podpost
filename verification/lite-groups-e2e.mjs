// Run with Node 24. ORCA_TEST_REGISTER can point to an alternate Orca installation.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const exec = promisify(execFile)
const require = createRequire(import.meta.url)
const self = fileURLToPath(import.meta.url)
const repo = resolve(dirname(self), '..')
const users = ['alice', 'bob', 'carol', 'dave']
const password = 'e2e-' + randomBytes(24).toString('hex')
const fileLimit = 30_000_000
const stagePart = 32 * 1024
const networkPart = 512 * 1024
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const auth = token => ({ authorization: 'Bearer ' + token })
const loadWorker = () => Promise.all([import('orca/testing'), import('../src/worker.ts'),
  import('../src/backend.ts'), import('../src/lite-client.ts')])

const card = title => ({ kind: 'todo', title, content: '核对此次发布记录 ' + randomUUID(), tags: ['e2e'] })
const mention = b => ({ kind: 'bot', id: b.id, owner: b.owner, botName: b.botName })
const local = { kind: 'local', deviceId: '', hostName: '' }
const remote = { kind: 'remote', environment: 'room-e2e' }

async function until(label, read, timeout = 15_000) {
  const end = Date.now() + timeout
  do {
    const result = await read()
    if (result) return result
    await delay(30)
  } while (Date.now() < end)
  throw new Error('Timed out: ' + label)
}

// The test Bot is an isolated CLI subprocess. It reads the actual --body-file and replies
// into the sender's on-disk Run mailbox. The production OrcaBridge discovers it, sends,
// polls the Run and matches thread_id. No external model or desktop identity is involved.
function botCli(dir, args) {
  const flag = key => args[args.indexOf(key) + 1]
  const env = readJson(join(dir, 'identity.json'))
  const mailbox = join(dir, 'mail')
  const key = args.slice(0, 2).join(' ')
  let result
  if (args[0] === 'status') result = { connected: true }
  else if (key === 'environment list') result = { environments: [{ name: remote.environment }] }
  else if (key === 'bot list') result = { bots: (args.includes('--environment') ? env.remoteBots : env.localBots).map(name => ({ name, agent: 'codex' })) }
  else if (key === 'bot chats') result = { chats: [] }
  else if (key === 'agent installed') result = { agents: [] }
  else if (key === 'repo list') result = { repos: [] }
  else if (key === 'worktree ps' || key === 'worktree list') result = { worktrees: [{ id: 'folder:' + dir, path: dir, hostId: 'local', workspaceKind: 'folder' }] }
  else if (key === 'terminal create') result = { terminal: { handle: env.handle } }
  else if (key === 'terminal list') result = { terminals: [{ handle: env.handle, connected: true }] }
  else if (key === 'orchestration run-current' || key === 'orchestration run-create') result = { runId: env.run, objective: 'Podpost 交接回信' }
  else if (key === 'orchestration run-use') result = { runId: env.run }
  else if (key === 'orchestration check') result = { messages: [] }
  else if (key === 'orchestration inbox') {
    assert.equal(flag('--run'), env.run)
    result = { messages: readdirSync(mailbox).filter(n => n.endsWith('.json')).map(n => readJson(join(mailbox, n)).reply) }
  } else if (key === 'orchestration send') {
    const bot = flag('--to').replace(/^bot:/, '')
    assert.equal(flag('--from'), env.handle)
    assert.ok((args.includes('--on') ? env.remoteBots : env.localBots).includes(bot))
    const prompt = readFileSync(flag('--body-file'), 'utf8')
    const id = randomUUID()
    const reply = { id: randomUUID(), thread_id: id, type: 'reply', from: 'bot:' + bot,
      body: '@' + bot + ' 已核对 ' + digest(prompt) }
    writeFileSync(join(mailbox, id + '.tmp'), JSON.stringify({ prompt, bot, reply }))
    renameSync(join(mailbox, id + '.tmp'), join(mailbox, id + '.json'))
    result = { messageId: id }
  } else throw new Error('Unexpected CLI operation ' + key)
  console.log(JSON.stringify({ ok: true, result }))
}

class Children {
  items = []
  start(bin, args, env = process.env) {
    const child = spawn(bin, args, { cwd: repo, env, stdio: ['pipe', 'pipe', 'inherit'] })
    const closed = once(child, 'close')
    this.items.push({ child, closed })
    return { child, closed }
  }
  async port(bin, args, env) {
    const { child, closed } = this.start(bin, args, env)
    const [data] = await Promise.race([once(child.stdout, 'data'), closed.then(() => { throw new Error(bin + ' exited before listen') }),
      delay(10_000, null, { ref: false }).then(() => { throw new Error(bin + ' startup timed out') })])
    const port = Number(String(data).trim())
    assert.ok(port > 0 && port < 65536)
    return port
  }
  async close() {
    for (const { child } of this.items) if (child.exitCode === null && !child.signalCode) child.kill()
    await Promise.allSettled(this.items.map(item => item.closed))
  }
}

class StdioMcp {
  next = 0
  pending = new Map()
  constructor(children, env) {
    const { child, closed } = children.start(process.execPath, [join(repo, 'agent/mcp.js')], env)
    this.child = child
    createInterface({ input: child.stdout }).on('line', line => {
      const reply = JSON.parse(line)
      this.pending.get(reply.id)?.(reply)
    })
    closed.then(() => { for (const resolve of this.pending.values()) resolve({ error: 'stdio closed' }) })
  }
  async rpc(method, params) {
    const id = ++this.next
    const answer = new Promise(resolve => this.pending.set(id, resolve))
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    try {
      const reply = await Promise.race([answer, delay(12_000, null, { ref: false }).then(() => { throw new Error('stdio timeout ' + method) })])
      assert.ok(!reply.error, JSON.stringify(reply.error))
      return reply.result
    } finally { this.pending.delete(id) }
  }
  async init() {
    assert.ok((await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })).serverInfo)
    this.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  }
  async tool(name, args, expectedError = false) {
    const r = await this.rpc('tools/call', { name: 'podpost_' + name, arguments: args })
    assert.equal(!!r.isError, expectedError, r.content[0].text)
    return JSON.parse(r.content[0].text)
  }
}

async function serve(dir) {
  // Only the server's wall clock changes. The five Workers keep real timers.
  const realNow = Date.now
  Date.now = () => realNow() + Number(readFileSync(join(dir, 'clock'), 'utf8'))
  const { Store } = require('../server/store.js')
  const { Podpost } = require('../server/index.js')
  const store = new Store(dir)
  const app = new Podpost(store)
  const invitations = Object.fromEntries(users.map(user => [user, app.accounts.invite(null)]))
  writeFileSync(join(dir, 'invitations.json'), JSON.stringify(invitations), { mode: 0o600 })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  console.log(app.server.address().port)
  const stop = () => { app.close(); app.server.closeAllConnections() }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}

class Device {
  id = randomUUID()
  frames = []
  streamCursors = []
  claims = []

  constructor(lab, owner, name, localBots = [], remoteBots = []) {
    Object.assign(this, { lab, owner, name })
    this.home = join(lab.dir, name)
    this.accountHome = join(this.home, '.podpost')
    this.mail = join(this.home, 'mail')
    mkdirSync(this.mail, { recursive: true, mode: 0o700 })
    writeFileSync(join(this.home, 'identity.json'), JSON.stringify({
      localBots, remoteBots, handle: 'term_' + this.id, run: 'run_' + this.id
    }))
  }

  async start() {
    const [{ mockHost, mountWorker }, { start }, { accountScope }, { SseParser }] = await loadWorker()
    this.host ??= mockHost({ storage: { 'relay-device-id': this.id } })
    this.scope = accountScope({ backend: 'lite', serverUrl: this.lab.url }, this.owner)
    this.worker = await mountWorker({
      default: api => {
        this.desk = start(api, {
          accountHome: this.accountHome,
          liteFetchImpl: async (url, request) => {
            const claim = /\/api\/triggers\/([^/]+)\/claim$/.exec(url)
            if (claim) await this.lab.claimGate?.(this.id, claim[1])
            const response = await fetch(url, request)
            if (claim && response.ok) this.claims.push({ id: claim[1], granted: (await response.clone().json()).granted })
            if (!url.endsWith('/api/stream') || !response.ok || !response.body) return response
            this.streamCursors.push(request.headers['last-event-id'])
            const parser = new SseParser(), decoder = new TextDecoder(), frames = this.frames
            return {
              ok: response.ok, status: response.status, headers: response.headers,
              text: () => response.text(),
              body: (async function* () {
                for await (const bytes of response.body) {
                  for (const f of parser.push(decoder.decode(bytes, { stream: true }))) {
                    frames.push({ ...f, data: JSON.parse(f.data) })
                  }
                  yield bytes
                }
              })()
            }
          },
          orcaSpawn: async (_bin, args, timeout) => {
            const { stdout } = await exec(process.execPath, [self, '--bot-cli', this.home, ...args], { timeout })
            return { stdout, code: 0, timedOut: false }
          }
        })
      },
      deactivate: () => this.desk.dispose()
    }, { host: this.host })
    if ((await this.request('session.get')).backend === null) {
      await this.request('session.login', { url: this.lab.url, username: this.owner, password })
    }
    await until(this.name + ' SSE connected', () => this.desk.ws === 'connected')
    const preview = await this.request('mcp.localPreview', { mode: 'once' })
    await this.request('mcp.syncLocal', { consentId: preview.consentId })
    await until(this.name + ' Worker wrote private MCP profile', () => {
      const file = join(this.accountHome, 'plugin-account', 'account.json')
      if (!existsSync(file)) return false
      const profile = readJson(file)
      return profile.backend === 'lite' && profile.owner === this.owner && profile.url === this.lab.url
    })
  }

  async stop() {
    if (this.worker) await this.worker.deactivate()
    this.worker = null
  }

  request(name, args) { return this.worker.request(name, args) }
  messages(roomId) { return this.request('rooms.messages', { roomId }) }
  cache(roomId) { return this.host.data().storage['account:' + this.scope + ':rooms-cache:' + this.owner + ':' + roomId] }
  cursor() { return this.host.data().storage['account:' + this.scope + ':lite.sse-cursor'] }
  replies() { return readdirSync(this.mail).filter(name => name.endsWith('.json')).map(name => readJson(join(this.mail, name))) }
  env(agent = 'codex') {
    // The child learns its endpoint and token exclusively from the Worker's account file.
    return { PATH: process.env.PATH, HOME: this.home, USERPROFILE: this.home, SystemRoot: process.env.SystemRoot, PODPOST_AGENT: agent }
  }
}

class Lab {
  children = new Children()
  devices = []
  offset = 0

  constructor(dir) { this.dir = dir }

  advance(ms) {
    this.offset += ms
    writeFileSync(join(this.dir, 'clock.next'), String(this.offset))
    renameSync(join(this.dir, 'clock.next'), join(this.dir, 'clock'))
  }

  async start() {
    this.advance(0)
    this.url = 'http://127.0.0.1:' + await this.children.port(process.execPath, [self, '--server', this.dir])
    const { LiteClient } = await import('../src/lite-client.ts')
    const anonymous = new LiteClient(this.url, null)
    assert.equal((await anonymous.health()).capabilities?.rooms, true)
    const invitations = readJson(join(this.dir, 'invitations.json'))
    this.tokens = {}
    this.clients = {}
    for (const username of users) {
      await anonymous.register({ username, password, invite: invitations[username] })
      this.tokens[username] = (await anonymous.login({ username, password })).token
      this.clients[username] = new LiteClient(this.url, this.tokens[username], undefined, username)
    }
    const device = (...args) => { const d = new Device(this, ...args); this.devices.push(d); return d }
    this.a = device('alice', 'a1', ['alice-local'])
    this.b1 = device('bob', 'b1', ['bob-local'], ['remote-bot'])
    this.b2 = device('bob', 'b2', [], ['remote-bot'])
    this.c = device('carol', 'c1')
    this.c2 = device('carol', 'c2')
    await Promise.all(this.devices.map(d => d.start()))
  }

  room(user, action, roomId, fields = {}) { return this.clients[user].room({ action, roomId, ...fields }) }
  async triggers(owner, roomId, sourceId) {
    return (await this.room(owner, 'bot_trigger_list', roomId)).triggers.filter(t => t.messageId === sourceId)
  }

  async completed(owner, roomId, sourceId, devices) {
    const trigger = await until('Bot result for ' + sourceId, async () => {
      await Promise.all(devices.map(d => d.desk.bridge.poll()))
      const [item] = await this.triggers(owner, roomId, sourceId)
      assert.notEqual(item?.status, 'failed')
      return item?.status === 'done' && item
    })
    const { messages } = await this.room(owner, 'message_list', roomId)
    const replies = messages.filter(m => m.replyTo === sourceId && m.senderBotId === trigger.botId)
    assert.deepEqual(replies.map(m => m.id), [trigger.replyMessageId])
    const [message] = replies
    const matching = devices.flatMap(d => d.replies()).filter(r => r.reply.body === message.text)
    assert.equal(matching.length, 1)
    assert.ok(message.text.endsWith(digest(matching[0].prompt)))
    assert.equal(message.triggerDepth, 1)
    return { trigger, message }
  }

  attachment(user, id, suffix = '') {
    return fetch(this.url + '/api/attachments/' + id + suffix, { headers: auth(this.tokens[user]) })
  }

  async close() {
    try { await Promise.allSettled(this.devices.map(d => d.stop())) }
    finally { await this.children.close() }
  }
}

async function history(lab) {
  const { a, c } = lab
  const roomId = randomUUID()
  await a.request('rooms.create', { roomId, roomType: 'group', name: 'Fixture release', usernames: ['bob'] })
  const first = randomUUID()
  await a.request('rooms.send', { roomId, id: first, text: 'History before joining' })
  const bytes = randomBytes(fileLimit)
  const file = { id: randomUUID(), name: 'fixture.bin', mime: 'application/octet-stream', size: bytes.length, hash: digest(bytes) }
  for (let offset = 0; offset < bytes.length; offset += stagePart) {
    await a.request('attachment.stage', { owner: 'alice', id: file.id, part: offset / stagePart,
      data: bytes.subarray(offset, offset + stagePart).toString('base64') })
  }
  const messageId = randomUUID()
  const oversized = await fetch(lab.url + '/api/attachments/commit', {
    method: 'POST', headers: { ...auth(lab.tokens.alice), 'content-type': 'application/json' },
    body: JSON.stringify({ uploadId: randomUUID(), name: file.name, mime: file.mime, size: fileLimit + 1, roomId, messageId })
  })
  assert.equal(oversized.status, 413)
  const { message } = await a.request('rooms.send', { roomId, id: messageId, text: '30 MB fixture', files: [file] })
  const [id] = message.attachments
  await assert.rejects(c.messages(roomId), /not_found/)
  lab.advance(1)
  await a.request('rooms.addMembers', { roomId, usernames: ['carol'] })
  await until('pre-join history reached newcomer cache', () => c.cache(roomId)?.messages.some(m => m.id === messageId))
  assert.deepEqual((await c.messages(roomId)).messages.map(m => m.id), [first, messageId])
  const { info } = await c.request('attachment.read', { id, messageId })
  assert.equal(info.size, fileLimit)
  assert.equal(info.hash, file.hash)
  const received = createHash('sha256')
  for (let offset = 0; offset < info.size; offset += networkPart) {
    const { data } = await c.request('attachment.read', { id, messageId, part: offset / networkPart })
    const part = Buffer.from(data, 'base64')
    assert.equal(part.length, Math.min(networkPart, info.size - offset))
    received.update(part)
  }
  assert.equal(received.digest('hex'), file.hash)
  Object.assign(lab, { fixed: roomId, attachmentId: id, attachmentMessage: messageId })
}

async function permissions(lab) {
  const { a, b1, c, fixed: roomId, attachmentId } = lab
  const denied = async user => {
    for (const suffix of ['/info', '', '/parts/0']) {
      const result = await lab.attachment(user, attachmentId, suffix)
      assert.ok([403, 404].includes(result.status), 'unexpected attachment status ' + result.status)
      await result.body?.cancel()
    }
  }
  await assert.rejects(lab.room('dave', 'message_list', roomId), { code: 'not_found' })
  await denied('dave')
  const { room } = await b1.request('rooms.addBot', { roomId, bot: { botName: 'bob-local', host: local, agent: 'codex' } })
  const bot = room.members.find(m => m.kind === 'bot' && m.owner === 'bob')
  assert.ok(bot)
  await assert.rejects(c.request('rooms.removeMember', { roomId, username: 'bob' }), /forbidden/)
  await assert.rejects(c.request('rooms.removeBot', { roomId, botId: bot.id }), /forbidden/)
  await until('Bob cached the file before removal', () => b1.cache(roomId)?.messages.some(m => m.id === lab.attachmentMessage))
  const after = await a.request('rooms.removeMember', { roomId, username: 'bob' })
  assert.ok(!after.room.members.some(m => m.username === 'bob' || m.owner === 'bob'))
  await denied('bob')
  await assert.rejects(b1.messages(roomId), /not_found/)
  await until('eviction appeared over SSE', () => !b1.cache(roomId) &&
    b1.frames.some(f => f.event === 'room_updated' && f.data.roomId === roomId && f.data.removed))
  await a.request('rooms.addMembers', { roomId, usernames: ['bob'] })
  const allowed = await lab.attachment('bob', attachmentId, '/parts/0')
  assert.equal(allowed.status, 200)
  await allowed.body.cancel()
  await b1.request('rooms.leave', { roomId })
  await denied('bob')
}

async function competition(lab) {
  const { a, b1, b2 } = lab
  const rejectedRoom = randomUUID()
  await assert.rejects(a.request('rooms.create', { roomId: rejectedRoom, roomType: 'thread', usernames: ['bob'],
    rootCard: { id: randomUUID(), card: card('Rejected root'), assignees: ['user:dave'] } }), /invalid_params/)
  await assert.rejects(b1.request('rooms.get', { roomId: rejectedRoom }), /not_found/)

  const roomId = randomUUID(), id = randomUUID(), botName = 'alice-local'
  const placeholder = 'bot:alice:local::' + botName
  const result = await a.request('rooms.create', { roomId, roomType: 'thread', usernames: ['bob', 'carol'],
    bots: [{ botName, agent: 'codex', host: local }],
    rootCard: { id, card: card('Atomic thread'), assignees: ['user:bob', placeholder],
      mentions: [{ kind: 'bot', id: placeholder, owner: 'alice', botName }] } })
  assert.equal(result.room.rootCardId, id)
  const ownBot = result.room.members.find(m => m.kind === 'bot')
  assert.equal(ownBot.host.deviceId, a.id)
  assert.equal(ownBot.host.hostName, hostname())
  const [root] = (await b1.messages(roomId)).messages
  assert.equal(root.id, id)
  assert.equal(root.seq, 1)
  assert.deepEqual(new Set(root.card.assignees), new Set(['user:bob', ownBot.id]))
  assert.deepEqual(root.mentions, [mention(ownBot)])
  const ownReply = await lab.completed('alice', roomId, id, [a])
  assert.equal(ownReply.trigger.claimedByDevice, a.id)

  const { room } = await b1.request('rooms.addBot', { roomId, bot: { botName: 'remote-bot', agent: 'codex', host: remote } })
  const bot = room.members.find(m => m.kind === 'bot' && m.owner === 'bob')
  await until('two Bob devices advertise the same remote Bot', async () => {
    const open = (await a.request('rooms.presence', { roomId })).online.bob
    return open?.devices === 2 && open.bots.includes('remote:' + remote.environment + ':remote-bot')
  })
  const waiting = new Set(), barrier = Promise.withResolvers()
  lab.claimGate = async device => {
    if (device !== b1.id && device !== b2.id) return
    waiting.add(device)
    if (waiting.size === 2) barrier.resolve()
    await barrier.promise
  }
  const parent = randomUUID()
  try {
    await a.request('rooms.send', { roomId, id: parent, text: 'CAS fixture ' + parent, mentions: [mention(bot)] })
    const { trigger, message } = await lab.completed('bob', roomId, parent, [b1, b2])
    assert.deepEqual([...waiting].sort(), [b1.id, b2.id].sort())
    assert.deepEqual([b1, b2].flatMap(d => d.claims.filter(c => c.id === trigger.id).map(c => c.granted)).sort(), [false, true])
    assert.ok([b1, b2].every(d => d.frames.some(f => f.event === 'room_trigger' && f.data.triggerId === trigger.id)))
    assert.equal([b1, b2].flatMap(d => d.replies()).filter(r => r.prompt.includes(parent)).length, 1)
    assert.equal((await lab.triggers('bob', roomId, message.id)).length, 0)
  } finally {
    barrier.resolve()
    delete lab.claimGate
  }
  Object.assign(lab, { thread: roomId, bot, ownBot })
}

async function guardrails(lab) {
  const { a, b1, b2, thread: roomId, bot, ownBot } = lab
  const send = () => a.request('rooms.send', { roomId, id: randomUUID(), text: 'Trigger fixture', mentions: [mention(bot)] })
  await b1.request('rooms.setBotConfig', { roomId, botId: bot.id, autoTrigger: false })
  const pending = (await send()).message
  const [approval] = await lab.triggers('bob', roomId, pending.id)
  assert.equal(approval.status, 'pending_approval')
  await until('both devices were asked for approval', () => [b1,b2].every(d =>
    d.frames.some(f => f.event === 'room_trigger' && f.data.triggerId === approval.id)))
  assert.ok([b1,b2].every(d => d.claims.every(c => c.id !== approval.id)))
  await b1.request('rooms.botApprove', { roomId, triggerId: approval.id })
  await lab.completed('bob', roomId, pending.id, [b1, b2])

  await Promise.all([b1.stop(), b2.stop()])
  const explicit = (await send()).message
  const [manual] = await lab.triggers('bob', roomId, explicit.id)
  await lab.room('bob', 'bot_trigger_approve', roomId, { triggerId: manual.id })
  const deviceId = b1.id, triggerId = manual.id
  const lease = await lab.room('bob', 'bot_trigger_claim', roomId, { triggerId, deviceId, attemptId: randomUUID() })
  assert.equal(lease.granted, true)
  const creds = { triggerId, deviceId, leaseToken: lease.leaseToken }
  assert.equal((await lab.room('bob', 'bot_trigger_start', roomId, creds)).started, true)
  const botReply = { ...creds, id: lease.replyId, senderKind: 'bot', senderBotId: bot.id, replyTo: explicit.id,
    type: 'text', text: 'No recursive execution', mentions: [mention(ownBot), mention(bot)] }
  const sent = await lab.room('bob', 'message_send', roomId, botReply)
  assert.equal(sent.message.triggerDepth, 1)
  assert.equal(sent.message.mentions.length, 2)
  await lab.room('bob', 'bot_trigger_finish', roomId, { ...creds, status: 'done', replyMessageId: sent.message.id })
  assert.equal((await lab.room('bob', 'message_send', roomId, botReply)).message.id, sent.message.id)
  for (const owner of ['alice', 'bob']) assert.deepEqual(await lab.triggers(owner, roomId, sent.message.id), [])

  await lab.room('bob', 'bot_config', roomId, { botId: bot.id, autoTrigger: true })
  lab.advance(90_001)
  await until('Bob presence expired', async () => !(await a.request('rooms.presence', { roomId })).online.bob)
  const waiting = []
  for (let i = 0; i < 6; i++) {
    const { message } = await send()
    const [entry] = await lab.triggers('bob', roomId, message.id)
    assert.equal(entry.status, i < 5 ? 'pending' : 'pending_approval')
    waiting.push(entry)
  }
  lab.advance(600_001)
  await Promise.all([b1.start(), b2.start()])
  await until('both devices observed the expired pending series', async () => {
    const all = (await lab.room('bob', 'bot_trigger_list', roomId)).triggers
    return waiting.every((t, i) => all.find(x => x.id === t.id)?.status === (i < 5 ? 'expired' : 'pending_approval')) &&
      [b1,b2].every(d => d.host.callsOf('notifications.show').some(n => n.title === 'Bot 触发已超时，可手动补跑'))
  })
  assert.ok([b1,b2].every(d => d.claims.every(c => !waiting.some(t => t.id === c.id))))
  const refused = waiting.at(-1)
  await b1.request('rooms.botReject', { roomId, triggerId: refused.id })
  assert.equal((await lab.triggers('bob', roomId, refused.messageId))[0].status, 'rejected')
}

async function handling(lab) {
  const { a, b1, b2, c, c2, thread: roomId } = lab
  const cardId = randomUUID()
  await a.request('rooms.sendCard', { roomId, id: cardId, card: card('Personal and shared state'), assignees: ['user:bob', 'user:carol'] })
  await until('second device processed the card before going offline', () =>
    c2.cursor() && c2.cache(roomId)?.messages.some(m => m.id === cardId))
  await c2.stop()
  const cursor = c2.cursor()
  await c.request('rooms.cardMarkHandled', { roomId, cardId, handled: true })
  await c.request('conversations.hide', { key: 'dm:dave' })
  const entry = await until('hide persisted account-wide', async () => {
    const snapshot = await lab.clients.carol.hidden()
    return snapshot.entries['dm:dave']?.hidden && snapshot.entries['dm:dave']
  })
  assert.equal((await lab.clients.alice.hidden()).entries['dm:dave'], undefined)
  const frameCount = c2.frames.length
  await c2.start()
  await until('the offline device replayed both private changes', async () => {
    const replay = c2.frames.slice(frameCount)
    return c2.streamCursors.at(-1) === cursor &&
      replay.some(f => f.event === 'room_card_state' && f.data.cardId === cardId) &&
      replay.some(f => f.event === 'hidden_updated' && f.data.entries['dm:dave']?.hidden) &&
      (await c2.request('conversations.hidden')).hidden['dm:dave'] === entry.at &&
      c2.cache(roomId)?.messages.find(m => m.id === cardId)?.cardState.myHandled
  })
  for (const d of [a,b1,b2]) {
    const { message } = await lab.room(d.owner, 'message_get', roomId, { messageId: cardId })
    assert.equal(message.cardState.myHandled, null)
    assert.equal(message.cardState.close.status, 'open')
  }
  const cClient = lab.clients.carol
  const restored = { hidden: false, at: entry.at, action: 'unhide' }
  await cClient.mergeHidden({ entries: { 'dm:dave': restored } })
  const stale = await cClient.mergeHidden({ entries: { 'dm:dave': entry } })
  assert.deepEqual(stale.entries['dm:dave'], restored)
  await until('equal timestamp explicit restore reached sibling', async () =>
    (await c2.request('conversations.hidden')).hidden['dm:dave'] === undefined)
  await c.request('conversations.hide', { key: 'dm:dave' })
  await until('fresh hide reached sibling', async () => (await c2.request('conversations.hidden')).hidden['dm:dave'] > entry.at)
  await c.request('message.send', { to: 'dave', text: 'Own message preserves hidden preference' })
  await until('own DM persisted', async () =>
    (await cClient.messages()).messages.some(m => m.text === 'Own message preserves hidden preference'))
  assert.equal((await cClient.hidden()).entries['dm:dave'].hidden, true)
  await lab.clients.dave.sendMessage({ id: randomUUID(), to: 'carol', text: 'New incoming message restores preference' })
  await until('new incoming message restored both devices', async () =>
    !(await c.request('conversations.hidden')).hidden['dm:dave'] &&
    !(await c2.request('conversations.hidden')).hidden['dm:dave'])

  for (const status of ['closed', 'open']) {
    await b1.request(status === 'closed' ? 'rooms.cardClose' : 'rooms.cardReopen', { roomId, cardId })
    for (const d of [a,c,c2,b2]) {
      await until(d.name + ' saw shared state ' + status, () =>
        d.cache(roomId)?.messages.find(m => m.id === cardId)?.cardState.close.status === status)
    }
    assert.ok((await lab.room('carol', 'message_get', roomId, { messageId: cardId })).message.cardState.myHandled)
  }
  await assert.rejects(c.request('rooms.cardArchive', { roomId, cardId, bank: 'example' }), /Hindsight/)
  await c.request('rooms.cardMarkHandled', { roomId, cardId, handled: false })
  lab.cardId = cardId
}

async function independent(lab) {
  const { b1, c, thread: roomId, cardId: id } = lab
  const devices = [b1, c]
  const clients = devices.map(device => new StdioMcp(lab.children, device.env()))
  await Promise.all(clients.map(client => client.init()))
  const allTools = ['inbox', 'claim', 'release', 'status', 'handled', 'reply', 'send', 'rooms',
    'room_messages', 'room_manage', 'card_close']
  const seen = new Set()
  const call = (index, name, args) => { seen.add(name); return clients[index].tool(name, args) }
  const ref = { room_id: roomId, id }
  for (const [index, mcp] of clients.entries()) {
    const listed = (await mcp.rpc('tools/list', {})).tools.map(t => t.name).sort()
    assert.deepEqual(listed, allTools.map(name => 'podpost_' + name).sort())
    assert.ok((await call(index, 'rooms', {})).rooms.some(r => r.id === roomId))
    assert.ok((await call(index, 'room_messages', { room_id: roomId, after_seq: 0 })).messages.some(m => m.id === id))
    assert.ok((await call(index, 'inbox', { room_id: roomId })).cards.some(m => m.id === id))
  }
  seen.add('claim')
  const results = await Promise.all(clients.map(mcp => mcp.rpc('tools/call', { name: 'podpost_claim', arguments: ref })))
  assert.equal(results.filter(r => !r.isError).length, 1)
  const winner = results.findIndex(r => !r.isError), loser = 1 - winner
  assert.equal(JSON.parse(results[winner].content[0].text).claim.cardId, id)
  const conflict = JSON.parse(results[loser].content[0].text)
  assert.equal(conflict.error, 'claim_conflict')
  assert.equal(conflict.exitCode, 4)
  const cli = (args, env = devices[loser].env('cli-contender')) =>
    exec(process.execPath, [join(repo, 'agent/bin/podpost.js'), ...args, '--json'], { env })
  await assert.rejects(cli(['claim', id, '--room-id', roomId]), e => e.code === 4 && JSON.parse(e.stdout).error === 'claim_conflict')
  await assert.rejects(cli(['claim', randomUUID(), '--room-id', roomId]), e => e.code === 3)
  await assert.rejects(cli(['claim']), e => e.code === 2)
  await assert.rejects(cli(['claim', id, '--room-id', roomId], {
    ...devices[loser].env(), PODPOST_BACKEND: 'lite', PODPOST_URL: lab.url, PODPOST_TOKEN: randomBytes(32).toString('base64url')
  }), e => e.code === 5)
  assert.equal((await call(winner, 'release', ref)).ok, true)
  await call(winner, 'claim', ref)
  await call(winner, 'status', { ...ref, state: 'working' })
  const reply = await call(winner, 'reply', { ...ref, text: 'Independent stdio reply' })
  const history = (await call(loser, 'room_messages', { room_id: roomId })).messages
  const published = history.find(m => m.id === reply.messageId)
  assert.equal(published.replyTo, id)
  assert.equal(published.card.content, 'Independent stdio reply')
  await call(winner, 'handled', { ...ref, undo: true })
  assert.equal((await call(winner, 'card_close', ref)).message.cardState.close.status, 'closed')
  const sent = await call(winner, 'send', { ...card('Standalone thread'), to_list: ['alice'] })
  assert.equal((await call(winner, 'room_manage', { action: 'rename', room_id: sent.roomId, name: 'Renamed fixture' })).room.name, 'Renamed fixture')
  assert.deepEqual([...seen].sort(), allTools.sort())
}

async function succession(lab) {
  const { a, b1, c, fixed: roomId } = lab
  lab.advance(1)
  await a.request('rooms.addMembers', { roomId, usernames: ['bob'] })
  const { room } = await a.request('rooms.get', { roomId })
  assert.ok(room.members.find(m => m.username === 'carol').joinedAt < room.members.find(m => m.username === 'bob').joinedAt)
  await a.request('rooms.leave', { roomId })
  assert.equal((await b1.request('rooms.get', { roomId })).room.createdBy, 'carol')
  await c.request('rooms.leave', { roomId })
  assert.equal((await b1.request('rooms.get', { roomId })).room.createdBy, 'bob')
  await b1.request('rooms.leave', { roomId })
  const db = new DatabaseSync(join(lab.dir, 'podpost.sqlite'), { readOnly: true })
  try {
    const row = db.prepare(`SELECT dissolved_at,(SELECT count(*) FROM room_members
      WHERE room_id=rooms.id AND kind='human') AS humans FROM rooms WHERE id=?`).get(roomId)
    assert.ok(row.dissolved_at > 0)
    assert.equal(row.humans, 0)
  } finally { db.close() }
  await assert.rejects(b1.request('rooms.send', { roomId, id: randomUUID(), text: 'Dissolved' }), /not_found|room_dissolved/)
  assert.ok([403, 404].includes((await lab.attachment('bob', lab.attachmentId, '/info')).status))
}

async function driver(dir) {
  const lab = new Lab(dir)
  try {
    await lab.start()
    const runs = [
      ['固定群、新人历史、30 MB 附件与字节校验', history],
      ['成员权限、退群和踢人立即撤权、Bot 级联', permissions],
      ['原子首卡、占位 ID 与双设备 Bot CAS 回群', competition],
      ['Bot 防循环、审批、限频与十分钟过期', guardrails],
      ['个人处理、共享结单与隐藏偏好 SSE 重放', handling],
      ['Worker 凭据登录、stdio 十一项工具、并发领取和 CLI 退出码', independent],
      ['创建人顺延与末人退群解散', succession]
    ]
    for (const [index, [label, run]] of runs.entries()) {
      await run(lab)
      console.log('PASS ' + (index + 1) + '/7 ' + label)
    }
  } finally { await lab.close() }
}

async function main() {
  assert.ok(Number(process.versions.node.split('.')[0]) >= 24, 'Use Node 24 or newer')
  const loader = process.env.ORCA_TEST_REGISTER ||
    '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/resources/plugins/declarative/orca-test-register.mjs'
  assert.ok(existsSync(loader), 'Set ORCA_TEST_REGISTER to the installed orca-test-register.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'podpost-lite-groups-e2e-'))
  const child = spawn(process.execPath, ['--import', pathToFileURL(resolve(loader)).href, self, '--driver', dir],
    { cwd: repo, detached: true, stdio: 'inherit', env: { ...process.env, HOME: dir, TMPDIR: dir } })
  const stop = () => {
    if (!child.pid) return
    try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const deadline = setTimeout(stop, 180_000)
  try {
    const [status, signal] = await once(child, 'close')
    assert.equal(status, 0, 'Lite E2E driver exited ' + (signal || status))
  } finally {
    clearTimeout(deadline)
    try { stop() } finally {
      process.removeListener('SIGINT', stop)
      process.removeListener('SIGTERM', stop)
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

if (process.argv[2] === '--bot-cli') botCli(process.argv[3], process.argv.slice(4))
else if (process.argv[2] === '--server') await serve(process.argv[3])
else if (process.argv[2] === '--driver') await driver(process.argv[3])
else await main()
