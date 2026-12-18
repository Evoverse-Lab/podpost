import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  T3CodeAdapter,
  T3CODE_ACCESS_TOKEN_TYPE,
  T3CODE_BOOTSTRAP_TOKEN_TYPE,
  T3CODE_ORCHESTRATION_PROTOCOL_HEADER,
  T3CODE_ORCHESTRATION_PROTOCOL_VERSION,
  T3CODE_TOKEN_EXCHANGE_GRANT_TYPE,
  T3CODE_WS_METHODS,
  collectDiscoveryCandidates
} from './t3code-adapter.ts'

// ── Minimal RFC 6455 WebSocket Frame Codec for 1:1 Local T3 Code Mock Server ─

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.from([0x81, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function attachWsDecoder(socket, onMessage, onClose) {
  let buffer = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 2) {
      const b0 = buffer[0]
      const b1 = buffer[1]
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2
      if (payloadLen === 126) {
        if (buffer.length < 4) return
        payloadLen = buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return
        payloadLen = Number(buffer.readBigUInt64BE(2))
        offset = 10
      }
      const maskLen = masked ? 4 : 0
      if (buffer.length < offset + maskLen + payloadLen) return
      const mask = masked ? buffer.subarray(offset, offset + 4) : null
      offset += maskLen
      const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen))
      buffer = buffer.subarray(offset + payloadLen)
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
      }
      if (opcode === 0x8) {
        socket.end()
        onClose?.()
        return
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]))
        continue
      }
      if (opcode === 0x1) {
        onMessage(payload.toString('utf8'))
      }
    }
  })
  socket.on('close', () => onClose?.())
}

// ── 1:1 pingdotgg/t3code Contract Mock Server ────────────────────────────────

