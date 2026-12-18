import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ClaudeCodeAdapter,
  assertValidSessionId,
  buildBotTriggerPrompt,
  buildCardHandoffPrompt,
  buildClaudeInteractiveArgs,
  buildClaudePrintArgs,
  buildTerminalLaunchSpec,
  detectClaudeCli,
  discoverClaudeTargets,
  isValidSessionId,
  parseClaudeJsonOutput,
  parseSessionJsonl
} from './claude-code-adapter.ts'

const require = createRequire(import.meta.url)
const hookModule = require('../../hooks/session-start.js')
const hookScriptPath = fileURLToPath(new URL('../../hooks/session-start.js', import.meta.url))

function makeSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'podpost-claude-adapter-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function createFakeExecutable(dir, name, scriptBody) {
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, name)
  writeFileSync(filePath, `#!${process.execPath}\n${scriptBody}\n`, 'utf8')
  chmodSync(filePath, 0o755)
  return filePath
}

test('isValidSessionId and assertValidSessionId block flag injection and traversal', () => {
  const valid = [
    '99f07577-ce19-48e6-96be-8ac72bed8d23',
    'session_2026.01-alpha',
    'abc123'
  ]
  for (const id of valid) {
    assert.equal(isValidSessionId(id), true)
    assert.equal(assertValidSessionId(id), id)
  }

  const invalid = [
    '',
    '   ',
    '-p',
    '--resume',
    '--dangerously-skip-permissions',
    '../secret',
    'abc..def',
    'abc;rm -rf /',
    'abc def',
    'abc\ndef',
    ' 99f07577-ce19-48e6-96be-8ac72bed8d23',
    'a'.repeat(129)
  ]
  for (const bad of invalid) {
    assert.equal(isValidSessionId(bad), false, `expected invalid: ${JSON.stringify(bad)}`)
    assert.throws(() => assertValidSessionId(bad), { code: 'invalid_session_id' })
  }
})

