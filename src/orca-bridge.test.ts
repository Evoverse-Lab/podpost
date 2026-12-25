// OrcaBridge over an injected spawn: no test touches the real orca CLI.
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { JsonValue } from 'orca/worker'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import {
  buildTree,
  OrcaBridge,
  OrcaBridgeError,
  IdentityPicker,
  OrcaCli,
  OrcaIdentity,
  OrcaTreeSource,
  clearOrcaProbeCache,
  handoffText,
  orcaCandidates,
  resolveOrcaCli,
  STALL_MS,
  type SpawnLike,
  type SpawnResult
} from './orca-bridge'
import type { OrcaHandoff, OrcaHost, OrcaTree } from './protocol'
import { HANDOFF_CARD_LIMIT } from './card-text'

const ok = (result: unknown) => ({ stdout: JSON.stringify({ ok: true, result }), code: 0, timedOut: false })
const fail = (code: string) => ({ stdout: JSON.stringify({ ok: false, error: { code, message: code } }), code: 0, timedOut: false })

type Route = (args: string[]) => SpawnResult | undefined
/** A fake CLI: the first route that answers wins; calls are recorded without `--json`. */
function fakeCli(...routes: Route[]) {
  const calls: string[][] = []
  const files: Record<string, string> = {}
  const spawn: SpawnLike = async (_bin, args, timeoutMs) => {
    assert.equal(args.at(-1), '--json', 'every call adds --json')
    const plain = args.slice(0, -1)
    calls.push(plain)
    for (const flag of ['--body-file', '--spec-file']) {
      const i = plain.indexOf(flag)
      if (i >= 0) files[flag] = await readFile(plain[i + 1]!, 'utf8')
    }
    for (const route of routes) {
      const out = route(plain)
      if (out) return out
    }
    if (timeoutMs < 0) throw new Error('unreachable')
    return fail('unrouted')
  }
  return { cli: new OrcaCli(spawn, 'orca'), calls, files }
}
/** An assert.rejects matcher for one OrcaBridgeError code. */
const codeIs = (code: string) => (error: unknown) => error instanceof OrcaBridgeError && error.code === code
const is = (...prefix: string[]) => (args: string[]) => prefix.every((part, i) => args[i] === part)
/** Prefix plus exact length: tells a local command from its `--environment` variant. */
const exact = (...parts: string[]) => (args: string[]) => args.length === parts.length && is(...parts)(args)
const on = (match: (args: string[]) => boolean, result: unknown): Route => (args) => (match(args) ? ok(result) : undefined)

function memoryStorage(seed: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...seed }
  return { data, get: async (key: string) => data[key] ?? null, set: async (key: string, value: JsonValue) => void (data[key] = value) }
}

const CARD = { kind: 'todo' as const, title: '整理接口', content: '把 v2 接口列出来', tags: ['api'] }
const HANDLE = 'term_identity'
/** A folder workspace that can host the identity terminal; tree tests use their own. */
const HOME = 'id:folder:testhome'
const identityRoutes = [
  on(is('terminal', 'list'), { terminals: [{ handle: HANDLE, connected: true }] }),
  on(is('worktree', 'list'), { worktrees: [{ id: 'folder:testhome', hostId: 'local', workspaceKind: 'folder', displayName: 'Bots', path: '/bots' }] }),
  on(is('worktree', 'ps'), { worktrees: [{ worktreeId: 'folder:testhome', hostId: 'local', workspaceKind: 'folder', botHome: true, path: '/bots' }] }),
  on(is('orchestration', 'run-current'), { runId: 'run_podpost', objective: 'Podpost 交接回信' }),
  on(is('orchestration', 'run-create'), { runId: 'run_podpost' }),
  on(is('orchestration', 'run-use'), { runId: 'run_podpost' })
]

function bridgeWith(routes: Route[], options: { home?: string; now?: () => number; me?: string | null; probeOrca?: (bin: string) => Promise<{ ok: boolean; reason?: string }>; before?: Route[] } = {}) {
  const fake = fakeCli(...(options.before ?? []), ...identityRoutes, ...routes)
  const storage = memoryStorage({ 'orca-identity': HANDLE })
  const changed: OrcaHandoff[] = []
  const lines: string[] = []
  const delivered: OrcaHandoff[] = []
  const bridge = new OrcaBridge({
    cli: fake.cli,
    home: options.home,
    storage,
    log: () => {},
    me: () => (options.me === undefined ? 'me' : options.me),
    now: options.now,
    changed: (h) => changed.push(h),
    systemLine: async (_thread, text) => void lines.push(text),
    markHandled: async () => {},
    deliver: async (_owner, h) => void delivered.push(h),
    treeChanged: () => {},
    probeOrca: options.probeOrca ?? (async () => ({ ok: true }))
  })
  return { ...fake, bridge, storage, changed, lines, delivered }
}

test('JSON ok:false with exit 0 is a failure', async () => {
  const { cli } = fakeCli(() => fail('no_active_sender_terminal'))
  await assert.rejects(cli.run(['orchestration', 'check']), codeIs('no_active_sender_terminal'))
})

test('timeouts, non-JSON output and the timeout budget', async () => {
  const budgets: number[] = []
  const timedOut = new OrcaCli(async (_b, _a, ms) => (budgets.push(ms), { stdout: '', code: null, timedOut: true }), 'orca')
  await assert.rejects(timedOut.run(['bot', 'list']), codeIs('timeout'))
  await assert.rejects(timedOut.run(['worktree', 'ps'], { remote: true }), codeIs('timeout'))
  assert.deepEqual(budgets, [15_000, 45_000])
  const noise = new OrcaCli(async () => ({ stdout: 'warn\n{"ok":true,"result":{"x":1}}\n', code: 1, timedOut: false }), 'orca')
  assert.deepEqual(await noise.run(['x']), { x: 1 }, 'exit code is ignored when ok is true')
  const garbage = new OrcaCli(async () => ({ stdout: 'oops', code: 0, timedOut: false }), 'orca')
  await assert.rejects(garbage.run(['x']), codeIs('bad_output'))
})

test('CLI candidates: orca-ide before orca, /usr/bin/orca always last', () => {
  const bins = orcaCandidates({
    env: { PATH: '/usr/bin' },
    exists: () => true,
    execPath: '',
    resourcesPath: '',
    home: '/tmp/podpost-fixture',
    platform: 'linux'
  }).map((item) => item.bin)
  assert(bins.indexOf('/usr/bin/orca-ide') >= 0, 'orca-ide is a candidate')
  assert(bins.indexOf('/usr/bin/orca-ide') < bins.indexOf('/usr/bin/orca'), 'orca-ide first')
  assert.equal(bins.at(-1), '/usr/bin/orca', '/usr/bin/orca last')
})

test('CLI identity: a GNOME screen reader at /usr/bin/orca is skipped for orca-ide', async () => {
  const exists = (path: string) => path === '/usr/bin/orca' || path === '/usr/bin/orca-ide'
  const probe = async (bin: string) =>
    bin === '/usr/bin/orca-ide'
      ? { ok: true }
      : { ok: false, reason: '输出不是 JSON，不是 Orca 的命令行（可能是 GNOME 屏幕阅读器）' }
  const resolved = await resolveOrcaCli({
    env: { PATH: '/usr/bin' },
    exists,
    execPath: '',
    resourcesPath: '',
    home: '/tmp/podpost-fixture',
    platform: 'linux',
    probe,
    force: true
  })
  assert.equal(resolved.info.bin, '/usr/bin/orca-ide')
  assert.equal(resolved.info.source, 'path')
  assert(resolved.skipped.some((item) => item.bin === '/usr/bin/orca' && /GNOME/.test(item.reason)), 'skip reason kept')
})

test('CLI identity: a failing manual path is reported, a later candidate still wins', async () => {
  const exists = (path: string) => path === '/bad/orca' || path === '/good/orca'
  const probe = async (bin: string) => (bin === '/good/orca' ? { ok: true } : { ok: false, reason: '输出不是 JSON' })
  const resolved = await resolveOrcaCli({
    setting: '/bad/orca',
    env: { PATH: '/good' },
    exists,
    execPath: '',
    resourcesPath: '',
    home: '',
    platform: 'linux',
    probe,
    force: true
  })
  assert.equal(resolved.info.bin, '/good/orca')
  assert.equal(resolved.manual?.valid, false)
  assert.match(resolved.manual?.reason ?? '', /JSON/)
  assert(resolved.skipped.some((item) => item.bin === '/bad/orca' && item.source === 'setting'))
})

test('CLI identity: a valid manual path wins', async () => {
  const resolved = await resolveOrcaCli({
    setting: '/good/orca',
    env: { PATH: '' },
    exists: (path) => path === '/good/orca',
    execPath: '',
    resourcesPath: '',
    home: '',
    platform: 'linux',
    probe: async () => ({ ok: true }),
    force: true
  })
  assert.deepEqual(resolved.info, { bin: '/good/orca', source: 'setting', found: true })
  assert.equal(resolved.manual?.valid, true)
})