async function startMockT3Server(config = {}) {
  const validBearerToken = config.bearerToken ?? 't3_bearer_secret_token'
  const validPairingToken = config.pairingToken ?? 't3_onetime_pair_code'
  const protocolVersion = config.protocolVersion ?? T3CODE_ORCHESTRATION_PROTOCOL_VERSION
  const allowNoAuth = config.allowNoAuth ?? false
  const issuedTickets = new Set()
  const sockets = new Set()
  const stats = {
    acksReceived: 0,
    interruptsReceived: 0,
    launchedInputs: [],
    dispatchedCommands: [],
    tokenExchanges: 0,
    settingsPatches: []
  }

  const projects = config.projects ?? [
    {
      id: 'proj_alpha',
      title: 'podpost-app',
      workspaceRoot: '/work/podpost-app',
      defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-4-6' },
      defaultThreadEnvMode: 'local',
      archivedAt: null,
      deletedAt: null
    },
    {
      id: 'proj_archived',
      title: 'old-repo',
      workspaceRoot: '/work/old-repo',
      defaultModelSelection: null,
      archivedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null
    }
  ]

  const threads = config.threads ?? [
    {
      id: 'thread_main_1',
      projectId: 'proj_alpha',
      title: 'Refactor auth flow',
      providerInstanceId: 'claudeAgent',
      modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-4-6' },
      runtimeMode: 'full-access',
      interactionMode: 'default',
      branch: 'main',
      worktreePath: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: 'thread_main_1' },
      status: 'idle',
      latestRunId: 'run_prev_1',
      activeRunId: null,
      latestVisibleMessage: {
        id: 'msg_prev_1',
        role: 'assistant',
        text: 'Completed initial auth cleanup.',
        updatedAt: '2026-12-18T00:00:00.000Z'
      },
      archivedAt: null,
      deletedAt: null
    },
    {
      id: 'thread_wt_1',
      projectId: 'proj_alpha',
      title: 'Build T3 adapter',
      providerInstanceId: 'codex',
      modelSelection: { instanceId: 'codex', model: 'gpt-5.4' },
      runtimeMode: 'auto',
      interactionMode: 'default',
      branch: 'feat/t3code',
      worktreePath: '/work/podpost-app/.worktrees/feat-t3code',
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: 'thread_wt_1' },
      status: 'running',
      latestRunId: 'run_live_1',
      activeRunId: 'run_live_1',
      archivedAt: null,
      deletedAt: null
    },
    {
      // Subagent thread must be filtered out by isListedThreadLineage
      id: 'thread_subagent_hidden',
      projectId: 'proj_alpha',
      title: 'Subagent worker',
      providerInstanceId: 'claudeAgent',
      modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-4-6' },
      runtimeMode: 'full-access',
      interactionMode: 'default',
      branch: 'main',
      worktreePath: null,
      lineage: {
        parentThreadId: 'thread_main_1',
        relationshipToParent: 'subagent',
        rootThreadId: 'thread_main_1'
      },
      status: 'idle',
      latestRunId: null,
      activeRunId: null,
      archivedAt: null,
      deletedAt: null
    }
  ]

  const providers = config.providers ?? [
    {
      instanceId: 'claudeAgent',
      driver: 'claudeAgent',
      displayName: 'Claude Code',
      enabled: true,
      installed: true,
      status: 'ready',
      models: [
        { slug: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', isDefault: true },
        { slug: 'claude-opus-4-6', name: 'Claude Opus 4.6' }
      ]
    },
    {
      instanceId: 'codex',
      driver: 'codex',
      displayName: 'Codex',
      enabled: true,
      installed: true,
      status: 'ready',
      models: [{ slug: 'gpt-5.4', name: 'GPT-5.4', isDefault: true }]
    }
  ]

  const vcsRefsByCwd = config.vcsRefsByCwd ?? {
    '/work/podpost-app': [
      { name: 'main', current: true, isDefault: true, worktreePath: '/work/podpost-app' },
      {
        name: 'feat/t3code',
        current: false,
        isDefault: false,
        worktreePath: '/work/podpost-app/.worktrees/feat-t3code'
      },
      {
        name: 'feat/idle-wt',
        current: false,
        isDefault: false,
        worktreePath: '/work/podpost-app/.worktrees/idle-wt'
      }
    ]
  }

  let sequence = 10
  const pendingTurnsByThread = new Map()
  const activeSubscriptions = new Map() // threadId -> Array<{ socket, requestId }>

  const emitChunk = (socket, requestId, values) => {
    if (socket.destroyed) return
    socket.write(encodeWsTextFrame(JSON.stringify({ _tag: 'Chunk', requestId, values })))
  }

  const sendExitSuccess = (socket, requestId, value) => {
    if (socket.destroyed) return
    socket.write(
      encodeWsTextFrame(
        JSON.stringify({ _tag: 'Exit', requestId, exit: { _tag: 'Success', value } })
      )
    )
  }

  const sendExitFailure = (socket, requestId, message) => {
    if (socket.destroyed) return
    socket.write(
      encodeWsTextFrame(
        JSON.stringify({
          _tag: 'Exit',
          requestId,
          exit: { _tag: 'Failure', cause: { _tag: 'Fail', error: { message } } }
        })
      )
    )
  }

  const checkBearer = (req) => {
    if (allowNoAuth) return true
    const auth = req.headers.authorization || ''
    return auth === `Bearer ${validBearerToken}`
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const writeJson = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (req.method === 'GET' && url.pathname === '/.well-known/t3/environment') {
      return writeJson(200, {
        environmentId: 'env_local_t3',
        label: 'Test MacBook Pro',
        platform: { os: 'darwin', arch: 'arm64' },
        serverVersion: '0.9.0-test',
        orchestrationProtocolVersion: protocolVersion,
        capabilities: { repositoryIdentity: true }
      })
    }

    if (req.method === 'GET' && url.pathname === '/api/auth/session') {
      const authed = checkBearer(req)
      return writeJson(200, {
        authenticated: authed,
        auth: {
          policy: allowNoAuth ? 'unsafe-no-auth' : 'loopback-browser',
          bootstrapMethods: ['one-time-token'],
          sessionMethods: ['browser-session-cookie', 'bearer-access-token'],
          sessionCookieName: 't3_session'
        },
        ...(authed
          ? {
              scopes: ['orchestration:read', 'orchestration:operate', 'settings:write'],
              permissions: ['orchestration:read', 'orchestration:operate', 'settings:write'],
              sessionMethod: 'bearer-access-token',
              sessionId: 'sess_test_1'
            }
          : {})
      })
    }

    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      let body = ''
      req.on('data', (c) => {
        body += c
      })
      req.on('end', () => {
        const params = new URLSearchParams(body)
        if (
          params.get('grant_type') === T3CODE_TOKEN_EXCHANGE_GRANT_TYPE &&
          params.get('subject_token') === validPairingToken &&
          params.get('subject_token_type') === T3CODE_BOOTSTRAP_TOKEN_TYPE &&
          params.get('requested_token_type') === T3CODE_ACCESS_TOKEN_TYPE
        ) {
          stats.tokenExchanges++
          return writeJson(200, {
            access_token: validBearerToken,
            issued_token_type: T3CODE_ACCESS_TOKEN_TYPE,
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'orchestration:read orchestration:operate settings:write'
          })
        }
        return writeJson(401, { code: 'auth_invalid', reason: 'invalid_credential', traceId: 't1' })
      })
      return
    }

    if (
      req.method === 'POST' &&
      (url.pathname === '/api/auth/websocket-ticket/rpc' || url.pathname === '/api/auth/websocket-ticket')
    ) {
      if (!checkBearer(req)) {
        return writeJson(401, { code: 'auth_invalid', reason: 'missing_credential', traceId: 't2' })
      }
      const ticket = `wst_${randomUUID()}`
      issuedTickets.add(ticket)
      return writeJson(200, {
        ticket,
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      })
    }

    if (req.method === 'GET' && url.pathname === '/api/orchestration/shell') {
      if (!checkBearer(req)) {
        return writeJson(401, { code: 'auth_invalid', reason: 'missing_credential', traceId: 't3' })
      }
      if (req.headers[T3CODE_ORCHESTRATION_PROTOCOL_HEADER] !== '2') {
        return writeJson(426, { code: 'orchestration_protocol_incompatible' })
      }
      return writeJson(200, {
        schemaVersion: 2,
        snapshotSequence: sequence,
        projects,
        threads,
        archivedThreads: []
      })
    }

    writeJson(404, { code: 'not_found' })
  })

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
      return
    }
    if (url.searchParams.get('orchestrationProtocol') !== '2') {
      socket.write('HTTP/1.1 426 Upgrade Required\r\n\r\n')
      socket.destroy()
      return
    }
    const wsTicket = url.searchParams.get('wsTicket')
    const authed =
      allowNoAuth ||
      (wsTicket && issuedTickets.delete(wsTicket)) ||
      checkBearer(req)
    if (!authed) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }

    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1')
      .update(String(key) + WS_GUID)
      .digest('base64')
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n'
      ].join('\r\n')
    )
    sockets.add(socket)

    const scheduleTurnStream = (threadId, runId, userMessageId, subscriber) => {
      const behavior =
        typeof config.turnBehavior === 'function'
          ? config.turnBehavior({ threadId, runId, userMessageId })
          : { status: 'completed', text: 'Analysis complete: all checks green.' }

      setTimeout(() => {
        const msgId = `asst_${randomUUID()}`
        const events = [
          {
            kind: 'event',
            sequence: ++sequence,
            event: {
              type: 'run.created',
              payload: { id: runId, threadId, userMessageId, status: 'running' }
            }
          }
        ]
        if (behavior.streamDelta) {
          events.push({
            kind: 'text-delta',
            sequence: ++sequence,
            target: 'message',
            id: msgId,
            offset: 0,
            chunk: behavior.text.slice(0, 12),
            occurredAt: new Date().toISOString()
          })
          events.push({
            kind: 'text-delta',
            sequence: ++sequence,
            target: 'message',
            id: msgId,
            offset: 12,
            chunk: behavior.text.slice(12),
            occurredAt: new Date().toISOString(),
            done: true
          })
        } else if (behavior.text) {
          events.push({
            kind: 'event',
            sequence: ++sequence,
            event: {
              type: 'message.updated',
              payload: {
                id: msgId,
                threadId,
                runId,
                role: 'assistant',
                text: behavior.text,
                streaming: false
              }
            }
          })
        }

        if (behavior.mcpToolName) {
          events.push({
            kind: 'event',
            sequence: ++sequence,
            event: {
              type: 'turn-item.updated',
              payload: {
                id: `ti_${randomUUID()}`,
                type: 'tool_call',
                toolName: behavior.mcpToolName
              }
            }
          })
        }

        events.push({
          kind: 'event',
          sequence: ++sequence,
          event: {
            type: 'run.updated',
            payload: {
              id: runId,
              threadId,
              userMessageId,
              status: behavior.status ?? 'completed',
              ...(behavior.error ? { failure: { message: behavior.error } } : {})
            }
          }
        })

        // Deliver in two chunks to exercise Effect RPC Ack flow
        emitChunk(subscriber.socket, subscriber.requestId, events.slice(0, 2))
        setTimeout(() => {
          emitChunk(subscriber.socket, subscriber.requestId, events.slice(2))
        }, 15)
      }, 15)
    }

    attachWsDecoder(
      socket,
      (raw) => {
        const frame = JSON.parse(raw)
        if (frame._tag === 'Ping') {
          socket.write(encodeWsTextFrame(JSON.stringify({ _tag: 'Pong' })))
          return
        }
        if (frame._tag === 'Ack') {
          stats.acksReceived++
          return
        }
        if (frame._tag === 'Interrupt') {
          stats.interruptsReceived++
          for (const [tid, list] of activeSubscriptions) {
            activeSubscriptions.set(
              tid,
              list.filter((s) => !(s.socket === socket && s.requestId === frame.requestId))
            )
          }
          return
        }
        if (frame._tag !== 'Request') return

        const { id, tag, payload } = frame
        if (tag === T3CODE_WS_METHODS.serverGetConfig) {
          return sendExitSuccess(socket, id, { providers, settings: {} })
        }
        if (tag === T3CODE_WS_METHODS.vcsListRefs) {
          const refs = vcsRefsByCwd[payload?.cwd] ?? []
          return sendExitSuccess(socket, id, {
            isRepo: true,
            hasPrimaryRemote: true,
            refs,
            nextCursor: null,
            totalCount: refs.length
          })
        }
        if (tag === T3CODE_WS_METHODS.launchThread) {
          stats.launchedInputs.push(payload)
          const threadId = payload.threadId || `thread_new_${randomUUID().slice(0, 8)}`
          const runId = `run_${randomUUID().slice(0, 8)}`
          const userMessageId = payload.initialMessage?.messageId
          const commitSeq = ++sequence
          pendingTurnsByThread.set(threadId, { runId, userMessageId })
          return sendExitSuccess(socket, id, {
            threadId,
            resumed: false,
            sequence: commitSeq,
            projection: {
              thread: { id: threadId, projectId: payload.projectId, title: payload.title },
              runs: [{ id: runId, threadId, userMessageId, status: 'queued' }],
              messages: []
            }
          })
        }
        if (tag === T3CODE_WS_METHODS.dispatchCommand) {
          stats.dispatchedCommands.push(payload)
          if (payload?.type === 'message.dispatch') {
            const runId = `run_${randomUUID().slice(0, 8)}`
            const commitSeq = ++sequence
            pendingTurnsByThread.set(payload.threadId, {
              runId,
              userMessageId: payload.messageId
            })
            return sendExitSuccess(socket, id, { sequence: commitSeq })
          }
          return sendExitFailure(socket, id, `Unsupported command type: ${payload?.type}`)
        }
        if (tag === T3CODE_WS_METHODS.subscribeThread) {
          const threadId = payload.threadId
          const sub = { socket, requestId: id }
          const list = activeSubscriptions.get(threadId) ?? []
          list.push(sub)
          activeSubscriptions.set(threadId, list)

          // Send initial snapshot + synchronized marker
          emitChunk(socket, id, [
            {
              kind: 'snapshot',
              snapshotSequence: sequence,
              projection: { thread: { id: threadId }, runs: [], messages: [], turnItems: [] }
            },
            { kind: 'synchronized' }
          ])

          const pending = pendingTurnsByThread.get(threadId)
          if (pending) {
            pendingTurnsByThread.delete(threadId)
            scheduleTurnStream(threadId, pending.runId, pending.userMessageId, sub)
          }
          return
        }
        if (tag === T3CODE_WS_METHODS.serverUpdateSettings) {
          stats.settingsPatches.push(payload)
          if (typeof config.onSettingsUpdate === 'function') {
            config.onSettingsUpdate(payload)
          }
          return sendExitSuccess(socket, id, { settings: payload?.patch ?? {} })
        }

        sendExitFailure(socket, id, `Unknown RPC tag: ${tag}`)
      },
      () => {
        sockets.delete(socket)
      }
    )
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    bearerToken: validBearerToken,
    pairingToken: validPairingToken,
    stats,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'podpost-t3-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ── Tests ────────────────────────────────────────────────────────────────────