test('detectClaudeCli finds CLI across PATH, ~/.local/bin, and Windows .cmd/.exe', t => {
  const root = makeSandbox(t)
  const localBin = join(root, '.local', 'bin')
  const fakeClaude = createFakeExecutable(
    localBin,
    'claude',
    `if (process.argv.includes('--version')) { process.stdout.write('2.1.332 (Claude Code)\\n'); process.exit(0) }`
  )

  const detected = detectClaudeCli({
    platform: 'linux',
    homeDir: root,
    env: { PATH: '/nonexistent-dir-only' },
    includeSystemDirs: false,
    probeVersion: true
  })
  assert.equal(detected.available, true)
  assert.equal(detected.executablePath, fakeClaude)
  assert.equal(detected.version, '2.1.332 (Claude Code)')

  const missing = detectClaudeCli({
    platform: 'linux',
    homeDir: join(root, 'empty-home'),
    env: { PATH: join(root, 'empty-bin') },
    includeSystemDirs: false,
    probeVersion: false
  })
  assert.equal(missing.available, false)
  assert.equal(missing.executablePath, null)

  // Windows .cmd discovery in APPDATA\npm (simulated with authentic Windows paths)
  const expectedWinCmd = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\claude.cmd'
  const winDetected = detectClaudeCli({
    platform: 'win32',
    homeDir: 'C:\\Users\\alice',
    env: { PATH: '', APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
    probeVersion: false,
    isFileExecutable: candidate => candidate.toLowerCase() === expectedWinCmd.toLowerCase()
  })
  assert.equal(winDetected.available, true)
  assert.equal(winDetected.executablePath, expectedWinCmd)

  // Windows .exe discovery takes priority over .cmd when both exist
  const expectedWinExe = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\claude.exe'
  const winExeDetected = detectClaudeCli({
    platform: 'win32',
    homeDir: 'C:\\Users\\alice',
    env: { PATH: '', APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
    probeVersion: false,
    isFileExecutable: candidate =>
      candidate.toLowerCase() === expectedWinExe.toLowerCase() ||
      candidate.toLowerCase() === expectedWinCmd.toLowerCase()
  })
  assert.equal(winExeDetected.available, true)
  assert.equal(winExeDetected.executablePath, expectedWinExe)
})

test('discoverClaudeTargets scans projects, extracts metadata, handles large JSONL, and filters deleted cwds', t => {
  const root = makeSandbox(t)
  const repoA = join(root, 'workspace', 'repo-alpha')
  const repoB = join(root, 'workspace', 'repo-beta')
  const extraRepo = join(root, 'workspace', 'repo-fresh')
  const deletedRepo = join(root, 'workspace', 'repo-deleted')
  mkdirSync(join(repoA, '.git'), { recursive: true })
  writeFileSync(join(repoA, '.git', 'HEAD'), 'ref: refs/heads/feat/v050\n')
  mkdirSync(repoB, { recursive: true })
  mkdirSync(extraRepo, { recursive: true })

  const claudeDir = join(root, '.claude')
  const projA = join(claudeDir, 'projects', '-tmp-repo-alpha')
  const projB = join(claudeDir, 'projects', '-tmp-repo-beta')
  const projGone = join(claudeDir, 'projects', '-tmp-repo-deleted')
  mkdirSync(projA, { recursive: true })
  mkdirSync(projB, { recursive: true })
  mkdirSync(projGone, { recursive: true })

  const sid1 = '11111111-1111-4111-8111-111111111111'
  const sid2 = '22222222-2222-4222-8222-222222222222'
  const sidLarge = '33333333-3333-4333-8333-333333333333'
  const sidGone = '44444444-4444-4444-8444-444444444444'

  writeFileSync(
    join(projA, `${sid1}.jsonl`),
    [
      JSON.stringify({
        type: 'user',
        cwd: repoA,
        sessionId: sid1,
        gitBranch: 'feat/v050',
        timestamp: '2026-12-18T08:00:00.000Z',
        message: { role: 'user', content: 'Investigate auth timeout' }
      }),
      JSON.stringify({
        type: 'assistant',
        cwd: repoA,
        sessionId: sid1,
        timestamp: '2026-12-18T08:02:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Checking auth middleware.' }] }
      }),
      JSON.stringify({
        type: 'ai-title',
        sessionId: sid1,
        aiTitle: 'Auth timeout investigation'
      }),
      JSON.stringify({
        type: 'custom-title',
        sessionId: sid1,
        customTitle: 'Fix auth timeout in gateway'
      })
    ].join('\n') + '\n'
  )

  writeFileSync(
    join(projB, `${sid2}.jsonl`),
    [
      JSON.stringify({
        type: 'user',
        cwd: repoB,
        sessionId: sid2,
        timestamp: '2026-12-18T07:00:00.000Z',
        message: { role: 'user', content: 'Refactor panel tabs' }
      })
    ].join('\n') + '\n'
  )

  // Create a >300 KiB JSONL file to exercise head+tail parsing.
  const paddingLine = JSON.stringify({ type: 'progress', data: 'x'.repeat(2048) })
  const bigLines = [
    JSON.stringify({
      type: 'user',
      cwd: repoA,
      sessionId: sidLarge,
      timestamp: '2026-12-18T06:00:00.000Z',
      message: { role: 'user', content: 'Large session start' }
    }),
    ...Array.from({ length: 160 }, () => paddingLine),
    JSON.stringify({
      type: 'ai-title',
      sessionId: sidLarge,
      aiTitle: 'Recovered title from tail of large JSONL'
    }),
    JSON.stringify({
      type: 'assistant',
      cwd: repoA,
      sessionId: sidLarge,
      timestamp: '2026-12-18T09:00:00.000Z',
      message: { role: 'assistant', content: 'Done' }
    })
  ]
  writeFileSync(join(projA, `${sidLarge}.jsonl`), bigLines.join('\n') + '\n')

  writeFileSync(
    join(projGone, `${sidGone}.jsonl`),
    JSON.stringify({
      type: 'user',
      cwd: deletedRepo,
      sessionId: sidGone,
      timestamp: '2026-12-18T10:00:00.000Z',
      message: { role: 'user', content: 'Should be filtered out' }
    }) + '\n'
  )

  const fakeBin = createFakeExecutable(join(root, 'bin'), 'claude', 'process.exit(0)')
  const discovery = discoverClaudeTargets({
    homeDir: root,
    claudeConfigDir: claudeDir,
    cliPath: fakeBin,
    extraWorkspaces: [extraRepo, deletedRepo],
    probeVersion: false
  })

  assert.equal(discovery.hostId, 'claude-code')
  assert.equal(discovery.cli.available, true)
  // deletedRepo must be filtered out from both sessions and projects
  assert.equal(discovery.sessions.some(s => s.sessionId === sidGone), false)
  assert.equal(discovery.projects.some(p => p.cwd === deletedRepo), false)
  assert.equal(discovery.projects.length, 3)

  const parsedLarge = discovery.sessions.find(s => s.sessionId === sidLarge)
  assert.ok(parsedLarge)
  assert.equal(parsedLarge.title, 'Recovered title from tail of large JSONL')
  assert.equal(parsedLarge.gitBranch, 'feat/v050')

  const parsed1 = discovery.sessions.find(s => s.sessionId === sid1)
  assert.ok(parsed1)
  assert.equal(parsed1.title, 'Fix auth timeout in gateway')
  assert.equal(parsed1.gitBranch, 'feat/v050')

  assert.ok(discovery.targets.some(item => item.kind === 'new-session' && item.cwd === extraRepo))
  assert.ok(discovery.targets.some(item => item.kind === 'resume-session' && item.sessionId === sid1))
})