test('CLI identity: probe results are cached per path', async () => {
  let calls = 0
  const options = {
    setting: '/cache/orca',
    env: { PATH: '' },
    exists: (path: string) => path === '/cache/orca',
    execPath: '',
    resourcesPath: '',
    home: '',
    platform: 'linux',
    probe: async () => { calls += 1; return { ok: true } },
    force: true
  }
  await resolveOrcaCli(options)
  await resolveOrcaCli({ ...options, force: false })
  assert.equal(calls, 1)
})



test('identity: a live stored handle is reused, a dead one is replaced once', async () => {
  const live = fakeCli(on(is('terminal', 'list'), { terminals: [{ handle: 'term_a', connected: true }] }))
  const kept = memoryStorage({ 'orca-identity': 'term_a' })
  assert.equal(await new OrcaIdentity(live.cli, kept, async () => HOME).handle(), 'term_a')
  assert.ok(!live.calls.some(is('terminal', 'create')), 'no new terminal')

  const dead = fakeCli(on(is('terminal', 'list'), { terminals: [] }), on(is('terminal', 'create'), { terminal: { handle: 'term_b' } }))
  const stale = memoryStorage({ 'orca-identity': 'term_a' })
  const identity = new OrcaIdentity(dead.cli, stale, async () => HOME)
  assert.equal(await identity.handle(), 'term_b')
  assert.equal(await identity.handle(), 'term_b')
  assert.equal(stale.data['orca-identity'], 'term_b')
  assert.deepEqual(dead.calls.filter(is('terminal', 'create')), [
    ['terminal', 'create', '--worktree', HOME, '--title', 'Podpost', '--keep-open']
  ])
})

test('identity: a handoff Run is bound and reused', async () => {
  const fake = fakeCli(...identityRoutes)
  const storage = memoryStorage({ 'orca-identity': HANDLE })
  const identity = new OrcaIdentity(fake.cli, storage, async () => HOME)
  assert.equal(await identity.run(), 'run_podpost')
  assert.equal(storage.data['orca-identity-run'], 'run_podpost')
  assert.equal(await identity.run(), 'run_podpost', 'cached per process')
  assert.deepEqual(fake.calls.filter(is('orchestration', 'run-create')), [
    ['orchestration', 'run-create', '--from', HANDLE, '--objective', 'Podpost 交接回信']
  ])
  assert.deepEqual(fake.calls.filter(is('orchestration', 'run-use')), [
    ['orchestration', 'run-use', '--id', 'run_podpost', '--from', HANDLE]
  ])
  // A fresh process resumes the saved Run instead of creating another one.
  const next = new OrcaIdentity(fake.cli, storage, async () => HOME)
  assert.equal(await next.run(), 'run_podpost')
  assert.equal(fake.calls.filter(is('orchestration', 'run-create')).length, 1)
})

test('identity: a remote mirror of the Podpost Run is read while it is current', async () => {
  const fake = fakeCli(
    on(is('orchestration', 'run-current'), { runId: 'run_mirror', objective: 'Podpost 交接回信' }),
    ...identityRoutes
  )
  const identity = new OrcaIdentity(fake.cli, memoryStorage({ 'orca-identity': HANDLE }), async () => HOME)
  assert.equal(await identity.currentRun(), 'run_mirror')
  assert.ok(!fake.calls.some(is('orchestration', 'run-create')), 'a mirror needs no new Run')
  assert.ok(!fake.calls.some(is('orchestration', 'run-use')), 'and no rebind')
})

test('identity: a current Run that is not Podpost is never read', async () => {
  const fake = fakeCli(
    on(is('orchestration', 'run-current'), { runId: 'run_other', objective: '别人的任务' }),
    ...identityRoutes
  )
  const identity = new OrcaIdentity(fake.cli, memoryStorage({ 'orca-identity': HANDLE }), async () => HOME)
  assert.equal(await identity.currentRun(), 'run_podpost', 'falls back to the Podpost Run')
  assert.ok(fake.calls.some(is('orchestration', 'run-create')))
})

test('identity: an unreadable terminal list never creates a terminal', async () => {
  const down = fakeCli(() => fail('runtime_unavailable'))
  const identity = new OrcaIdentity(down.cli, memoryStorage({ 'orca-identity': 'term_a' }), async () => HOME)
  await assert.rejects(identity.handle())
  assert.ok(!down.calls.some(is('terminal', 'create')))
})

test('tree: repo list is the project skeleton, ps activity decides bot ownership, unowned keeps every project', () => {
  const local: OrcaHost = { kind: 'local' }
  const cloud: OrcaHost = { kind: 'remote', environment: 'cloud' }
  const tree = buildTree({
    bots: [
      { raw: { name: 'demo-bot', agent: 'claude', specialty: '插件' }, host: local },
      { raw: { name: 'demo-bot', agent: 'codex' }, host: cloud },
      { raw: { agent: 'x' }, host: local }
    ],
    projects: [
      { raw: { id: 'r1', displayName: 'ctx-desk', kind: 'git' }, host: local },
      { raw: { id: 'r2', displayName: 'other', kind: 'git' }, host: local },
      { raw: { id: 'r8', displayName: 'idle', kind: 'git' }, host: local },
      { raw: { id: 'r9', displayName: 'lx', kind: 'git' }, host: cloud }
    ],
    workspaces: [
      // ps-only folder workspace: the bot home, which worktree list does not carry.
      { raw: { worktreeId: 'folder:home', workspaceKind: 'folder-workspace', displayName: 'demo-bot', path: '/bots', repoId: 'folder-workspace:1', repo: 'Bots' }, host: local, activity: { bot: 'demo-bot', botHome: true } },
      {
        raw: { id: 'r1::/w/a', projectId: 'repo:r1', repoId: 'r1', displayName: 'a', path: '/w/a', branch: 'refs/heads/a' },
        host: local,
        activity: {
          worktreeId: 'r1::/w/a', bot: 'demo-bot',
          agents: [{ address: 'term_1', agentType: 'codex', state: 'working', taskTitle: 't' }, { address: 'orca_session_id:s', paneKey: 'structworker_9', state: 'weird' }]
        }
      },
      { raw: { id: 'r2::/x', projectId: 'repo:r2', repoId: 'r2', displayName: 'x', path: '/x' }, host: local },
      { raw: { id: 'r9::/c', repoId: 'r9', displayName: 'c', path: '/c' }, host: cloud, activity: { worktreeId: 'r9::/c', bot: 'demo-bot', agents: [{ address: 'term_r', state: 'done' }] } },
      // a project repo list knows but the cloud bot does not claim.
      { raw: { id: 'r7::/d', repoId: 'r7', repo: 'robots', displayName: 'd', path: '/d' }, host: cloud },
      { raw: { displayName: 'no id' }, host: local }
    ],
    unreachable: ['remote-a', 'remote-a'],
    home: 'id:folder:home',
    at: 5
  })
  assert.equal(tree.bots.length, 2, 'nameless bot dropped')
  const [localBot, remoteBot] = tree.bots
  assert.equal(localBot!.self, true)
  assert.equal(remoteBot!.self, false)
  assert.deepEqual(localBot!.projects.map((p) => [p.id, p.name, p.workspaces.map((w) => w.selector)]), [
    ['r1', 'ctx-desk', ['id:r1::/w/a']],
    [null, '文件夹', ['id:folder:home']]
  ])
  const ws = localBot!.projects[0]!.workspaces[0]!
  assert.equal(ws.branch, 'a')
  assert.equal(ws.kind, 'worktree', 'repo kind git')
  assert.deepEqual(ws.agents, [
    { agent: 'codex', state: 'working', title: 't', terminalId: 'term_1', handle: 'term_1', worker: false },
    { agent: 'unknown', state: 'idle', terminalId: null, handle: 'orca_session_id:s', worker: true }
  ])
  assert.equal(remoteBot!.projects[0]!.workspaces[0]!.agents[0]!.terminalId, null, 'remote terminals take no typing')
  assert.deepEqual(tree.unowned.map((p) => [p.id, p.name, p.workspaces.map((w) => w.selector)]), [
    ['r2', 'other', ['id:r2::/x']],
    ['r8', 'idle', []],
    ['r7', 'robots · cloud', ['id:r7::/d']]
  ])
  assert.deepEqual(tree.unowned[0]!.workspaces[0]!.agents, [], 'no ps row: idle, no agents')
  assert.deepEqual(tree.unreachable, ['remote-a'])
})

const timeout = { stdout: '', code: null as number | null, timedOut: true }
const failOn = (match: (args: string[]) => boolean, code: string) => (args: string[]) => (match(args) ? fail(code) : undefined)