test('offline degradation returns quickly (<= 500ms) without blocking when T3 Code is not running', async (t) => {
  const home = makeTempDir(t)
  // Pick a guaranteed closed ephemeral port
  const probe = http.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const closedPort = probe.address().port
  await new Promise((resolve) => probe.close(resolve))

  const adapter = new T3CodeAdapter({
    url: `http://127.0.0.1:${closedPort}`,
    homeDir: home,
    probeTimeoutMs: 350
  })

  const started = Date.now()
  const tree = await adapter.discoverTargets()
  const elapsed = Date.now() - started

  assert.equal(tree.available, false)
  assert.equal(tree.online, false)
  assert.equal(tree.reason, 'offline')
  assert.deepEqual(tree.projects, [])
  assert.deepEqual(tree.providers, [])
  assert.ok(elapsed <= 500, `Expected offline discovery <= 500ms, took ${elapsed}ms`)
})

test('runtime discovery reads live server-runtime.json and ignores stale dead PIDs', async (t) => {
  const home = makeTempDir(t)
  const userdata = join(home, '.t3', 'userdata')
  const devDir = join(home, '.t3', 'dev')
  mkdirSync(userdata, { recursive: true })
  mkdirSync(devDir, { recursive: true })

  // Stale PID in userdata
  writeFileSync(
    join(userdata, 'server-runtime.json'),
    JSON.stringify({
      version: 1,
      pid: 999999,
      port: 3999,
      origin: 'http://127.0.0.1:3999',
      startedAt: new Date().toISOString()
    })
  )
  // Live PID in dev
  writeFileSync(
    join(devDir, 'server-runtime.json'),
    JSON.stringify({
      version: 1,
      pid: process.pid,
      port: 3888,
      origin: 'http://127.0.0.1:3888',
      startedAt: new Date().toISOString()
    })
  )

  const candidates = collectDiscoveryCandidates({
    homeDir: home,
    env: {},
    isProcessAlive: (pid) => pid === process.pid
  })
  assert.equal(candidates[0].url, 'http://127.0.0.1:3888')
  assert.equal(candidates[0].source, 'runtime_file')
  assert.ok(!candidates.some((c) => c.url === 'http://127.0.0.1:3999'))
})

