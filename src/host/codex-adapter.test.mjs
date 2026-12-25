import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CodexAdapter,
  CodexAdapterError,
  assertSafeOptionValue,
  assertSafePath,
  assertSafeSessionId,
  buildExecArgs,
  buildExecResumeArgs,
  buildInteractiveArgs,
  buildQueueArgs,
  codexCandidates,
  parseExecJsonl,
  resolveWindowsCmdTarget
} from './codex-adapter.ts'
import { resolveMcpEntry } from '../../plugins/codex/scripts/podpost-mcp.mjs'
import { checkUnreadCards } from '../../plugins/codex/scripts/podpost-unread-hook.mjs'

const require = createRequire(import.meta.url)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

function sandbox(t, prefix = 'podpost-codex-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Creates an executable mock `codex` script using Node (runs with shell: false). */
function createMockCodex(dir, body) {
  const file = join(dir, 'codex')
  const script = `#!${process.execPath}\n'use strict'\n${body}\n`
  writeFileSync(file, script, 'utf8')
  chmodSync(file, 0o755)
  return file
}

// ── 1. Cross-platform Binary Discovery ───────────────────────────────────────

test('codexCandidates discovers newest nvm Node bin, fnm, volta, and Homebrew on POSIX', (t) => {
  const home = sandbox(t)
  const nvmDir = join(home, '.nvm', 'versions', 'node')
  const fnmDir = join(home, '.fnm', 'node-versions')
  for (const v of ['v20.11.0', 'v24.14.0', 'v22.9.0']) {
    mkdirSync(join(nvmDir, v, 'bin'), { recursive: true })
  }
  mkdirSync(join(fnmDir, 'v24.1.0', 'installation', 'bin'), { recursive: true })

  const candidates = codexCandidates({
    home,
    platform: 'darwin',
    env: {
      PATH: '/custom/bin:/usr/bin',
      NVM_DIR: join(home, '.nvm'),
      FNM_DIR: join(home, '.fnm'),
      VOLTA_HOME: join(home, '.volta')
    }
  })

  const nvmBins = candidates.filter((c) => c.source === 'nvm').map((c) => c.bin)
  assert.deepEqual(nvmBins, [
    join(nvmDir, 'v24.14.0', 'bin', 'codex'),
    join(nvmDir, 'v22.9.0', 'bin', 'codex'),
    join(nvmDir, 'v20.11.0', 'bin', 'codex')
  ])
  assert.ok(candidates.some((c) => c.source === 'path' && c.bin === '/custom/bin/codex'))
  assert.ok(candidates.some((c) => c.source === 'fnm' && c.bin === join(fnmDir, 'v24.1.0', 'installation', 'bin', 'codex')))
  assert.ok(candidates.some((c) => c.source === 'volta' && c.bin === join(home, '.volta', 'bin', 'codex')))
  assert.ok(candidates.some((c) => c.source === 'homebrew' && c.bin === '/opt/homebrew/bin/codex'))
})

test('codexCandidates handles Windows .exe/.cmd, case-insensitive Path, and safe .cmd shim resolution', () => {
  const home = 'C:\\Users\\Alice'
  const candidates = codexCandidates({
    home,
    platform: 'win32',
    env: {
      Path: '"C:\\Tools\\Codex";D:\\Bin',
      APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      NVM_SYMLINK: 'C:\\Program Files\\nodejs'
    },
    readDir: () => []
  })

  assert.equal(candidates[0].bin, 'C:\\Tools\\Codex\\codex.exe')
  assert.equal(candidates[1].bin, 'C:\\Tools\\Codex\\codex.cmd')
  assert.ok(candidates.some((c) => c.bin === 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd'))
  assert.ok(candidates.some((c) => c.source === 'nvm' && c.bin === 'C:\\Program Files\\nodejs\\codex.exe'))

  const shimPath = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd'
  const expectedScript = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'
  const resolved = resolveWindowsCmdTarget(shimPath, {
    exists: (p) => p === expectedScript || p === 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\node.exe',
    readText: () => ''
  })
  assert.deepEqual(resolved, {
    bin: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\node.exe',
    prefixArgs: [expectedScript]
  })
})

// ── 2. SQLite + Rollout JSONL + Session Index + Config Discovery ─────────────

test('discoverTargets merges state_5.sqlite, rollout JSONL, session_index.jsonl, and config.toml workspaces', async (t) => {
  const root = sandbox(t)
  const home = join(root, 'home')
  const codexHome = join(home, '.codex')
  const binDir = join(root, 'bin')
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(binDir, { recursive: true })

  const mockBin = createMockCodex(binDir, `
    if (process.argv.includes('--version')) {
      process.stdout.write('codex-cli 0.175.0\\n')
      process.exit(0)
    }
    process.exit(1)
  `)

  // 1) Create real state_5.sqlite matching Codex 0.175.0 threads + project_roots schema
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(join(codexHome, 'state_5.sqlite'))
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      source TEXT NOT NULL,
      model_provider TEXT NOT NULL,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL,
      sandbox_policy TEXT NOT NULL,
      approval_mode TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      git_branch TEXT,
      created_at_ms INTEGER,
      updated_at_ms INTEGER,
      name TEXT,
      model TEXT
    );
    CREATE TABLE project_roots (
      project_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      path TEXT NOT NULL
    );
  `)
  db.prepare(`
    INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, archived, git_branch, created_at_ms, updated_at_ms, name, model)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    '019cc29d-6e29-79b2-94e1-2dfd2d0efc75',
    join(codexHome, 'sessions/2026/12/18/rollout-1.jsonl.zst'),
    1766000000, 1766001000, 'cli', 'openai', '/workspace/alpha', 'Original SQLite title', 'workspace-write', 'on-request', 0, 'feat/codex', 1766000000000, 1766001000000, null, 'gpt-5.4'
  )
  // Archived thread must be filtered out
  db.prepare(`
    INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, archived, git_branch, created_at_ms, updated_at_ms, name, model)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    '019cc29d-6e29-79b2-94e1-000000000000',
    join(codexHome, 'sessions/2026/12/18/rollout-archived.jsonl'),
    1765000000, 1765000000, 'cli', 'openai', '/workspace/alpha', 'Archived thread', 'workspace-write', 'on-request', 1, 'old', 1765000000000, 1765000000000, null, 'gpt-5.4'
  )
  db.prepare('INSERT INTO project_roots (project_id, position, path) VALUES (?, ?, ?)').run('proj-1', 0, '/workspace/alpha')
  db.close()

  // 2) Rename session in session_index.jsonl
  writeFileSync(
    join(codexHome, 'session_index.jsonl'),
    JSON.stringify({
      id: '019cc29d-6e29-79b2-94e1-2dfd2d0efc75',
      thread_name: 'Renamed Thread Title',
      updated_at: '2026-12-18T08:00:00.000Z'
    }) + '\n',
    'utf8'
  )

  // 3) Plain .jsonl rollout in another workspace not present in SQLite
  const rolloutDir = join(codexHome, 'sessions', '2026', '12', '18')
  mkdirSync(rolloutDir, { recursive: true })
  writeFileSync(
    join(rolloutDir, 'rollout-2026-12-18T07-00-00-019cc29d-1111-79b2-94e1-2dfd2d0efc75.jsonl'),
    [
      JSON.stringify({
        timestamp: '2026-12-18T07:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: '019cc29d-1111-79b2-94e1-2dfd2d0efc75',
          cwd: '/workspace/beta',
          source: 'vscode',
          git: { branch: 'main' }
        }
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Fix build pipeline warnings' }
      })
    ].join('\n') + '\n',
    'utf8'
  )

  // 4) Trusted project in config.toml with zero sessions yet
  writeFileSync(
    join(codexHome, 'config.toml'),
    '[projects."/workspace/gamma"]\ntrust_level = "trusted"\n',
    'utf8'
  )

  const adapter = new CodexAdapter({
    codexBin: mockBin,
    codexHome,
    home,
    platform: process.platform
  })
  const discovery = await adapter.discoverTargets(true)

  assert.equal(discovery.available, true)
  assert.equal(discovery.cli.version, '0.175.0')
  assert.equal(discovery.sessions.length, 2)

  const alphaSession = discovery.sessions.find((s) => s.id === '019cc29d-6e29-79b2-94e1-2dfd2d0efc75')
  assert.ok(alphaSession)
  assert.equal(alphaSession.title, 'Renamed Thread Title')
  assert.equal(alphaSession.branch, 'feat/codex')
  assert.equal(alphaSession.cwd, '/workspace/alpha')

  const betaSession = discovery.sessions.find((s) => s.id === '019cc29d-1111-79b2-94e1-2dfd2d0efc75')
  assert.ok(betaSession)
  assert.equal(betaSession.title, 'Fix build pipeline warnings')
  assert.equal(betaSession.branch, 'main')

  const wsCwds = discovery.workspaces.map((w) => w.cwd)
  assert.ok(wsCwds.includes('/workspace/alpha'))
  assert.ok(wsCwds.includes('/workspace/beta'))
  assert.ok(wsCwds.includes('/workspace/gamma'))
  assert.equal(discovery.workspaces.find((w) => w.cwd === '/workspace/gamma')?.sessionCount, 0)
})

// ── 3. Existing Session Handoff (`codex queue` + `exec resume` fallback) ────

test('handoff delivers card to existing Codex session via codex queue with safe argv', async (t) => {
  const root = sandbox(t)
  const binDir = join(root, 'bin')
  const recordFile = join(root, 'invocations.json')
  mkdirSync(binDir, { recursive: true })

  const mockBin = createMockCodex(binDir, `
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    if (args.includes('--version')) {
      process.stdout.write('codex-cli 0.175.0\\n')
      process.exit(0)
    }
    fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ args }), 'utf8')
    process.exit(0)
  `)

  const adapter = new CodexAdapter({ codexBin: mockBin, codexHome: join(root, '.codex'), home: root })
  const sessionId = '019cc29d-6e29-79b2-94e1-2dfd2d0efc75'
  const res = await adapter.handoff({
    mode: 'existing',
    sessionId,
    cwd: root,
    autoReply: true,
    card: {
      id: 'card-42',
      title: '--weird-flag-title $(whoami)',
      content: 'Investigate flaky retry logic in worker.ts',
      tags: ['bug', 'p1']
    }
  })

  assert.equal(res.ok, true)
  assert.equal(res.method, 'queue')
  assert.equal(res.delivered, true)
  assert.equal(res.sessionId, sessionId)

  const recorded = JSON.parse(readFileSync(recordFile, 'utf8'))
  assert.equal(recorded.args[0], 'queue')
  assert.equal(recorded.args[1], `--thread=${sessionId}`)
  assert.ok(recorded.args[2].startsWith('--message='))
  assert.ok(recorded.args[2].includes('--weird-flag-title $(whoami)'))
  assert.ok(recorded.args[2].includes('podpost_reply'))
  assert.ok(recorded.args.includes('--resume'))
  assert.deepEqual(recorded.args.slice(-2), ['-C', root])
})

test('handoff falls back to codex exec resume when codex queue fails, and triggers autoReply fallback', async (t) => {
  const root = sandbox(t)
  const binDir = join(root, 'bin')
  const logFile = join(root, 'calls.jsonl')
  mkdirSync(binDir, { recursive: true })

  const mockBin = createMockCodex(binDir, `
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    if (args.includes('--version')) {
      process.stdout.write('codex-cli 0.175.0\\n')
      process.exit(0)
    }
    if (args[0] === 'queue') {
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: 'queue', args }) + '\\n')
      process.stderr.write('Error: daemon unavailable\\n')
      process.exit(1)
    }
    if (args[0] === 'exec' && args[1] === 'resume') {
      const stdin = fs.readFileSync(0, 'utf8')
      const outIdx = args.indexOf('-o')
      if (outIdx !== -1 && args[outIdx + 1]) {
        fs.writeFileSync(args[outIdx + 1], 'Fixed the retry race condition and verified unit tests.', 'utf8')
      }
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: 'exec-resume', args, stdin }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '019cc29d-6e29-79b2-94e1-2dfd2d0efc75' }) + '\\n')
      process.exit(0)
    }
    process.exit(2)
  `)

  const fallbackReplies = []
  const adapter = new CodexAdapter({ codexBin: mockBin, codexHome: join(root, '.codex'), home: root })
  const res = await adapter.handoff({
    mode: 'existing',
    sessionId: '019cc29d-6e29-79b2-94e1-2dfd2d0efc75',
    cwd: root,
    autoReply: true,
    card: {
      id: 'card-77',
      roomId: 'room-ops',
      title: 'Fix retry race',
      content: 'Please patch the retry race condition.'
    },
    sendFallbackReply: async (payload) => { fallbackReplies.push(payload) }
  })

  assert.equal(res.ok, true)
  assert.equal(res.method, 'exec-resume')
  assert.equal(res.fallbackReplied, true)
  assert.equal(res.mcpReplied, false)
  assert.equal(res.finalMessage, 'Fixed the retry race condition and verified unit tests.')
  assert.ok(res.warnings?.[0].includes('fell back to codex exec resume'))

  assert.equal(fallbackReplies.length, 1)
  assert.deepEqual(fallbackReplies[0], {
    cardId: 'card-77',
    roomId: 'room-ops',
    title: 'Re: Fix retry race',
    content: 'Fixed the retry race condition and verified unit tests.',
    tags: ['agent-result'],
    markHandled: true
  })

  const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(calls.length, 2)
  assert.equal(calls[1].cmd, 'exec-resume')
  assert.deepEqual(calls[1].args.slice(-3), ['--', '019cc29d-6e29-79b2-94e1-2dfd2d0efc75', '-'])
  assert.ok(calls[1].stdin.includes('Fix retry race'))
})

// ── 4. New Session Handoff (`codex exec`) + MCP Auto-Reply Deduplication ────

test('new-exec handoff skips fallback reply when model already called podpost_reply via MCP', async (t) => {
  const root = sandbox(t)
  const binDir = join(root, 'bin')
  mkdirSync(binDir, { recursive: true })

  const mockBin = createMockCodex(binDir, `
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    if (args.includes('--version')) {
      process.stdout.write('codex-cli 0.175.0\\n')
      process.exit(0)
    }
    const outIdx = args.indexOf('-o')
    if (outIdx !== -1 && args[outIdx + 1]) {
      fs.writeFileSync(args[outIdx + 1], 'Done and replied via MCP.', 'utf8')
    }
    process.stdout.write([
      JSON.stringify({ type: 'thread.started', thread_id: '019cc29d-9999-79b2-94e1-2dfd2d0efc75' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'podpost_reply', status: 'completed' } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done and replied via MCP.' } })
    ].join('\\n') + '\\n')
    process.exit(0)
  `)

  let fallbackCalled = false
  const adapter = new CodexAdapter({ codexBin: mockBin, codexHome: join(root, '.codex'), home: root })
  const res = await adapter.handoff({
    mode: 'new-exec',
    cwd: root,
    autoReply: true,
    sandbox: 'workspace-write',
    card: {
      id: 'card-88',
      title: 'Audit logs',
      content: 'Check audit log formatting.'
    },
    sendFallbackReply: async () => { fallbackCalled = true }
  })

  assert.equal(res.ok, true)
  assert.equal(res.method, 'exec')
  assert.equal(res.sessionId, '019cc29d-9999-79b2-94e1-2dfd2d0efc75')
  assert.equal(res.mcpReplied, true)
  assert.equal(res.fallbackReplied, false)
  assert.equal(fallbackCalled, false)
})

test('new-exec handoff sends fallback Re: card when model skips MCP reply, respects detectMcpReply and contextOnly', async (t) => {
  const root = sandbox(t)
  const binDir = join(root, 'bin')
  mkdirSync(binDir, { recursive: true })

  const mockBin = createMockCodex(binDir, `
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    if (args.includes('--version')) {
      process.stdout.write('codex-cli 0.175.0\\n')
      process.exit(0)
    }
    const outIdx = args.indexOf('-o')
    if (outIdx !== -1 && args[outIdx + 1]) {
      fs.writeFileSync(args[outIdx + 1], 'Verified API schema and updated validation.', 'utf8')
    }
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '019cc29d-aaaa-79b2-94e1-2dfd2d0efc75' }) + '\\n')
    process.exit(0)
  `)

  const adapter = new CodexAdapter({ codexBin: mockBin, codexHome: join(root, '.codex'), home: root })

  // A) autoReply=true and model did not call MCP -> adapter sends fallback Re: card
  const sent = []
  const resFallback = await adapter.handoff({
    mode: 'new-exec',
    cwd: root,
    autoReply: true,
    card: { id: 'card-101', title: 'Validate schema', content: 'Check payload validation.' },
    sendFallbackReply: async (payload) => { sent.push(payload) }
  })
  assert.equal(resFallback.ok, true)
  assert.equal(resFallback.fallbackReplied, true)
  assert.equal(resFallback.mcpReplied, false)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].title, 'Re: Validate schema')
  assert.equal(sent[0].markHandled, true)

  // B) detectMcpReply reports reply already landed -> skip duplicate fallback
  let dupCalled = false
  const resDetected = await adapter.handoff({
    mode: 'new-exec',
    cwd: root,
    autoReply: true,
    card: { id: 'card-102', title: 'Already replied', content: 'Body' },
    detectMcpReply: async (id) => id === 'card-102',
    sendFallbackReply: async () => { dupCalled = true }
  })
  assert.equal(resDetected.mcpReplied, true)
  assert.equal(resDetected.fallbackReplied, false)
  assert.equal(dupCalled, false)

  // C) contextOnly=true -> never sends fallback reply
  let ctxCalled = false
  const resContext = await adapter.handoff({
    mode: 'new-exec',
    cwd: root,
    autoReply: true,
    contextOnly: true,
    card: { id: 'card-103', title: 'Re: Prior notes', content: 'Context only' },
    sendFallbackReply: async () => { ctxCalled = true }
  })
  assert.equal(resContext.fallbackReplied, false)
  assert.equal(ctxCalled, false)
})

test('new-interactive handoff passes safe argv to interactive launcher', async (t) => {
  const root = sandbox(t)
  const binDir = join(root, 'bin')
  mkdirSync(binDir, { recursive: true })

  const mockBin = createMockCodex(binDir, `
    if (process.argv.includes('--version')) {
      process.stdout.write('codex-cli 0.175.0\\n')
      process.exit(0)
    }
    process.exit(0)
  `)

  let capturedSpec = null
  const adapter = new CodexAdapter({
    codexBin: mockBin,
    codexHome: join(root, '.codex'),
    home: root,
    launchInteractive: async (spec) => {
      capturedSpec = spec
      return { pid: 43210, launched: true }
    }
  })

  const res = await adapter.handoff({
    mode: 'new-interactive',
    cwd: root,
    model: 'gpt-5.4',
    card: { title: 'Interactive debug', content: 'Inspect failing test' }
  })

  assert.equal(res.ok, true)
  assert.equal(res.method, 'interactive')
  assert.equal(res.pid, 43210)
  assert.equal(capturedSpec.bin, mockBin)
  assert.deepEqual(capturedSpec.args.slice(0, 5), ['-C', root, '-m', 'gpt-5.4', '--'])
  assert.ok(capturedSpec.args[5].includes('Interactive debug'))
})

// ── 5. Group @Bot Auto-Trigger (`runBotTrigger`) ─────────────────────────────

test('runBotTrigger executes codex exec in workspace and posts reply back to room', async (t) => {
  const root = sandbox(t)
  const binDir = join(root, 'bin')
  const stdinDump = join(root, 'bot-stdin.txt')
  mkdirSync(binDir, { recursive: true })

  const mockBin = createMockCodex(binDir, `
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    if (args.includes('--version')) {
      process.stdout.write('codex-cli 0.175.0\\n')
      process.exit(0)
    }
    fs.writeFileSync(${JSON.stringify(stdinDump)}, fs.readFileSync(0, 'utf8'), 'utf8')
    const outIdx = args.indexOf('-o')
    if (outIdx !== -1 && args[outIdx + 1]) {
      fs.writeFileSync(args[outIdx + 1], 'Build green: all 14 tests passed on release branch.', 'utf8')
    }
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '019cc29d-bbbb-79b2-94e1-2dfd2d0efc75' }) + '\\n')
    process.exit(0)
  `)

  const posted = []
  const adapter = new CodexAdapter({ codexBin: mockBin, codexHome: join(root, '.codex'), home: root })
  const result = await adapter.runBotTrigger({
    triggerId: 'trg-1',
    roomId: 'room-release',
    roomName: 'Release Squad',
    botName: 'CodexBot',
    cwd: root,
    members: ['alice(owner)', 'CodexBot(Bot)'],
    message: { id: 'msg-10', from: 'alice', at: Date.now(), text: '@CodexBot please check build status' },
    history: [
      { id: 'msg-9', from: 'bob', at: Date.now() - 5000, text: 'Pushed hotfix commit' }
    ],
    sendRoomReply: async (payload) => { posted.push(payload) }
  })

  assert.equal(result.ok, true)
  assert.equal(result.replied, true)
  assert.equal(result.replyText, 'Build green: all 14 tests passed on release branch.')
  assert.equal(result.sessionId, '019cc29d-bbbb-79b2-94e1-2dfd2d0efc75')
  assert.deepEqual(posted, [{
    roomId: 'room-release',
    replyToMessageId: 'msg-10',
    triggerId: 'trg-1',
    botName: 'CodexBot',
    text: 'Build green: all 14 tests passed on release branch.'
  }])

  const promptText = readFileSync(stdinDump, 'utf8')
  assert.ok(promptText.includes('@CodexBot'))
  assert.ok(promptText.includes('Do NOT @-mention other Bots'))
  assert.ok(promptText.includes('Pushed hotfix commit'))
})

// ── 6. Security: Argument Injection & Input Validation ───────────────────────

test('validation rejects option injection, path traversal, and malformed arguments', () => {
  for (const badId of ['', '  ', '--last', '-C', 'id with spaces', 'abc\ndef', '../escape', 'abc;rm -rf /', 'id\0null']) {
    assert.throws(() => assertSafeSessionId(badId), (err) => err instanceof CodexAdapterError && err.code === 'invalid_session_id')
  }
  assert.equal(assertSafeSessionId('019cc29d-6e29-79b2-94e1-2dfd2d0efc75'), '019cc29d-6e29-79b2-94e1-2dfd2d0efc75')

  for (const badPath of ['', 'relative/path', '--cd', '/tmp/a\0b', '/tmp/a\nb']) {
    assert.throws(() => assertSafePath(badPath, 'darwin'), (err) => err instanceof CodexAdapterError && err.code === 'invalid_path')
  }
  assert.equal(assertSafePath('/workspace/repo', 'darwin'), '/workspace/repo')
  assert.equal(assertSafePath('C:\\Projects\\Repo', 'win32'), 'C:\\Projects\\Repo')

  assert.throws(() => assertSafeOptionValue('model', '--dangerously-bypass'), CodexAdapterError)
  assert.throws(() => buildExecArgs({ cwd: '/tmp', outputFile: '/tmp/out.txt', sandbox: 'evil-mode' }), CodexAdapterError)

  const qArgs = buildQueueArgs({
    sessionId: '019cc29d-6e29-79b2-94e1-2dfd2d0efc75',
    message: '--dangerously-bypass-approvals-and-sandbox',
    cwd: '/tmp/repo',
    platform: 'darwin'
  })
  assert.equal(qArgs[2], '--message=--dangerously-bypass-approvals-and-sandbox')

  const rArgs = buildExecResumeArgs({
    sessionId: '019cc29d-6e29-79b2-94e1-2dfd2d0efc75',
    outputFile: '/tmp/out.txt',
    platform: 'darwin'
  })
  assert.deepEqual(rArgs.slice(-3), ['--', '019cc29d-6e29-79b2-94e1-2dfd2d0efc75', '-'])

  const iArgs = buildInteractiveArgs({
    cwd: '/tmp/repo',
    prompt: '--not-a-flag',
    platform: 'darwin'
  })
  assert.deepEqual(iArgs.slice(-2), ['--', '--not-a-flag'])
})

test('parseExecJsonl detects failed podpost_reply tool calls as not replied', () => {
  const parsed = parseExecJsonl([
    JSON.stringify({ type: 'thread.started', thread_id: 'tid-1' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'podpost_reply', status: 'failed', is_error: true } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Fallback summary' } })
  ].join('\n'))
  assert.equal(parsed.sessionId, 'tid-1')
  assert.equal(parsed.mcpReplied, false)
  assert.equal(parsed.lastAgentMessage, 'Fallback summary')
})

// ── 7. Plugin Launcher & Unread Hook Verification ────────────────────────────

test('plugin MCP launcher resolves agent/mcp.js via repo, marketplace config, and managed runtime', (t) => {
  const root = sandbox(t)
  const home = join(root, 'home')
  const codexHome = join(home, '.codex')
  const podpostHome = join(home, '.podpost')
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(join(podpostHome, 'mcp'), { recursive: true })

  // 1) Repo checkout default
  assert.equal(resolveMcpEntry({ env: {}, home }), join(repoRoot, 'agent', 'mcp.js'))

  // 2) Marketplace config.toml resolution from an isolated plugin cache dir
  writeFileSync(join(codexHome, 'config.toml'), `[marketplaces.podpost]\nsource_type = "local"\nsource = ${JSON.stringify(repoRoot)}\n`, 'utf8')
  const fakeCacheScripts = join(codexHome, 'plugins', 'cache', 'podpost', 'podpost', '0.5.0', 'scripts')
  mkdirSync(fakeCacheScripts, { recursive: true })
  assert.equal(
    resolveMcpEntry({ env: { CODEX_HOME: codexHome }, home, scriptDir: fakeCacheScripts }),
    join(repoRoot, 'agent', 'mcp.js')
  )

  // 3) Managed ~/.podpost/mcp/mcp.js fallback when marketplace config is absent
  const managedMcp = join(podpostHome, 'mcp', 'mcp.js')
  writeFileSync(managedMcp, '// managed launcher\n', 'utf8')
  assert.equal(
    resolveMcpEntry({ env: { CODEX_HOME: join(root, 'empty-codex'), PODPOST_HOME: podpostHome }, home, scriptDir: fakeCacheScripts }),
    managedMcp
  )
})

test('unread hook prints reminder for open cards and fails silently on network errors', async (t) => {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/messages?inbox=open') && req.headers.authorization === 'Bearer tok-123') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        cards: [{ id: 'c-1', card: { title: 'Review PR #99' } }, { id: 'c-2', card: { title: 'Deploy notes' } }]
      }))
      return
    }
    res.writeHead(401)
    res.end()
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  t.after(() => server.close())
  const { port } = server.address()

  const reminder = await checkUnreadCards({
    env: { PODPOST_URL: `http://127.0.0.1:${port}`, PODPOST_TOKEN: 'tok-123' }
  })
  assert.ok(reminder?.includes('2 unread inbox cards'))
  assert.ok(reminder?.includes('Review PR #99'))

  // Missing creds -> silent null
  assert.equal(await checkUnreadCards({ env: {}, home: sandbox(t) }), null)

  // Unreachable server -> silent null
  assert.equal(
    await checkUnreadCards({
      env: { PODPOST_URL: 'http://127.0.0.1:1', PODPOST_TOKEN: 'tok-123' },
      timeoutMs: 250
    }),
    null
  )
})