test('handoff executes real mock claude subprocess for new and --resume sessions with autoReply fallback', async t => {
  const root = makeSandbox(t)
  const repoDir = join(root, 'repo')
  mkdirSync(repoDir, { recursive: true })
  const logFile = join(root, 'invocation.json')

  const fakeClaude = createFakeExecutable(
    join(root, 'bin'),
    'claude',
    `
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin, cwd: process.cwd() }));
const resumeIdx = args.indexOf('--resume');
const sid = resumeIdx >= 0 ? args[resumeIdx + 1] : 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const mode = process.env.MOCK_CLAUDE_MODE || 'host-reply';
if (mode === 'mcp-replied') {
  process.stdout.write(JSON.stringify({
    session_id: sid,
    result: 'Replied directly via podpost_reply.',
    tool_uses: [{ name: 'mcp__podpost__podpost_reply', is_error: false }]
  }));
} else if (mode === 'fail') {
  process.stderr.write('simulated cli failure');
  process.exit(1);
} else {
  process.stdout.write(JSON.stringify({
    session_id: sid,
    result: 'Root cause identified in retry loop; unit test added and passing.'
  }));
}
`
  )

  const postedReplies = []
  const adapter = new ClaudeCodeAdapter({
    homeDir: root,
    cliPath: fakeClaude,
    env: { ...process.env, MOCK_CLAUDE_MODE: 'host-reply' },
    replyClient: {
      async reply(input) {
        postedReplies.push(input)
        return { messageId: 'msg_re_001', handled: 'ok', status: 'ok' }
      }
    }
  })

  // 1. New session + host autoReply fallback
  const newRes = await adapter.handoff({
    cardId: 'card_101',
    roomId: 'room_42',
    from: 'alice',
    card: { title: 'Investigate retry spike', content: 'Seeing 502 retries after deploy', kind: 'todo', tags: ['backend'] },
    cwd: repoDir,
    executionMode: 'background',
    autoReply: true,
    model: 'sonnet',
    permissionMode: 'acceptEdits'
  })

  assert.equal(newRes.ok, true)
  assert.equal(newRes.resumed, false)
  assert.equal(newRes.sessionId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  assert.equal(newRes.replyStatus, 'replied_by_host')
  assert.equal(newRes.replyMessageId, 'msg_re_001')
  assert.equal(postedReplies.length, 1)
  assert.deepEqual(postedReplies[0], {
    id: 'card_101',
    roomId: 'room_42',
    text: 'Root cause identified in retry loop; unit test added and passing.'
  })

  // 2. Resume existing session with validated UUID
  const resumeId = '55555555-6666-4777-8888-999999999999'
  const resumeRes = await adapter.handoff({
    cardId: 'card_102',
    card: { title: 'Follow-up check', content: 'Please verify logs' },
    cwd: repoDir,
    sessionId: resumeId,
    executionMode: 'background',
    autoReply: false
  })
  assert.equal(resumeRes.ok, true)
  assert.equal(resumeRes.resumed, true)
  assert.equal(resumeRes.sessionId, resumeId)
  assert.equal(resumeRes.replyStatus, 'skipped')
  assert.equal(postedReplies.length, 1)

  // Verify exact argv passed to subprocess
  const recorded = JSON.parse(require('node:fs').readFileSync(logFile, 'utf8'))
  assert.equal(recorded.args[0], '-p')
  assert.ok(recorded.args.includes('--resume'))
  assert.equal(recorded.args[recorded.args.indexOf('--resume') + 1], resumeId)
  assert.ok(recorded.stdin.includes('card_102'))

  // 3. When agent already called podpost_reply via MCP, host does NOT post a duplicate reply
  const mcpAdapter = new ClaudeCodeAdapter({
    homeDir: root,
    cliPath: fakeClaude,
    env: { ...process.env, MOCK_CLAUDE_MODE: 'mcp-replied' },
    replyClient: {
      async reply(input) {
        postedReplies.push(input)
        return { messageId: 'should_not_happen' }
      }
    }
  })
  const mcpRes = await mcpAdapter.handoff({
    cardId: 'card_103',
    card: { title: 'Check metrics', content: 'Confirm p99' },
    cwd: repoDir,
    executionMode: 'background',
    autoReply: true
  })
  assert.equal(mcpRes.ok, true)
  assert.equal(mcpRes.replyStatus, 'replied_by_agent')
  assert.equal(postedReplies.length, 1)

  // 4. Malicious sessionId is rejected before spawning anything
  await assert.rejects(
    () =>
      adapter.handoff({
        cardId: 'card_bad',
        card: { title: 'Inject', content: 'Nope' },
        cwd: repoDir,
        sessionId: '--dangerously-skip-permissions'
      }),
    { code: 'invalid_session_id' }
  )
})

test('handoff interactive mode builds safe cross-platform terminal launch specs without script injection', async t => {
  const root = makeSandbox(t)
  const repoDir = join(root, 'repo with spaces')
  mkdirSync(repoDir, { recursive: true })
  const fakeClaude = createFakeExecutable(join(root, 'bin'), 'claude', 'process.exit(0)')

  // macOS AppleScript passes shell line strictly via argv, never interpolated into script text
  const macSpec = buildTerminalLaunchSpec({
    platform: 'darwin',
    claudeBin: fakeClaude,
    claudeArgs: ['--resume', '11111111-1111-4111-8111-111111111111', '--', 'Prompt with "quotes" & $(whoami)'],
    cwd: repoDir,
    terminalApp: 'iterm',
    hasItermApp: true
  })
  assert.equal(macSpec.terminalApp, 'iterm')
  assert.equal(macSpec.command, '/usr/bin/osascript')
  assert.equal(macSpec.args[0], '-e')
  assert.ok(macSpec.args[1].includes('on run argv'))
  assert.equal(macSpec.args[1].includes('whoami'), false)
  assert.equal(macSpec.args[2], '--')
  assert.ok(macSpec.args[3].includes("'Prompt with \"quotes\" & $(whoami)'"))

  // Linux gnome-terminal uses direct argv array
  const linuxTermDir = join(root, 'linux-bin')
  createFakeExecutable(linuxTermDir, 'gnome-terminal', 'process.exit(0)')
  const linuxSpec = buildTerminalLaunchSpec({
    platform: 'linux',
    claudeBin: fakeClaude,
    claudeArgs: ['--resume', 'session-1'],
    cwd: repoDir,
    terminalApp: 'auto',
    env: { PATH: linuxTermDir }
  })
  assert.equal(linuxSpec.terminalApp, 'gnome-terminal')
  assert.deepEqual(linuxSpec.args, ['--working-directory', repoDir, '--', fakeClaude, '--resume', 'session-1'])

  // Windows Terminal uses direct argv array
  const winBin = join(root, 'win-bin')
  mkdirSync(winBin, { recursive: true })
  writeFileSync(join(winBin, 'wt.exe'), '', 'utf8')
  const winSpec = buildTerminalLaunchSpec({
    platform: 'win32',
    claudeBin: 'C:\\tools\\claude.exe',
    claudeArgs: ['--resume', 'session-1'],
    cwd: 'C:\\work\\project',
    terminalApp: 'wt',
    env: { PATH: winBin }
  })
  assert.equal(winSpec.terminalApp, 'wt')
  assert.deepEqual(winSpec.args, ['-d', 'C:\\work\\project', 'C:\\tools\\claude.exe', '--resume', 'session-1'])

  // Adapter interactive handoff invokes spawnDetached
  const spawned = []
  const adapter = new ClaudeCodeAdapter({
    platform: 'darwin',
    homeDir: root,
    cliPath: fakeClaude,
    spawnDetached: async opts => {
      spawned.push(opts)
      return { pid: 42424 }
    }
  })
  const res = await adapter.handoff({
    cardId: 'card_interactive',
    card: { title: 'Interactive debug', content: 'Open session' },
    cwd: repoDir,
    executionMode: 'interactive',
    terminalApp: 'terminal'
  })
  assert.equal(res.ok, true)
  assert.equal(res.executionMode, 'interactive')
  assert.equal(res.terminalApp, 'terminal')
  assert.equal(res.pid, 42424)
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].command, '/usr/bin/osascript')
})