test('detects auth requirement, exchanges one-time pairing token via /oauth/token, and builds full Project -> Worktree -> Thread tree', async (t) => {
  const mock = await startMockT3Server()
  t.after(() => mock.close())

  // 1. Without token -> reports online=true, authenticated=false, actionable hint
  const unauthAdapter = new T3CodeAdapter({ url: mock.baseUrl, env: {} })
  const unauthTree = await unauthAdapter.discoverTargets()
  assert.equal(unauthTree.online, true)
  assert.equal(unauthTree.authenticated, false)
  assert.equal(unauthTree.available, false)
  assert.equal(unauthTree.reason, 'auth_required')
  assert.match(unauthTree.authHint ?? '', /PODPOST_T3CODE_TOKEN/)

  // 2. With one-time pairing token -> exchanges at POST /oauth/token -> full tree
  const pairedAdapter = new T3CodeAdapter({
    env: {
      PODPOST_T3CODE_URL: mock.baseUrl,
      PODPOST_T3CODE_TOKEN: mock.pairingToken
    }
  })
  const tree = await pairedAdapter.discoverTargets()
  assert.equal(mock.stats.tokenExchanges, 1)
  assert.equal(tree.available, true)
  assert.equal(tree.online, true)
  assert.equal(tree.authenticated, true)
  assert.equal(tree.environment?.environmentId, 'env_local_t3')

  // Providers discovered from server.getConfig
  assert.equal(tree.providers.length, 2)
  assert.deepEqual(
    tree.providers.map((p) => p.instanceId),
    ['claudeAgent', 'codex']
  )

  // Archived project excluded
  assert.equal(tree.projects.length, 1)
  const proj = tree.projects[0]
  assert.equal(proj.id, 'proj_alpha')
  assert.equal(proj.title, 'podpost-app')
  assert.equal(proj.canCreateThread, true)

  // Subagent thread excluded, 2 listed threads grouped under root and worktree
  assert.equal(proj.threads.length, 2)
  assert.equal(proj.worktrees.length, 3) // root + feat/t3code + feat/idle-wt
  const rootWt = proj.worktrees.find((w) => w.kind === 'root')
  assert.equal(rootWt?.branch, 'main')
  assert.equal(rootWt?.threads.length, 1)
  assert.equal(rootWt?.threads[0].id, 'thread_main_1')

  const featWt = proj.worktrees.find((w) => w.branch === 'feat/t3code')
  assert.equal(featWt?.kind, 'worktree')
  assert.equal(featWt?.threads.length, 1)
  assert.equal(featWt?.threads[0].id, 'thread_wt_1')
  assert.equal(featWt?.threads[0].busy, true)
})