// ── 8. Real local Codex CLI Plugin Installation Smoke Test (Isolated HOME) ──

test('real local codex CLI installs, lists, loads MCP, and removes podpost plugin in isolated CODEX_HOME', (t) => {
  const candidates = codexCandidates({ home: process.env.HOME, env: process.env })
  const codexBin = candidates.find((c) => existsSync(c.bin))?.bin
  if (!codexBin) {
    t.skip('No local codex binary installed')
    return
  }
  const versionCheck = spawnSync(codexBin, ['--version'], { encoding: 'utf8', timeout: 5000, shell: false })
  if (versionCheck.status !== 0 || !/codex/i.test(versionCheck.stdout + versionCheck.stderr)) {
    t.skip('Local codex binary not runnable')
    return
  }

  const isoHome = sandbox(t, 'podpost-codex-iso-')
  const isoCodexHome = join(isoHome, '.codex')
  mkdirSync(isoCodexHome, { recursive: true })
  const env = { ...process.env, HOME: isoHome, CODEX_HOME: isoCodexHome }

  const run = (args) => {
    const res = spawnSync(codexBin, args, { env, encoding: 'utf8', timeout: 15_000, shell: false })
    assert.equal(res.status, 0, `codex ${args.join(' ')} failed: ${res.stderr || res.stdout}`)
    return JSON.parse(res.stdout)
  }

  const addedMarketplace = run(['plugin', 'marketplace', 'add', repoRoot, '--json'])
  assert.equal(addedMarketplace.marketplaceName, 'podpost')

  const repoVersion = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version
  const available = run(['plugin', 'list', '--marketplace', 'podpost', '--available', '--json'])
  assert.ok(available.available.some((p) => p.pluginId === 'podpost@podpost' && p.version === repoVersion))

  const installed = run(['plugin', 'add', 'podpost@podpost', '--json'])
  assert.equal(installed.pluginId, 'podpost@podpost')
  assert.ok(existsSync(join(installed.installedPath, '.codex-plugin', 'plugin.json')))
  assert.ok(existsSync(join(installed.installedPath, '.mcp.json')))
  assert.ok(existsSync(join(installed.installedPath, 'skills', 'podpost', 'SKILL.md')))
  assert.ok(existsSync(join(installed.installedPath, 'hooks', 'hooks.json')))

  const listed = run(['plugin', 'list', '--marketplace', 'podpost', '--json'])
  assert.ok(listed.installed.some((p) => p.pluginId === 'podpost@podpost' && p.enabled === true))

  const mcpServers = run(['mcp', 'list', '--json'])
  const podpostMcp = mcpServers.find((s) => s.name === 'podpost')
  assert.ok(podpostMcp, 'podpost MCP server should be exposed by installed Codex plugin')
  assert.equal(podpostMcp.enabled, true)
  assert.equal(podpostMcp.transport.command, 'node')

  // Verify the cached plugin MCP launcher actually boots agent/mcp.js and answers JSON-RPC initialize + tools/list
  const rpcInput = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  ].join('\n') + '\n'
  const rpcProc = spawnSync(process.execPath, podpostMcp.transport.args, {
    cwd: podpostMcp.transport.cwd,
    env,
    input: rpcInput,
    encoding: 'utf8',
    timeout: 10_000,
    shell: false
  })
  assert.equal(rpcProc.status, 0, `cached MCP launcher failed: ${rpcProc.stderr}`)
  const rpcLines = rpcProc.stdout.trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(rpcLines[0].result.serverInfo.name, 'podpost')
  assert.ok(rpcLines[1].result.tools.some((tool) => tool.name === 'podpost_inbox'))
  assert.ok(rpcLines[1].result.tools.some((tool) => tool.name === 'podpost_reply'))

  const removed = run(['plugin', 'remove', 'podpost@podpost', '--json'])
  assert.equal(removed.pluginId, 'podpost@podpost')
})