test('runBotTrigger executes workspace bot in background and delivers room reply', async t => {
  const root = makeSandbox(t)
  const repoDir = join(root, 'bot-workspace')
  mkdirSync(repoDir, { recursive: true })
  const fakeClaude = createFakeExecutable(join(root, 'bin'), 'claude', 'process.exit(0)')

  const roomReplies = []
  let capturedRun = null
  const adapter = new ClaudeCodeAdapter({
    homeDir: root,
    cliPath: fakeClaude,
    runProcess: async opts => {
      capturedRun = opts
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          session_id: '77777777-7777-4777-8777-777777777777',
          result: 'Build is green: 58/58 tests pass on main.'
        }),
        stderr: '',
        timedOut: false
      }
    },
    roomReplyClient: {
      async sendRoomReply(input) {
        roomReplies.push(input)
        return { messageId: 'room_msg_99' }
      }
    }
  })

  const res = await adapter.runBotTrigger(
    {
      botId: 'bot_build_1',
      botName: 'Build Bot',
      cwd: repoDir,
      model: 'sonnet',
      systemPrompt: 'Keep replies concise.'
    },
    {
      roomId: 'room_release',
      roomName: 'Release Ops',
      messageId: 'msg_trigger_1',
      requestedBy: 'bob',
      text: '@Build Bot please check latest test status',
      history: [{ from: 'alice', at: Date.UTC(2026, 11, 18, 7, 0, 0), text: 'Pushed hotfix' }]
    }
  )

  assert.equal(res.ok, true)
  assert.equal(res.delivered, true)
  assert.equal(res.replyMessageId, 'room_msg_99')
  assert.equal(res.sessionId, '77777777-7777-4777-8777-777777777777')
  assert.equal(roomReplies.length, 1)
  assert.equal(roomReplies[0].roomId, 'room_release')
  assert.equal(roomReplies[0].replyToMessageId, 'msg_trigger_1')
  assert.ok(capturedRun.stdinText.includes('Do NOT @mention other Bots'))
  assert.ok(capturedRun.args.includes('--append-system-prompt'))
})