test('rejects incompatible orchestration protocol versions cleanly', async (t) => {
  const mock = await startMockT3Server({ protocolVersion: 1 })
  t.after(() => mock.close())

  const adapter = new T3CodeAdapter({ url: mock.baseUrl, token: mock.bearerToken })
  const tree = await adapter.discoverTargets()
  assert.equal(tree.available, false)
  assert.equal(tree.reason, 'protocol_incompatible')
})

test('handoff to new T3 Code thread in a worktree streams turn deltas and auto-replies with Re: card', async (t) => {
  const mock = await startMockT3Server({
    turnBehavior: () => ({
      status: 'completed',
      streamDelta: true,
      text: 'Root cause identified in retry loop; patch verified with 12 passing tests.'
    })
  })
  t.after(() => mock.close())

  const adapter = new T3CodeAdapter({ url: mock.baseUrl, token: mock.bearerToken })
  const deliveries = []
  const statuses = []

  const result = await adapter.handoff({
    target: {
      kind: 'new_thread',
      projectId: 'proj_alpha',
      worktreePath: '/work/podpost-app/.worktrees/feat-t3code',
      branch: 'feat/t3code',
      providerInstanceId: 'codex'
    },
    cardId: 'card_101',
    peer: 'alice',
    card: {
      kind: 'todo',
      title: 'Fix retry loop race',
      content: 'Please inspect retry backoff under concurrent reconnects.',
      tags: ['bug', 'p1']
    },
    autoReply: true,
    deliverReply: (d) => {
      deliveries.push(d)
    },
    onStatus: (s) => {
      statuses.push(s.state)
    }
  })

  assert.equal(result.createdThread, true)
  assert.equal(result.turnStatus, 'completed')
  assert.equal(result.autoReplied, true)
  assert.equal(result.replySource, 'turn_completion_fallback')
  assert.match(result.replyText ?? '', /Root cause identified/)

  // Verify exact upstream orchestration.launchThread contract payload
  assert.equal(mock.stats.launchedInputs.length, 1)
  const launched = mock.stats.launchedInputs[0]
  assert.equal(launched.projectId, 'proj_alpha')
  assert.deepEqual(launched.modelSelection, { instanceId: 'codex', model: 'gpt-5.4' })
  assert.deepEqual(launched.workspaceStrategy, {
    type: 'existing_worktree',
    worktreePath: '/work/podpost-app/.worktrees/feat-t3code',
    branch: 'feat/t3code'
  })
  assert.match(launched.initialMessage.text, /podpost_reply/)
  assert.match(launched.initialMessage.text, /card_101/)

  // Allow loopback TCP socket to deliver the Interrupt frame sent on unsubscribe
  await new Promise((resolve) => setTimeout(resolve, 25))

  // Verify Effect RPC stream Ack & Interrupt were sent
  assert.ok(mock.stats.acksReceived >= 2, 'Client must send Ack frames for Effect RPC stream chunks')
  assert.ok(mock.stats.interruptsReceived >= 1, 'Client must send Interrupt on unsubscribe')

  // Verify delivered Re: card
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].cardId, 'card_101')
  assert.equal(deliveries[0].to, 'alice')
  assert.equal(deliveries[0].markHandled, true)
  assert.equal(deliveries[0].card.title, 'Re: Fix retry loop race')
  assert.deepEqual(deliveries[0].card.tags, ['agent-result', 't3code'])
  assert.equal(deliveries[0].origin.host, 't3code')
  assert.equal(deliveries[0].origin.agent, 'codex')
  assert.deepEqual(statuses, ['working', 'returned'])
})