test('tree source: repo list supplies every project, a ps failure keeps bots and projects and never marks the host unreachable', async () => {
  const fake = fakeCli(
    on(is('environment', 'list'), { environments: [{ name: 'remote-a' }, { name: 'dead' }] }),
    on(is('bot', 'list', '--environment', 'remote-a'), { bots: [{ name: 'remote-a daily', agent: 'codex', specialty: '运维' }] }),
    (args) => (is('bot', 'list', '--environment', 'dead')(args) ? timeout : undefined),
    on(exact('bot', 'list'), { bots: [{ name: 'demo-bot', agent: 'claude' }], unreachable: [{ name: 'remote-a' }] }),
    on(is('repo', 'list', '--environment', 'remote-a'), {
      repos: [
        { id: 'hr1', displayName: 'robots', kind: 'folder' },
        { id: 'hr2', displayName: 'vision', kind: 'folder' },
        { id: 'hr3', displayName: 'vision', kind: 'folder' }
      ]
    }),
    (args) => (is('repo', 'list', '--environment', 'dead')(args) ? timeout : undefined),
    on(exact('repo', 'list'), { repos: [{ id: 'r1', displayName: 'ctx-desk', kind: 'git' }, { id: 'r2', displayName: 'quiet', kind: 'git' }] }),
    on(is('worktree', 'list', '--limit', '500', '--environment', 'remote-a'), { worktrees: [{ id: 'hr1::/tmp/podpost-fixture/robots', repoId: 'hr1', displayName: 'robots', path: '/tmp/podpost-fixture/robots' }] }),
    on(exact('worktree', 'list', '--limit', '500'), { worktrees: [{ id: 'r1::/a', projectId: 'repo:r1', repoId: 'r1', displayName: 'a', path: '/a' }] }),
    on(is('worktree', 'ps', '--since', '7d', '--environment', 'remote-a'), () => timeout),
    on(exact('worktree', 'ps', '--since', '7d'), {
      worktrees: [
        { worktreeId: 'r1::/a', hostId: 'local', bot: 'demo-bot', agents: [{ address: 'term_1', state: 'working' }] },
        { worktreeId: 'folder:remote-b', hostId: 'runtime:abc', bot: 'remote-a daily' }
      ]
    })
  )
  const source = new OrcaTreeSource(fake.cli, 'id:folder:treehome', () => 1000, () => {})
  const tree = await source.get()
  await source.activitySettled()
  const filled = await source.get()
  assert.deepEqual(tree.unreachable, ['dead'], 'ps never makes a host unreachable, and only bot+repo both failing does')
  assert.deepEqual(filled.bots.map((b) => [b.name, b.host]), [
    ['demo-bot', { kind: 'local' }],
    ['remote-a daily', { kind: 'remote', environment: 'remote-a' }]
  ], 'remote-a bot kept although its ps timed out')
  assert.deepEqual(filled.bots[0]!.projects.map((p) => [p.name, p.workspaces.map((w) => w.selector)]), [['ctx-desk', ['id:r1::/a']]])
  assert.deepEqual(filled.bots[1]!.projects, [], 'its ps timed out: no claimed workspaces')
  assert.deepEqual(filled.unowned.map((p) => [p.name, p.workspaces.map((w) => w.selector)]), [
    ['quiet', []],
    ['robots · remote-a', ['id:hr1::/tmp/podpost-fixture/robots']],
    ['vision · remote-a', []],
    ['vision · remote-a', []]
  ], 'projects with no activity still appear, remote unowned named with its environment')
  assert.deepEqual(
    filled.unowned.find((p) => p.name === 'robots · remote-a')!.workspaces[0]!.host,
    { kind: 'remote', environment: 'remote-a' },
    'a remote workspace node carries the host it was listed from'
  )
  assert.equal(filled.bots[0]!.projects[0]!.workspaces[0]!.agents[0]!.state, 'working', 'ps activity landed in the cache')
})

test('tree source: skeleton answers before worktree ps, which then fills the cache', async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  const spawn: SpawnLike = async (_bin, args) => {
    const plain = args.slice(0, -1)
    if (is('environment', 'list')(plain)) return ok({ environments: [] })
    if (is('bot', 'list')(plain)) return ok({ bots: [{ name: 'demo-bot', agent: 'claude' }] })
    if (is('repo', 'list')(plain)) return ok({ repos: [{ id: 'r1', displayName: 'ctx-desk', kind: 'git' }] })
    if (is('worktree', 'list')(plain)) return ok({ worktrees: [{ id: 'r1::/a', projectId: 'repo:r1', repoId: 'r1', displayName: 'a', path: '/a' }] })
    if (is('worktree', 'ps')(plain)) {
      await gate
      return ok({ worktrees: [{ worktreeId: 'r1::/a', bot: 'demo-bot', agents: [{ address: 'term_1', state: 'working' }] }] })
    }
    return fail('unrouted')
  }
  const source = new OrcaTreeSource(new OrcaCli(spawn, 'orca'), 'id:folder:treehome', () => 1000, () => {})
  const skeleton = await source.get()
  assert.deepEqual(skeleton.bots[0]!.projects, [], 'activity not awaited')
  assert.deepEqual(skeleton.unowned.map((p) => [p.name, p.workspaces.length]), [['ctx-desk', 1]])
  assert.deepEqual(skeleton.unowned[0]!.workspaces[0]!.agents, [])
  release()
  await source.activitySettled()
  const filled = await source.get()
  assert.equal(filled.at, skeleton.at, 'same fetch, refreshed in place')
  assert.deepEqual(filled.unowned, [])
  assert.deepEqual(filled.bots[0]!.projects[0]!.workspaces[0]!.agents.map((a) => a.state), ['working'])
})

test('tree source: worktree ps gets its own 60s budget, a remote read 45s', async () => {
  const budgets = new Map<string, number>()
  const spawn: SpawnLike = async (_bin, args, timeoutMs) => {
    const plain = args.slice(0, -1)
    budgets.set(plain.join(' '), timeoutMs)
    if (is('environment', 'list')(plain)) return ok({ environments: [{ name: 'remote-a' }] })
    if (is('worktree', 'ps')(plain)) return ok({ worktrees: [] })
    return ok({})
  }
  const source = new OrcaTreeSource(new OrcaCli(spawn, 'orca'), 'id:folder:treehome', () => 1000, () => {})
  await source.get()
  await source.activitySettled()
  assert.equal(budgets.get('worktree ps --since 7d'), 60_000, 'local ps')
  assert.equal(budgets.get('worktree ps --since 7d --environment remote-a'), 60_000, 'remote ps')
  assert.equal(budgets.get('repo list --environment remote-a'), 45_000, 'other remote reads')
  assert.equal(budgets.get('bot list'), 15_000, 'local reads stay short')
})

test('tree source: bot/repo/worktree lists cache for five minutes; activity refreshes each time', async () => {
  let now = 1000
  const fake = fakeCli(
    on(exact('environment', 'list'), { environments: [] }),
    on(exact('bot', 'list'), { bots: [] }),
    on(exact('repo', 'list'), { repos: [] }),
    on(exact('worktree', 'list', '--limit', '500'), { worktrees: [] }),
    on(exact('worktree', 'ps', '--since', '7d'), { worktrees: [] })
  )
  const source = new OrcaTreeSource(fake.cli, 'id:folder:treehome', () => now, () => {})
  await source.get()
  await source.activitySettled()
  const count = fake.calls.length
  // Past the 30s tree cache, still inside the five-minute list cache: only ps runs.
  now += 31_000
  await source.get()
  await source.activitySettled()
  assert.deepEqual(fake.calls.slice(count).map((args) => args.slice(0, 2).join(' ')), ['worktree ps'], 'one list-free activity pass')
  // Past five minutes the lists are read again.
  now += 5 * 60_000
  const before = fake.calls.length
  await source.get()
  await source.activitySettled()
  assert.ok(fake.calls.slice(before).some((args) => args.slice(0, 2).join(' ') === 'bot list'), 'lists refetched')
})

test('tree source: background activity notifies the caller once', async () => {
  const fake = fakeCli(
    on(exact('environment', 'list'), { environments: [] }),
    on(exact('bot', 'list'), { bots: [] }),
    on(exact('repo', 'list'), { repos: [] }),
    on(exact('worktree', 'list', '--limit', '500'), { worktrees: [] }),
    on(exact('worktree', 'ps', '--since', '7d'), {
      worktrees: [{ worktreeId: 'r1::/a', bot: 'demo-bot', agents: [{ address: 'term_1', state: 'working' }] }]
    })
  )
  const changes: OrcaTree[] = []
  const source = new OrcaTreeSource(fake.cli, 'id:folder:treehome', () => 1000, () => {}, (tree) => changes.push(tree))
  const skeleton = await source.get()
  await source.activitySettled()
  assert.equal(changes.length, 1, 'one change after the fill')
  assert(Array.isArray(changes[0]!.unowned))
  assert.equal(changes[0]!.at, skeleton.at, 'same fetch, refreshed in place')
})