test('buildClaudePrintArgs and buildClaudeInteractiveArgs validate flags strictly', () => {
  const args = buildClaudePrintArgs({
    sessionId: 'abc-123',
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Bash(git status)'],
    pluginDir: '/opt/podpost',
    prompt: '--leading-dash-prompt'
  })
  assert.deepEqual(args, [
    '-p',
    '--output-format',
    'json',
    '--resume',
    'abc-123',
    '--model',
    'sonnet',
    '--permission-mode',
    'acceptEdits',
    '--allowedTools',
    'Read',
    'Bash(git status)',
    '--plugin-dir',
    '/opt/podpost',
    '--',
    '--leading-dash-prompt'
  ])

  const interactive = buildClaudeInteractiveArgs({ sessionId: 'abc-123', prompt: 'Hello' })
  assert.deepEqual(interactive, ['--resume', 'abc-123', '--', 'Hello'])

  assert.throws(() => buildClaudePrintArgs({ model: '--bad' }), { code: 'invalid_model' })
  assert.throws(() => buildClaudePrintArgs({ permissionMode: 'bogus' }), { code: 'invalid_permission_mode' })
  assert.throws(() => buildClaudePrintArgs({ allowedTools: ['--evil'] }), { code: 'invalid_allowed_tools' })
})

