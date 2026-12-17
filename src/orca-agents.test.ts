import { assert, test } from 'orca/testing'
import { OrcaAgents } from './orca-agents'
import { OrcaCli, type SpawnResult } from './orca-bridge'

// Agent rows recorded from Orca 1.4.300's local and remote-a CLI responses.
const local = [
  { id: 'claude', name: 'Claude', default: false },
  { id: 'claude-agent-teams', name: 'Claude Agent Teams', default: false },
  { id: 'codex', name: 'Codex', default: false },
  { id: 'antigravity', name: 'Antigravity', default: true },
  { id: 'kimi', name: 'Kimi', default: false }
]
const remote = [
  ...local.slice(0, 3),
  { id: 'opencode', name: 'OpenCode', default: false },
  { ...local[3], default: false }, local[4],
  { id: 'openclaw', name: 'OpenClaw', default: false }
]

function response(agents: unknown): SpawnResult {
  return { stdout: JSON.stringify({ ok: true, result: { agents } }), code: 0, timedOut: false }
}
const missing = { stdout: '{"ok":false,"error":{"code":"selector_not_found","message":"selector_not_found"}}', code: 1, timedOut: false }

function replay(...responses: SpawnResult[]) {
  const calls: string[][] = []
  let now = 0
  const cli = new OrcaCli(async (_bin, args) => {
    calls.push(args)
    const next = responses.shift()
    if (!next) throw new Error('Unexpected CLI call')
    return next
  }, 'orca')
  return { agents: new OrcaAgents(cli.run.bind(cli), () => now), calls, advance(ms: number) { now += ms } }
}

test('orca.agents queries the selected environment/worktree and preserves CLI order and default', async () => {
  const { agents, calls } = replay(response(local), response(remote))
  const here = await agents.get({})
  const target = { environment: 'remote-a', worktree: 'name:ctx-handled-context' }
  const there = await agents.get(target)
  assert.deepEqual(calls, [
    ['agent', 'installed', '--environment', 'local', '--json'],
    ['agent', 'installed', '--environment', 'remote-a', '--worktree', target.worktree, '--json']
  ])
  assert.deepEqual(here, { environment: 'local', agents: local.map(({ id, name, default: selected }) => selected ? { id, name, default: true } : { id, name }) })
  assert.deepEqual(there, { ...target, agents: remote.map(({ id, name }) => ({ id, name })) })
})

test('orca.agents caches for 60 seconds and shares concurrent reads and forced refreshes', async () => {
  const { agents, calls, advance } = replay(response(local), response([]), response(local))
  const [first, second] = await Promise.all([agents.get(), agents.get({ force: true })])
  assert.deepEqual(first, second)
  advance(59_999)
  assert.deepEqual(await agents.get({ environment: 'local', worktree: '' }), first)
  assert.equal(calls.length, 1)
  advance(1)
  assert.deepEqual(await agents.get(), { environment: 'local', agents: [] })
  const refreshed = await Promise.all([agents.get({ force: true }), agents.get(), agents.get({ force: true })])
  assert.deepEqual(refreshed, [first, first, first])
  assert.equal(calls.length, 3)
})

test('orca.agents serves stale data only for the same target and recovers after timeout', async () => {
  const { agents, calls } = replay(response(local), { code: null, stdout: '', timedOut: true }, missing, missing, response([]))
  const target = { environment: 'local', worktree: 'name:ctx-handled-context' }
  const first = await agents.get(target)
  const stale = await agents.get({ ...target, force: true })
  assert(stale.error?.includes('超时'))
  assert.deepEqual(stale, { ...first, stale: true, error: stale.error })
  for (const other of [{ ...target, environment: 'remote-a' }, { ...target, worktree: 'name:podpost-nonexistent-discovery-target' }]) {
    assert.deepEqual(await agents.get(other), { ...other, agents: [], error: 'selector_not_found' })
  }
  assert.deepEqual(await agents.get(target), { ...target, agents: [] })
  assert.equal(calls.length, 5)
})

test('orca.agents distinguishes an empty successful snapshot from an invalid CLI response', async () => {
  const { agents } = replay(response([]), response(null))
  const empty = await agents.get()
  assert.deepEqual(empty, { environment: 'local', agents: [] })
  const invalid = await agents.get({ force: true })
  assert(invalid.error)
  assert.deepEqual(invalid, { ...empty, stale: true, error: invalid.error })
})