test('tree source: a 30s cache, and refresh refetches', async () => {
  let now = 1000
  const fake = fakeCli(
    on(exact('environment', 'list'), { environments: [] }),
    on(exact('bot', 'list'), { bots: [] }),
    on(exact('repo', 'list'), { repos: [] }),
    on(exact('worktree', 'list', '--limit', '500'), { worktrees: [] }),
    on(exact('worktree', 'ps', '--since', '7d'), { worktrees: [] })
  )
  const source = new OrcaTreeSource(fake.cli, 'id:folder:treehome', () => now, () => {})
  await source.get()
  await source.activitySettled()
  const count = fake.calls.length
  now += 29_000
  await source.get()
  assert.equal(fake.calls.length, count, 'cached')
  await source.get(true)
  assert.ok(fake.calls.length > count, 'refresh refetches')
})

test('handoffBot: send arguments, body, stored handoff and event', async () => {
  const t = bridgeWith([
    on(exact('bot', 'chats', '--bot', 'daily', '--environment', 'remote-b'), { bot: 'daily', chats: [{ id: 'chat_home', title: 'Home', home: true }] }),
    on(is('orchestration', 'send'), { messageId: 'msg_1' })
  ])
  const h = await t.bridge.handoffBot({ bot: 'daily', host: { kind: 'remote', environment: 'remote-b' }, threadId: 'alice', card: CARD, cardId: 'c1', note: '尽快' })
  const send = t.calls.find(is('orchestration', 'send'))!
  const file = send[send.indexOf('--body-file') + 1]
  assert.deepEqual(send, ['orchestration', 'send', '--from', HANDLE, '--to', 'bot:daily', '--type', 'handoff', '--chat', 'chat_home', '--subject', '整理接口', '--body-file', file, '--on', 'remote-b'])
  const body = t.files['--body-file']!
  for (const part of ['me 通过 Podpost', '来源同事：alice', '把 v2 接口列出来', '尽快', '回复这条消息', '## 卡片', '## 做完之后']) assert.ok(body.includes(part), part)
  assert.equal(h.ref, 'msg_1')
  assert.equal(h.state, 'sent')
  assert.equal(h.autoSend, false)
  assert.deepEqual(h.target, { kind: 'bot', bot: 'daily', host: { kind: 'remote', environment: 'remote-b' }, chat: 'chat_home' })
  assert.deepEqual(t.changed, [h])
  assert.deepEqual(await t.bridge.handoffs(), [h])
  await assert.rejects(t.bridge.handoffBot({ bot: 'daily', host: { kind: 'local' }, threadId: 'alice', card: { ...CARD, content: ' ' } }))
})

test('startWorker: worker-start arguments and a spec that demands worker_done', async () => {
  const t = bridgeWith([on(is('orchestration', 'worker-start'), { dispatchId: 'ctx_1', terminal: 'structworker_1', state: 'ready' })])
  const h = await t.bridge.startWorker({ workspace: 'id:r1::/a', workspaceName: 'a', agent: 'claude', threadId: 'alice', card: CARD, autoSend: true })
  const start = t.calls.find(is('orchestration', 'worker-start'))!
  const file = start[start.indexOf('--spec-file') + 1]
  assert.deepEqual(start, ['orchestration', 'worker-start', '--from', HANDLE, '--worktree', 'id:r1::/a', '--agent', 'claude', '--task-title', '整理接口', '--spec-file', file])
  assert.ok(t.files['--spec-file']!.includes('worker_done'))
  assert.ok(t.files['--spec-file']!.includes('--body'))
  assert.equal(h.ref, 'ctx_1')
  assert.equal(h.autoSend, true)
})

test('KB handoffs carry the complete document and identify a recipient separately from its source', async () => {
  const t = bridgeWith([
    on(is('orchestration', 'send'), { messageId: 'kb_msg' }),
    on(is('orchestration', 'worker-start'), { dispatchId: 'kb_worker' })
  ])
  const content = '长文开头\n' + '甲'.repeat(13700) + '正文最后一段必须完整保留，用于确认未截断。'.padEnd(49, '乙')
  assert.equal(content.length, 13754)
  const kbSource = { bankId: 'personal:alice', bankName: '工程笔记', docId: 'doc-file', docTitle: '完整验收材料' }
  const common = { kbSource, card: { ...CARD, content }, threadId: 'kb:["personal:alice","doc-file"]',
    host: { kind: 'local' as const } }
  const context = await t.bridge.handoffAgent({ ...common, handle: 'term_kb', workspaceName: 'w', agent: 'codex' })
  const contextBody = t.files['--body-file']!
  assert.equal(context.mode, 'context')
  assert.equal(context.state, 'done')
  assert.match(contextBody, /^知识库：工程笔记\n文档：完整验收材料\n/)
  assert.match(contextBody, /这是补充上下文/)

  const automatic = { ...common, replyToPeer: 'bob', autoSend: true, mode: 'process' as const }
  const bot = await t.bridge.handoffBot({ ...automatic, bot: 'desk' })
  await t.bridge.startWorker({ ...automatic, workspace: 'w', workspaceName: 'w', agent: 'codex' })
  assert.equal(bot.replyToPeer, 'bob')
  assert.equal(bot.autoSend, true)
  assert.deepEqual(bot.kbSource, kbSource)
  for (const body of [t.files['--body-file']!, t.files['--spec-file']!]) {
    assert.match(body, /^知识库：工程笔记\n文档：完整验收材料\n完成后结果发送给同事：bob\n/)
    assert.equal(body.includes('来源同事：bob'), false)
  }
  for (const body of [contextBody, ...Object.values(t.files)]) {
    assert.equal(body.includes('kb:['), false)
    assert.equal(body.includes('内容过长，已截断'), false)
    assert.equal(body.split('## 文档正文\n')[1], content)
    assert.equal(body.slice(-50), content.slice(-50))
  }
  assert.deepEqual(t.lines, [])
  t.bridge.stop()
})

function workerFlow(show: () => Record<string, unknown>, mail: () => unknown[], read: Record<string, unknown> = {}, now?: () => number) {
  return bridgeWith(
    [
      on(is('orchestration', 'worker-start'), { dispatchId: 'ctx_1', terminal: 'structworker_1' }),
      (args) => (is('orchestration', 'worker-show')(args) ? ok(show()) : undefined),
      (args) => (is('orchestration', 'check')(args) ? ok({ messages: mail() }) : undefined),
      on(is('orchestration', 'worker-read'), read)
    ],
    { now }
  )
}
const START = { workspace: 'id:r1::/a', workspaceName: 'a', agent: 'claude', threadId: 'alice', card: CARD }

test('worker: ready → working → done with the transcript text, delivered once', async () => {
  let state = 'ready'
  const t = workerFlow(() => ({ state, terminal: 'structworker_1' }), () => [], {
    transcript: { messages: [{ role: 'assistant', blocks: [{ type: 'text', text: '旧' }] }, { role: 'assistant', blocks: [{ type: 'tool-call' }, { type: 'text', text: '接口清单：A、B' }] }] }
  })
  await t.bridge.startWorker(START)
  await t.bridge.poll()
  assert.equal((await t.bridge.handoffs())[0]!.state, 'working')
  assert.ok(t.calls.some((args) => args.join(' ') === `orchestration check --terminal ${HANDLE} --full`))
  state = 'succeeded'
  await t.bridge.poll()
  const done = (await t.bridge.handoffs())[0]!
  assert.equal(done.state, 'done')
  assert.equal(done.result, '接口清单：A、B')
  assert.equal(t.delivered.length, 1)
  await t.bridge.poll()
  assert.equal(t.delivered.length, 1, 'never twice')
  assert.deepEqual(t.changed.map((h) => h.state), ['sent', 'working', 'done'])
  assert.ok(t.lines.some((line) => line.includes('已完成')))
})

test('worker: the worker_done body wins over the transcript; neither means no delivery', async () => {
  const t = workerFlow(() => ({ state: 'succeeded', stage: 'settled' }), () => [{ id: 'm', type: 'worker_done', from_handle: 'structworker_1', body: '结果在此' }], {
    transcript: { messages: [{ role: 'assistant', blocks: [{ type: 'text', text: '已发送 worker_done' }] }] }
  })
  await t.bridge.startWorker(START)
  await t.bridge.poll()
  assert.equal((await t.bridge.handoffs())[0]!.result, '结果在此')
  assert.equal(t.calls.filter(is('orchestration', 'worker-read')).length, 0, 'the report already contains the result')

  const empty = workerFlow(() => ({ state: 'succeeded' }), () => [])
  await empty.bridge.startWorker(START)
  await empty.bridge.poll()
  const h = (await empty.bridge.handoffs())[0]!
  assert.equal(h.state, 'done')
  assert.equal(h.result, undefined)
  assert.equal(empty.delivered.length, 0, 'no real result, nothing sent')
})