test('handoff to existing T3 thread dispatches message.dispatch and skips duplicate Re: card when agent called podpost_reply', async (t) => {
  const mock = await startMockT3Server({
    turnBehavior: () => ({
      status: 'completed',
      text: 'Replied directly via podpost_reply.',
      mcpToolName: 'mcp__podpost__podpost_reply'
    })
  })
  t.after(() => mock.close())

  const adapter = new T3CodeAdapter({ url: mock.baseUrl, token: mock.bearerToken })
  const deliveries = []

  const result = await adapter.handoff({
    target: {
      kind: 'existing_thread',
      threadId: 'thread_wt_1',
      queueIfBusy: true
    },
    cardId: 'card_202',
    peer: 'bob',
    card: {
      kind: 'todo',
      title: 'Review API schema',
      content: 'Check backward compatibility for v0.5.0.',
      tags: ['review']
    },
    autoReply: true,
    deliverReply: (d) => {
      deliveries.push(d)
    }
  })

  assert.equal(result.createdThread, false)
  assert.equal(result.threadId, 'thread_wt_1')
  assert.equal(result.autoReplied, false)
  assert.equal(result.replySource, 'agent_mcp')
  assert.equal(deliveries.length, 0)

  assert.equal(mock.stats.dispatchedCommands.length, 1)
  const cmd = mock.stats.dispatchedCommands[0]
  assert.equal(cmd.type, 'message.dispatch')
  assert.equal(cmd.threadId, 'thread_wt_1')
  assert.deepEqual(cmd.dispatchMode, { type: 'queue_after_active' })
})