test('parseClaudeJsonOutput handles JSON, MCP tool detection, errors, and plain text', () => {
  const json = parseClaudeJsonOutput(JSON.stringify({ session_id: 'abc-1', result: ' All good ' }))
  assert.deepEqual(json, { text: 'All good', sessionId: 'abc-1', isError: false, repliedViaMcp: false })

  const withMcp = parseClaudeJsonOutput(
    JSON.stringify({
      session_id: 'abc-2',
      result: 'Sent',
      messages: [{ content: [{ type: 'tool_use', name: 'mcp__podpost__podpost_reply' }] }]
    })
  )
  assert.equal(withMcp.repliedViaMcp, true)

  const plain = parseClaudeJsonOutput('Plain text answer\n')
  assert.deepEqual(plain, { text: 'Plain text answer', sessionId: null, isError: false, repliedViaMcp: false })
})

test('SessionStart hook stays silent when unauthenticated, reminds on unhandled cards, and aborts hung servers <= 1.5s', async t => {
  const root = makeSandbox(t)

  // 1. Unauthenticated -> silent exit 0
  const unauthRun = spawnSync(process.execPath, [hookScriptPath], {
    env: { HOME: root, PATH: process.env.PATH },
    encoding: 'utf8',
    timeout: 3000
  })
  assert.equal(unauthRun.status, 0)
  assert.equal(unauthRun.stdout, '')
  assert.equal(unauthRun.stderr, '')

  // 2. Unhandled cards + unread rooms -> single crisp line
  const summary = await hookModule.checkPendingSummary({
    config: { url: 'http://127.0.0.1:9999', token: 'tok' },
    fetchImpl: async url => {
      if (url.includes('/api/messages')) {
        return {
          ok: true,
          async text() {
            return JSON.stringify({
              cards: [
                { id: 'c1', card: { kind: 'todo', title: 'Fix bug' } },
                { id: 'c2', card: { kind: 'info', title: 'FYI' } }
              ]
            })
          }
        }
      }
      return {
        ok: true,
        async text() {
          return JSON.stringify({ rooms: [{ id: 'r1', unreadCount: 3 }] })
        }
      }
    }
  })
  assert.equal(summary.totalCards, 2)
  assert.equal(summary.todoCards, 1)
  assert.equal(summary.unreadRooms, 1)
  assert.equal(
    summary.line,
    '📬 Podpost: 2 unhandled cards (1 todo) & 1 unread room waiting — run /podpost:inbox or /podpost:panel'
  )

  // 3. Hung server -> exits 0 silently well within 1.5s budget
  const hangingServer = http.createServer((_req, _res) => {
    // Intentionally never reply to simulate stalled network.
  })
  await new Promise(resolve => hangingServer.listen(0, '127.0.0.1', resolve))
  t.after(() => hangingServer.close())
  const { port } = hangingServer.address()

  const started = Date.now()
  const hungRun = spawnSync(process.execPath, [hookScriptPath], {
    env: {
      HOME: root,
      PATH: process.env.PATH,
      PODPOST_URL: `http://127.0.0.1:${port}`,
      PODPOST_TOKEN: 'dummy-token'
    },
    encoding: 'utf8',
    timeout: 4000
  })
  const elapsed = Date.now() - started
  assert.equal(hungRun.status, 0)
  assert.equal(hungRun.stdout, '')
  assert.equal(hungRun.stderr, '')
  assert.ok(elapsed < 2200, `expected hook to time out quickly, took ${elapsed}ms`)
})