test('worker: stopped is failed; ready past 30 minutes with an escalation is stalled', async () => {
  const failed = workerFlow(() => ({ state: 'stopped', terminationReason: 'setup failed' }), () => [])
  await failed.bridge.startWorker(START)
  await failed.bridge.poll()
  const f = (await failed.bridge.handoffs())[0]!
  assert.deepEqual([f.state, f.error], ['failed', 'setup failed'])
  assert.equal(f.failureKind, 'other', 'a plain failure stays unclassified')

  let now = 1_000
  let mail: unknown[] = [{ id: 'e', type: 'escalation', from_handle: 'structworker_1', body: 'Worker stopped without reporting' }]
  const t = workerFlow(() => ({ state: 'ready' }), () => { const out = mail; mail = []; return out }, {}, () => now)
  await t.bridge.startWorker(START)
  await t.bridge.poll()
  assert.equal((await t.bridge.handoffs())[0]!.state, 'working', 'escalation alone is not stalled yet')
  now += STALL_MS + 1
  await t.bridge.poll()
  assert.equal((await t.bridge.handoffs())[0]!.state, 'stalled', 'the consumed escalation was remembered')
})

const REFUSAL = "API Error: Opus 4.8's safeguards flagged this message. Details: '[cyber]'"

test('worker: a model refusal or API error is classified, and a refusal is never returned as a result', async () => {
  const refused = workerFlow(() => ({ state: 'failed', terminationReason: REFUSAL }), () => [])
  await refused.bridge.startWorker(START)
  await refused.bridge.poll()
  const r = (await refused.bridge.handoffs())[0]!
  assert.deepEqual([r.state, r.failureKind, r.result], ['failed', 'policy', undefined])
  assert.equal(r.error, REFUSAL, 'the raw error stays for the fold')
  assert.equal(refused.delivered.length, 0, 'nothing is sent back on the person’s behalf')
  assert.ok(refused.lines.some((line) => line.includes('目标模型拒绝处理')))

  const api = workerFlow(() => ({ state: 'stopped', terminationReason: 'overloaded_error: retry later' }), () => [])
  await api.bridge.startWorker(START)
  await api.bridge.poll()
  const a = (await api.bridge.handoffs())[0]!
  assert.deepEqual([a.state, a.failureKind], ['failed', 'api'])
  assert.ok(api.lines.some((line) => line.includes('接口错误')))

  // A worker that "succeeds" but whose final text is the refusal is still a refusal.
  const settled = workerFlow(() => ({ state: 'succeeded' }), () => [], {
    transcript: { messages: [{ role: 'assistant', blocks: [{ type: 'text', text: REFUSAL }] }] }
  })
  await settled.bridge.startWorker(START)
  await settled.bridge.poll()
  const s = (await settled.bridge.handoffs())[0]!
  assert.deepEqual([s.state, s.failureKind, s.result], ['failed', 'policy', undefined])
  assert.equal(settled.delivered.length, 0)
})

test('bot: a reply that is the model’s own error becomes a classified failure, not a result', async () => {
  let mail: unknown[] = []
  const t = bridgeWith([
    on(is('orchestration', 'send'), { messageId: 'msg_1' }),
    (args) => (is('orchestration', 'check')(args) ? ok({ messages: mail }) : undefined)
  ])
  await t.bridge.handoffBot({ bot: 'demo-bot', host: { kind: 'local' }, threadId: 'alice', card: CARD, autoSend: true })
  mail = [{ id: 'r', type: 'status', from_handle: 'term_bot', thread_id: 'msg_1', body: REFUSAL }]
  await t.bridge.poll()
  const h = (await t.bridge.handoffs())[0]!
  assert.deepEqual([h.state, h.failureKind, h.result], ['failed', 'policy', undefined])
  assert.equal(t.delivered.length, 0)
  assert.ok(t.lines.some((line) => line.includes('目标模型拒绝处理')))
})

test('bot: a reply on the handoff thread is done with its body; other mail is ignored', async () => {
  let mail: unknown[] = [{ id: 'x', type: 'status', from_handle: 'b', thread_id: 'msg_other', body: 'no' }]
  const t = bridgeWith([
    on(is('orchestration', 'send'), { messageId: 'msg_1' }),
    (args) => (is('orchestration', 'check')(args) ? ok({ messages: mail }) : undefined)
  ])
  await t.bridge.handoffBot({ bot: 'demo-bot', host: { kind: 'local' }, threadId: 'alice', card: CARD, autoSend: true })
  await t.bridge.poll()
  assert.equal((await t.bridge.handoffs())[0]!.state, 'sent')
  mail = [{ id: 'r', type: 'status', from_handle: 'term_bot', thread_id: 'msg_1', body: 'OK，已完成' }]
  await t.bridge.poll()
  const h = (await t.bridge.handoffs())[0]!
  assert.deepEqual([h.state, h.result], ['done', 'OK，已完成'])
  assert.equal(t.delivered[0]!.autoSend, true)
  assert.ok(!t.calls.some(is('--on')), 'local bot has no --on')
})

test('bot: a reply in the Run mailbox on the handoff thread is the result', async () => {
  const t = bridgeWith([
    on(is('orchestration', 'send'), { messageId: 'msg_1' }),
    on(is('orchestration', 'check'), { messages: [] }),
    on(is('orchestration', 'inbox'), { messages: [{ id: 'r', type: 'status', thread_id: 'msg_1', body: 'OK，Run 回信' }] })
  ])
  await t.bridge.handoffBot({ bot: 'demo-bot', host: { kind: 'local' }, threadId: 'alice', card: CARD, autoSend: true })
  await t.bridge.poll()
  const h = (await t.bridge.handoffs())[0]!
  assert.deepEqual([h.state, h.result], ['done', 'OK，Run 回信'])
  assert.ok(t.calls.some((args) => is('orchestration', 'inbox')(args) && args.includes('--run') && args.includes('run_podpost')))
})

test('a failed delivery is retried on the next pass', async () => {
  let now = 1_700_000_000_000
  const t = bridgeWith([
    on(is('orchestration', 'send'), { messageId: 'msg_1' }),
    on(is('orchestration', 'check'), { messages: [{ id: 'r', type: 'status', thread_id: 'msg_1', body: '好' }] })
  ], { now: () => now })
  let attempts = 0
  ;(t.bridge as unknown as { deps: { deliver: () => Promise<void> } }).deps.deliver = async () => {
    attempts++
    if (attempts === 1) throw new Error('relay down')
  }
  await t.bridge.handoffBot({ bot: 'b', host: { kind: 'local' }, threadId: 'alice', card: CARD })
  await t.bridge.poll()
  now += 25_000
  await t.bridge.poll()
  now += 25_000
  await t.bridge.poll()
  assert.equal(attempts, 2)
})

test('bridge: only unfinished handoffs keep the heartbeat; a matching status event polls at once', async () => {
  let state = 'ready'
  const t = workerFlow(() => ({ state, terminal: 'structworker_1' }), () => [])
  t.bridge.start()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(t.bridge.tracking, false, 'nothing open, no timer')
  await t.bridge.startWorker(START)
  assert.equal(t.bridge.tracking, true, 'an open handoff starts it')
  const checks = () => t.calls.filter(is('orchestration', 'check')).length
  const before = checks()
  // The status event names the worker terminal worker-start returned: poll now, no 20s wait.
  t.bridge.noteStatus('structworker_1')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(checks() > before, 'status event polled at once')
  state = 'succeeded'
  await t.bridge.poll()
  assert.equal((await t.bridge.handoffs())[0]!.state, 'done')
  assert.equal(t.bridge.tracking, false, 'done stops the heartbeat')
  t.bridge.stop()
})