test('handoff reports failed turn cleanly without sending a false Re: card', async (t) => {
  const mock = await startMockT3Server({
    turnBehavior: () => ({
      status: 'failed',
      text: '',
      error: 'Provider exited with code 1'
    })
  })
  t.after(() => mock.close())

  const adapter = new T3CodeAdapter({ url: mock.baseUrl, token: mock.bearerToken })
  const deliveries = []
  const statuses = []

  const result = await adapter.handoff({
    target: { kind: 'existing_thread', threadId: 'thread_main_1' },
    cardId: 'card_303',
    card: { kind: 'todo', title: 'Run flaky test', content: 'Reproduce crash', tags: [] },
    autoReply: true,
    deliverReply: (d) => deliveries.push(d),
    onStatus: (s) => statuses.push(s.state)
  })

  assert.equal(result.turnStatus, 'failed')
  assert.equal(result.autoReplied, false)
  assert.match(result.error ?? '', /Provider exited/)
  assert.equal(deliveries.length, 0)
  assert.deepEqual(statuses, ['working', 'failed'])
})

test('group @Bot trigger launches a T3 Code thread for the project and posts conclusion back to the room', async (t) => {
  const mock = await startMockT3Server({
    turnBehavior: () => ({
      status: 'completed',
      text: 'Checked CI logs: failure is caused by a stale lockfile on Node 24.'
    })
  })
  t.after(() => mock.close())

  const adapter = new T3CodeAdapter({ url: mock.baseUrl, token: mock.bearerToken })
  const posted = []

  const result = await adapter.runBotTrigger({
    roomId: 'room_eng',
    roomName: 'Engineering',
    members: [
      { name: 'alice', kind: 'human', role: 'owner' },
      { name: 't3-ci-bot', kind: 'bot', owner: 'alice' }
    ],
    bot: {
      botId: 'bot_t3_ci',
      botName: 't3-ci-bot',
      projectId: 'proj_alpha',
      providerInstanceId: 'claudeAgent'
    },
    triggerMessage: {
      id: 'rmsg_1',
      from: 'alice',
      type: 'card',
      card: {
        kind: 'todo',
        title: 'CI broken on main',
        content: '@t3-ci-bot please diagnose the latest failure',
        tags: ['ci']
      },
      at: Date.now()
    },
    history: [
      {
        id: 'rmsg_0',
        from: 'bob',
        type: 'text',
        text: 'I merged the dependency bump 10 mins ago.',
        at: Date.now() - 600_000
      }
    ],
    postRoomReply: (reply) => {
      posted.push(reply)
    }
  })

  assert.equal(result.replied, true)
  assert.equal(result.replySource, 'turn_completion_fallback')
  assert.equal(result.turnStatus, 'completed')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].roomId, 'room_eng')
  assert.equal(posted[0].replyToMessageId, 'rmsg_1')
  assert.equal(posted[0].botId, 'bot_t3_ci')
  assert.equal(posted[0].card?.title, 'Re: CI broken on main')
  assert.match(posted[0].text, /stale lockfile/)

  const launchedPrompt = mock.stats.launchedInputs[0].initialMessage.text
  assert.match(launchedPrompt, /@t3-ci-bot/)
  assert.match(launchedPrompt, /dependency bump/)
})

test('context-mode handoff dispatches immediately without waiting for turn completion', async (t) => {
  const mock = await startMockT3Server()
  t.after(() => mock.close())

  const adapter = new T3CodeAdapter({ url: mock.baseUrl, token: mock.bearerToken })
  const statuses = []

  const result = await adapter.handoff({
    target: { kind: 'existing_thread', threadId: 'thread_main_1' },
    mode: 'context',
    autoReply: true, // Ignored in context mode
    peer: 'carol',
    card: {
      kind: 'info',
      title: 'Re: Architecture notes',
      content: 'FYI: we settled on Orchestration v2.',
      tags: ['notes']
    },
    onStatus: (s) => statuses.push(s.state)
  })

  assert.equal(result.mode, 'context')
  assert.equal(result.autoReply, false)
  assert.equal(result.autoReplied, false)
  assert.deepEqual(statuses, ['context'])
  assert.equal(mock.stats.dispatchedCommands.length, 1)
  assert.match(mock.stats.dispatchedCommands[0].text, /No reply to Podpost is required/)
})