test('identity picker: local homes, folders and Git worktrees in order, with saved choices preserved', async () => {
  const fake = fakeCli(
    on(exact('repo', 'list'), { repos: [{ id: 'registered', kind: 'folder' }] }),
    on(exact('worktree', 'list', '--limit', '500'), {
      worktrees: [
        { hostId: 'local', id: 'r1::/a', repoId: 'r1', displayName: 'repo-a', path: '/a' },
        { hostId: 'local', id: 'folder:b', workspaceKind: 'folder', displayName: 'B folder', path: '/b' },
        { hostId: 'local', id: 'registered::/d', repoId: 'registered', path: '/d', displayName: 'D folder' },
        { hostId: 'local', id: 'archived', workspaceKind: 'git', isArchived: true },
        { hostId: 'local', id: 'bare', workspaceKind: 'git', isBare: true }
      ]
    }),
    on(exact('worktree', 'ps'), {
      worktrees: [
        { hostId: 'local', worktreeId: 'folder:z', workspaceKind: 'folder', botHome: true, displayName: 'Z home', path: '/z' },
        { hostId: 'local', worktreeId: 'plain-a', workspaceKind: 'folder-workspace', displayName: 'A folder', path: '/a2' }
      ]
    })
  )
  const storage = memoryStorage()
  const picker = new IdentityPicker(fake.cli, storage, () => {})
  const items = await picker.list()
  assert.deepEqual(items.map((item) => [item.selector, item.botHome]), [
    ['id:folder:z', true],
    ['id:plain-a', false],
    ['id:folder:b', false],
    ['id:registered::/d', false],
    ['id:r1::/a', false]
  ])
  assert.equal(storage.data['orca-identity-home'], undefined, 'listing stores nothing')
  assert.equal((await picker.current())?.selector, 'id:folder:z')
  assert.equal(storage.data['orca-identity-home'], 'id:folder:z', 'the automatic pick is remembered')

  // A saved selector that still exists wins even when it is not first.
  storage.data['orca-identity-home'] = 'id:folder:b'
  assert.equal((await new IdentityPicker(fake.cli, storage, () => {}).current())?.selector, 'id:folder:b')

  // A stale selector is re-found.
  storage.data['orca-identity-home'] = 'id:folder:gone'
  assert.equal((await new IdentityPicker(fake.cli, storage, () => {}).current())?.selector, 'id:folder:z')
})

test('identity picker: no bot and no folder workspace yields null instead of throwing', async () => {
  const fake = fakeCli(
    on(exact('worktree', 'list', '--limit', '500'), { worktrees: [] }),
    on(exact('worktree', 'ps'), { worktrees: [] })
  )
  const picker = new IdentityPicker(fake.cli, memoryStorage(), () => {})
  assert.equal(await picker.current(), null)
})

test('remote result-card handoff provisions one local receipt folder, only on submission', async () => {
  const home = await mkdtemp(join(tmpdir(), 'podpost-receipt-'))
  const path = join(home, '.podpost', 'Podpost 本地回执')
  const remote = { hostId: 'runtime:jetson', workspaceKind: 'folder-workspace', botHome: true }
  const local = { hostId: 'local', id: 'receipt::' + path, repoId: 'receipt', path }
  let registered = false
  let terminal = false
  const t = bridgeWith([], { home, before: [
    args => {
      if (is('worktree', 'list')(args)) return ok({
        hostScope: { omittedHostIds: registered ? [] : ['local'] },
        worktrees: [{ ...remote, id: 'remote' }, ...(registered ? [local] : [])]
      })
    },
    on(is('worktree', 'ps'), { worktrees: [{ ...remote, worktreeId: 'remote' }] }),
    on(is('repo', 'list'), { repos: [] }),
    args => {
      if (!exact('repo', 'add', '--kind', 'folder', '--path', path)(args)) return
      registered = true
      return ok({})
    },
    args => is('terminal', 'list')(args) ? ok({ terminals: terminal ? [{ handle: HANDLE }] : [] }) : undefined,
    args => {
      if (!is('terminal', 'create', '--worktree', 'id:' + local.id)(args)) return
      terminal = true
      return ok({ terminal: { handle: HANDLE } })
    },
    on(is('bot', 'chats'), { chats: [] }),
    on(is('orchestration', 'send'), { messageId: 'receipt' })
  ] })
  try {
    t.bridge.start()
    assert.equal((await t.bridge.settings()).identity, null)
    assert.deepEqual(await t.bridge.canHandoff(), { ok: true })
    const input = { bot: 'daily', host: { kind: 'remote' as const, environment: 'remote-a' },
      threadId: 'alice', mode: 'process' as const, autoSend: true,
      card: { title: 'Re: 大地图同步', content: '抽地失败已复现', tags: ['agent-result', 'orca-bot'] } }
    await assert.rejects(t.bridge.handoffBot({ ...input, roomId: 'room' }), codeIs('no_identity_workspace'))
    await assert.rejects(stat(path), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT')
    await Promise.all([t.bridge.homes.prepareSubmission(), t.bridge.handoffBot(input)])
    assert.ok((await stat(path)).isDirectory())
    assert.equal(t.calls.filter(is('repo', 'add')).length, 1)
    assert.equal(t.calls.filter(is('terminal', 'create')).length, 1)
    const [sent] = t.calls.filter(is('orchestration', 'send'))
    assert.ok(sent?.includes('--from') && sent[sent.indexOf('--from') + 1] === HANDLE)
    assert.deepEqual(sent?.slice(-2), ['--on', 'remote-a'])
    assert.deepEqual(sent?.slice(sent.indexOf('--chat'), sent.indexOf('--chat') + 2), ['--chat', 'new'])
    assert.equal((await t.bridge.handoffs())[0]?.autoSend, true)
  } finally {
    t.bridge.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('submission rechecks a cached empty inventory and never registers on a failed discovery', async () => {
  let available = false
  const fake = fakeCli(on(is('worktree', 'ps'), { worktrees: [] }), args => {
    if (!is('worktree', 'list')(args)) return
    if (!available) return ok({ worktrees: [] })
    return ok({ worktrees: [{ id: 'git', workspaceKind: 'git', hostId: 'local' }] })
  })
  const picker = new IdentityPicker(fake.cli, memoryStorage(), () => {})
  assert.equal(await picker.current(), null)
  available = true
  await picker.prepareSubmission()
  assert.equal((await picker.current())?.selector, 'id:git')
  assert.equal(fake.calls.filter(is('repo', 'add')).length, 0)

  const offline = fakeCli(on(is('worktree', 'ps'), { worktrees: [] }))
  await assert.rejects(new IdentityPicker(offline.cli, memoryStorage(), () => {}).prepareSubmission(), codeIs('workspace_discovery_failed'))
  assert.equal(offline.calls.filter(is('repo', 'add')).length, 0)
})

test('bridge settings: the chosen workspace is reported, a CLI path is saved and applied', async () => {
  const t = bridgeWith([])
  const settings = await t.bridge.settings()
  assert.equal(settings.identity?.selector, HOME)
  assert.deepEqual(settings.workspaces.map((item) => item.selector), [HOME])
  await t.bridge.saveSettings({ bin: '/custom/orca' })
  assert.equal(t.storage.data['orca-bin'], '/custom/orca')
  assert.equal(t.cli.bin, '/custom/orca')
  await assert.rejects(t.bridge.saveSettings({ workspace: 'id:folder:gone' }), codeIs('invalid_params'))
})

test('bridge: a missing CLI is an explicit error, not an empty tree, and testCli shows it', async () => {
  clearOrcaProbeCache()
  const t = bridgeWith([], { probeOrca: async () => ({ ok: false, reason: '不是 Orca 的命令行' }) })
  await t.storage.set('orca-bin', '/nope/orca')
  await assert.rejects(
    t.bridge.tree(),
    (error: unknown) => error instanceof OrcaBridgeError && error.code === 'orca_cli_missing' && /设置页/.test(error.message)
  )
  const tested = await t.bridge.testCli()
  assert.equal(tested.ok, false)
  assert.equal(tested.command, '/nope/orca status --json')
  assert.match(tested.output, /手填路径未通过校验/)
})

test('worker: a failed run that submitted a report is delivered once', async () => {
  let mail: unknown[] = [{ id: 'd', type: 'worker_done', from_handle: 'structworker_1', body: '失败的报告正文' }]
  const t = workerFlow(() => ({ state: 'stopped', terminationReason: 'tests failed' }), () => {
    const out = mail
    mail = []
    return out
  })
  await t.bridge.startWorker(START)
  await t.bridge.poll()
  const h = (await t.bridge.handoffs())[0]!
  assert.equal(h.state, 'failed')
  assert.equal(h.result, '失败的报告正文')
  assert.equal(t.delivered.length, 1)
  await t.bridge.poll()
  assert.equal(t.delivered.length, 1, 'never twice')
})

test('handoffAgent: a cached dead identity terminal is rebuilt before a remote send', async () => {
  let terminals: { handle: string; connected: boolean }[] = [{ handle: HANDLE, connected: true }]
  const t = bridgeWith(
    [on(is('orchestration', 'send'), { messageId: 'msg_fresh' })],
    {
      before: [
        (args) => (is('terminal', 'list')(args) ? ok({ terminals }) : undefined),
        on(is('terminal', 'create'), { terminal: { handle: 'term_fresh' } })
      ]
    }
  )
  assert.equal(await t.bridge.identity.handle(), HANDLE, 'the process cached the stored handle')
  terminals = [] // the person closed the Podpost tab after it was cached
  const h = await t.bridge.handoffAgent({
    handle: 'orca_session_id:remote',
    workspaceName: 'lxai_robots',
    agent: 'codex',
    host: { kind: 'remote', environment: 'remote-a' },
    threadId: 'alice',
    card: CARD
  })
  const send = t.calls.find(is('orchestration', 'send'))!
  assert.equal(send[send.indexOf('--from') + 1], 'term_fresh', 'the send never uses the dead handle')
  assert.deepEqual(send.slice(send.indexOf('--on')), ['--on', 'remote-a'])
  assert.equal(t.storage.data['orca-identity'], 'term_fresh', 'the replacement is persisted')
  assert.equal(h.ref, 'msg_fresh')
})

test('handoffAgent: the caller-is-not-a-terminal refusal retries once and succeeds', async () => {
  const reason = 'Mail to another computer needs a terminal or chat agent on this Orca to receive the replies. Run it from that agent. Nothing was sent.'
  let sends = 0
  const refusedOnce: Route = (args) => {
    if (!is('orchestration', 'send')(args)) return undefined
    sends += 1
    return sends === 1
      ? { stdout: JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: reason } }), code: 0, timedOut: false }
      : ok({ messageId: 'msg_retried' })
  }
  const t = bridgeWith([refusedOnce])
  const h = await t.bridge.handoffAgent({
    handle: 'orca_session_id:remote',
    workspaceName: 'lxai_robots',
    agent: 'codex',
    host: { kind: 'remote', environment: 'remote-a' },
    threadId: 'alice',
    card: CARD
  })
  assert.equal(h.ref, 'msg_retried')
  assert.equal(t.calls.filter(is('orchestration', 'send')).length, 2, 'exactly one retry')
})

test('handoffAgent: a second refusal propagates instead of retrying forever', async () => {
  const reason = 'Mail to another computer needs a terminal or chat agent on this Orca to receive the replies. Run it from that agent. Nothing was sent.'
  const refused: Route = (args) =>
    is('orchestration', 'send')(args)
      ? { stdout: JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: reason } }), code: 0, timedOut: false }
      : undefined
  const t = bridgeWith([refused])
  await assert.rejects(
    t.bridge.handoffAgent({
      handle: 'orca_session_id:remote',
      workspaceName: 'lxai_robots',
      agent: 'codex',
      host: { kind: 'remote', environment: 'remote-a' },
      threadId: 'alice',
      card: CARD
    }),
    (error: unknown) => error instanceof OrcaBridgeError && error.message.includes('another computer')
  )
  assert.equal(t.calls.filter(is('orchestration', 'send')).length, 2, 'two attempts, then the reason')
  assert.equal((await t.bridge.handoffs()).length, 0)
})

test('canHandoff: ok with a live identity, and the reason when the terminal cannot be created', async () => {
  const ready = bridgeWith([])
  assert.deepEqual(await ready.bridge.canHandoff(), { ok: true })

  const blocked = bridgeWith([], {
    before: [
      (args) => (is('terminal', 'list')(args) ? ok({ terminals: [] }) : undefined),
      (args) => (is('terminal', 'create')(args) ? fail('selector_not_found') : undefined)
    ]
  })
  const answer = await blocked.bridge.canHandoff()
  assert.equal(answer.ok, false)
  assert.match(answer.reason ?? '', /身份终端创建失败/)
})

test('handoffAgent: send args, target, and a reply delivers like a bot', async () => {
  let reply = false
  const t = bridgeWith([
    on(is('orchestration', 'send'), { messageId: 'msg_agent' }),
    (args) => (is('orchestration', 'check')(args) ? ok({ messages: reply ? [{ id: 'r', type: 'status', thread_id: 'msg_agent', body: 'OK' }] : [] }) : undefined)
  ])
  const h = await t.bridge.handoffAgent({
    handle: 'orca_session_id:s1',
    workspaceName: 'w1',
    agent: 'claude',
    host: { kind: 'local' },
    threadId: 'alice',
    card: CARD,
    autoSend: true
  })
  const send = t.calls.find(is('orchestration', 'send'))!
  assert.deepEqual(send, [
    'orchestration', 'send', '--from', HANDLE, '--to', 'orca_session_id:s1', '--type', 'handoff',
    '--subject', '整理接口', '--body-file', send[send.indexOf('--body-file') + 1]
  ])
  assert.ok(t.files['--body-file']!.includes('回复这条消息'))
  assert.deepEqual(h.target, { kind: 'agent', handle: 'orca_session_id:s1', workspaceName: 'w1', agent: 'claude', host: { kind: 'local' } })
  assert.equal(h.ref, 'msg_agent')

  await t.bridge.poll()
  assert.equal((await t.bridge.handoffs())[0]!.state, 'sent')
  reply = true
  await t.bridge.poll()
  const done = (await t.bridge.handoffs())[0]!
  assert.equal(done.state, 'done')
  assert.equal(done.result, 'OK')
  assert.equal(t.delivered.length, 1)
})

test('startWorker: a remote workspace passes --on and keeps the host for tracking', async () => {
  const t = bridgeWith([on(is('orchestration', 'worker-start'), { dispatchId: 'ctx_9', terminal: 'structworker_9', state: 'ready' })])
  const h = await t.bridge.startWorker({
    workspace: 'id:r1::/a',
    workspaceName: 'a',
    agent: 'claude',
    host: { kind: 'remote', environment: 'remote-a' },
    threadId: 'alice',
    card: CARD,
    autoSend: true
  })
  const start = t.calls.find(is('orchestration', 'worker-start'))!
  const file = start[start.indexOf('--spec-file') + 1]
  assert.deepEqual(start, [
    'orchestration', 'worker-start', '--from', HANDLE, '--worktree', 'id:r1::/a',
    '--agent', 'claude', '--task-title', '整理接口', '--spec-file', file, '--on', 'remote-a'
  ])
  assert.deepEqual(h.target, {
    kind: 'worker',
    workspace: 'id:r1::/a',
    workspaceName: 'a',
    agent: 'claude',
    host: { kind: 'remote', environment: 'remote-a' }
  })
})

test('worker: a remote worker is shown and read on its environment', async () => {
  const t = bridgeWith([
    on(is('orchestration', 'worker-start'), { dispatchId: 'ctx_9', terminal: 'structworker_9' }),
    on(is('orchestration', 'worker-show'), { state: 'succeeded', stage: 'settled' }),
    on(is('orchestration', 'worker-read'), {
      transcript: { messages: [{ role: 'assistant', blocks: [{ type: 'text', text: '远程完成' }] }] }
    })
  ])
  await t.bridge.startWorker({
    workspace: 'id:r1::/a',
    workspaceName: 'a',
    agent: 'claude',
    host: { kind: 'remote', environment: 'remote-a' },
    threadId: 'alice',
    card: CARD
  })
  await t.bridge.poll()
  const show = t.calls.find(is('orchestration', 'worker-show'))!
  assert.deepEqual(show, ['orchestration', 'worker-show', '--dispatch', 'ctx_9', '--environment', 'remote-a'])
  const read = t.calls.find(is('orchestration', 'worker-read'))!
  assert.deepEqual(read, ['orchestration', 'worker-read', '--dispatch', 'ctx_9', '--environment', 'remote-a'])
  const h = (await t.bridge.handoffs())[0]!
  assert.deepEqual([h.state, h.result], ['done', '远程完成'])
})

test('handoffAgent: a refused remote send keeps the CLI reason for the fallback dialog', async () => {
  const reason = 'Mail to another computer needs a terminal or chat agent on this Orca to receive the replies.'
  const refused = (args: string[]) =>
    is('orchestration', 'send')(args)
      ? { stdout: JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: reason } }), code: 0, timedOut: false }
      : undefined
  const t = bridgeWith([refused])
  await assert.rejects(
    t.bridge.handoffAgent({
      handle: 'orca_session_id:remote',
      workspaceName: 'lxai_robots',
      agent: 'claude',
      host: { kind: 'remote', environment: 'remote-a' },
      threadId: 'alice',
      card: CARD
    }),
    (error: unknown) => error instanceof OrcaBridgeError && error.message.includes('another computer')
  )
  assert.equal((await t.bridge.handoffs()).length, 0)
})

test('context delivery to an agent, bot or worker has no completion instructions, polling or send-back', async () => {
  const t = bridgeWith([
    on(is('orchestration', 'send'), { messageId: 'msg_context' }),
    on(is('orchestration', 'worker-start'), { dispatchId: 'ctx_context' })
  ])
  const common = { card: { ...CARD, tags: ['agent-result'] }, threadId: 'alice', host: {kind: 'local' as const}, autoSend: true }
  const agent = await t.bridge.handoffAgent({ ...common, handle: 'term_test', workspaceName: 'w', agent: 'claude' })
  const bot = await t.bridge.handoffBot({ ...common, mode: 'context', bot: 'desk' })
  const worker = await t.bridge.startWorker({ ...common, mode: 'context', workspace: 'w', workspaceName: 'w', agent: 'codex' })
  for (const handoff of [agent, bot, worker]) {
    assert.equal(handoff.mode, 'context')
    assert.equal(handoff.state, 'done')
    assert.equal(handoff.autoSend, false)
  }
  for (const body of Object.values(t.files)) {
    assert.match(body, /这是补充上下文，来自 alice 的回复《整理接口》，无需回复 Podpost/)
    assert.ok(body.includes(CARD.content))
    assert.equal(/worker_done|orchestration reply/.test(body), false)
  }
  const count = t.calls.length
  assert.equal(t.bridge.tracking, false)
  await t.bridge.poll()
  assert.equal(t.calls.length, count)
  assert.equal(t.delivered.length, 0)
})

test('startWorker: a remote failure names the machine and the workspace, keeping the CLI reason', async () => {
  const reason = 'No workspace matches --worktree id:r1::/a. Nothing was started; no effects were applied.'
  const refused: Route = (args) =>
    is('orchestration', 'worker-start')(args)
      ? { stdout: JSON.stringify({ ok: false, error: { code: 'selector_not_found', message: reason } }), code: 0, timedOut: false }
      : undefined
  const t = bridgeWith([refused])
  await assert.rejects(
    t.bridge.startWorker({ ...START, host: { kind: 'remote', environment: 'remote-a' } }),
    (error: unknown) => {
      assert.ok(error instanceof OrcaBridgeError)
      assert.equal(error.code, 'selector_not_found')
      assert.equal(error.message, `在 remote-a 上给「a」起 claude worker 失败：${reason}`)
      return true
    }
  )
})

test('startWorker: a local failure is passed through unchanged', async () => {
  const reason = 'No workspace matches --worktree id:r1::/a. Nothing was started; no effects were applied.'
  const refused: Route = () => ({ stdout: JSON.stringify({ ok: false, error: { code: 'selector_not_found', message: reason } }), code: 0, timedOut: false })
  const t = bridgeWith([refused])
  await assert.rejects(t.bridge.startWorker(START), (error: unknown) => {
    assert.ok(error instanceof OrcaBridgeError)
    assert.equal(error.code, 'selector_not_found')
    assert.equal(error.message, reason)
    return true
  })
})

test('handoffAgent: a remote failure names the machine and the agent it could not reach', async () => {
  const reason = 'Mail to another computer needs a terminal or chat agent on this Orca to receive the replies.'
  const refused: Route = (args) =>
    is('orchestration', 'send')(args)
      ? { stdout: JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: reason } }), code: 0, timedOut: false }
      : undefined
  const t = bridgeWith([refused])
  await assert.rejects(
    t.bridge.handoffAgent({
      handle: 'orca_session_id:remote',
      workspaceName: 'lxai_robots',
      agent: 'claude',
      host: { kind: 'remote', environment: 'remote-a' },
      threadId: 'alice',
      card: CARD
    }),
    (error: unknown) => {
      assert.ok(error instanceof OrcaBridgeError)
      assert.equal(error.code, 'invalid_argument')
      assert.equal(error.message, `在 remote-a 上把卡片交给 claude（lxai_robots）失败：${reason}`)
      return true
    }
  )
})

test('handoffBot: an unpicked bot lands in its Home chat, and the target keeps the chat id', async () => {
  const chats = [
    { id: 'chat_home', title: 'Home', home: true },
    { id: 'chat_later', title: '接口联调', home: false }
  ]
  const t = bridgeWith([
    on(exact('bot', 'chats', '--bot', 'daily'), { bot: 'daily', chats }),
    on(is('orchestration', 'send'), { messageId: 'msg_home' })
  ])
  const h = await t.bridge.handoffBot({ bot: 'daily', host: { kind: 'local' }, threadId: 'alice', card: CARD })
  const send = t.calls.find(is('orchestration', 'send'))!
  const file = send[send.indexOf('--body-file') + 1]
  assert.deepEqual(send, ['orchestration', 'send', '--from', HANDLE, '--to', 'bot:daily', '--type', 'handoff', '--chat', 'chat_home', '--subject', '整理接口', '--body-file', file])
  assert.deepEqual(h.target, { kind: 'bot', bot: 'daily', host: { kind: 'local' }, chat: 'chat_home' })
  assert.match(t.lines.at(-1) ?? '', /主对话/)
})

test('handoffBot: a bot with no chat at all starts one, and says so', async () => {
  const t = bridgeWith([
    on(exact('bot', 'chats', '--bot', 'daily'), { bot: 'daily', chats: [] }),
    on(is('orchestration', 'send'), { messageId: 'msg_new' })
  ])
  await t.bridge.handoffBot({ bot: 'daily', host: { kind: 'local' }, threadId: 'alice', card: CARD })
  const send = t.calls.find(is('orchestration', 'send'))!
  assert.equal(send[send.indexOf('--chat') + 1], 'new')
  assert.match(t.lines.at(-1) ?? '', /新会话/)
})

test('handoffBot: an unreadable chat list omits --chat, so Orca uses its own Home default', async () => {
  const t = bridgeWith([
    (args) => (is('bot', 'chats')(args) ? fail('cli_error') : undefined),
    on(is('orchestration', 'send'), { messageId: 'msg_default' })
  ])
  await t.bridge.handoffBot({ bot: 'daily', host: { kind: 'local' }, threadId: 'alice', card: CARD })
  const send = t.calls.find(is('orchestration', 'send'))!
  assert.equal(send.includes('--chat'), false, 'no guessed chat')
})

test('handoffText: sectioned, and a runaway card is cut', () => {
  const long = 'x'.repeat(HANDOFF_CARD_LIMIT + 500)
  const text = handoffText('me', { threadId: 'alice', card: { kind: 'info', title: '长卡片', content: long, tags: [] } }, 'bot')
  assert.ok(text.includes('## 卡片'), 'the card is a section')
  assert.ok(text.includes('## 做完之后'), 'the instruction is a section')
  assert.ok(text.includes('已截断'), 'the cut is stated')
  assert.ok(text.length < HANDOFF_CARD_LIMIT + 2000, 'the body stays bounded')
  const short = handoffText('me', { threadId: 'alice', card: CARD }, 'bot')
  assert.ok(short.includes('把 v2 接口列出来'), 'a normal card is whole')
  assert.equal(short.includes('已截断'), false)
})

test('handoffBot: a picked chat sends --chat <id>, and the target keeps it', async () => {
  const t = bridgeWith([on(is('orchestration', 'send'), { messageId: 'msg_chat' })])
  const h = await t.bridge.handoffBot({ bot: 'daily', host: { kind: 'local' }, chat: 'chat_123', threadId: 'alice', card: CARD })
  const send = t.calls.find(is('orchestration', 'send'))!
  const file = send[send.indexOf('--body-file') + 1]
  assert.deepEqual(send, ['orchestration', 'send', '--from', HANDLE, '--to', 'bot:daily', '--type', 'handoff', '--chat', 'chat_123', '--subject', '整理接口', '--body-file', file])
  assert.deepEqual(h.target, { kind: 'bot', bot: 'daily', host: { kind: 'local' }, chat: 'chat_123' })
})

test('handoffBot: a refused chat names the chat and never falls back to a new one', async () => {
  const t = bridgeWith([(args) => (is('orchestration', 'send')(args) ? fail('no_such_chat') : undefined)])
  await assert.rejects(
    t.bridge.handoffBot({ bot: 'daily', host: { kind: 'local' }, chat: 'chat_9', threadId: 'alice', card: CARD }),
    (error: unknown) => error instanceof OrcaBridgeError && /chat_9/.test(error.message) && /no_such_chat/.test(error.message)
  )
  assert.equal(t.calls.filter((args) => is('orchestration', 'send')(args)).length, 1, 'one send, no silent retry')
})

test('tree source: bot chats fill behind the skeleton and cache with the lists', async () => {
  let now = 1000
  const chats = [{ id: 'c1', title: 'Home', home: true }, { id: 'c2', title: '接口联调', home: false }]
  const fake = fakeCli(
    on(exact('environment', 'list'), { environments: [] }),
    on(exact('bot', 'list'), { bots: [{ name: 'demo-bot', agent: 'claude' }] }),
    on(exact('repo', 'list'), { repos: [] }),
    on(exact('worktree', 'list', '--limit', '500'), { worktrees: [] }),
    on(exact('worktree', 'ps', '--since', '7d'), { worktrees: [] }),
    on(exact('bot', 'chats', '--bot', 'demo-bot'), { bot: 'demo-bot', chats })
  )
  const source = new OrcaTreeSource(fake.cli, 'id:folder:treehome', () => now, () => {})
  const skeleton = await source.get()
  assert.equal(skeleton.bots[0]!.chats, undefined, 'the skeleton never waits for chats')
  await source.activitySettled()
  const filled = await source.get()
  assert.deepEqual(filled.bots[0]!.chats, chats)
  const reads = () => fake.calls.filter((args) => is('bot', 'chats')(args)).length
  const count = reads()
  now += 31_000
  await source.get()
  await source.activitySettled()
  assert.equal(reads(), count, 'chat lists cache for five minutes')
})
