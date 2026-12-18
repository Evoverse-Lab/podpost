import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { CompositeAdapter } from './composite-adapter'
import {
  groupWorkspacesByProject,
  normalizeHandoffMode,
  normalizeHostHandoffInput,
  toExecutionMode,
  type HostAdapter,
  type HostHandoffAgentInput,
  type HostHandoffBotInput,
  type HostStartWorkerInput
} from './types'
import type { OrcaHandoff, OrcaTree } from '../protocol'

const CARD = { kind: 'todo' as const, title: 'Review PR #42', content: 'Check multi-host routing', tags: ['v0.5'] }

function fakeAdapter(
  id: string,
  overrides: Partial<HostAdapter> & {
    treeData?: OrcaTree
    installed?: { id: string; name: string; default?: boolean }[]
    handoffList?: OrcaHandoff[]
  } = {}
): HostAdapter & { calls: { method: string; input: unknown }[] } {
  const calls: { method: string; input: unknown }[] = []
  const makeHandoff = (kind: 'bot' | 'agent' | 'worker', ref: string): OrcaHandoff => ({
    id: `${id}_${ref}`,
    threadId: 'bob',
    cardTitle: CARD.title,
    target:
      kind === 'bot'
        ? { kind: 'bot', bot: `${id}-bot`, host: { kind: 'local' } }
        : kind === 'agent'
          ? { kind: 'agent', handle: `${id}:sess-1`, workspaceName: 'repo', agent: id, host: { kind: 'local' } }
          : { kind: 'worker', workspace: `${id}:/repo`, workspaceName: 'repo', agent: id },
    ref,
    state: 'sent',
    autoSend: true,
    at: Date.now(),
    updatedAt: Date.now()
  })

  return {
    id,
    kind: id,
    displayName: id,
    calls,
    capabilities: {
      bots: true,
      sessions: true,
      newSession: true,
      terminalTyping: false,
      settings: false,
      remoteHosts: false,
      ...(overrides.capabilities ?? {})
    },
    start() { calls.push({ method: 'start', input: null }) },
    stop() { calls.push({ method: 'stop', input: null }) },
    async isAvailable() { return true },
    async tree(refresh) {
      calls.push({ method: 'tree', input: { refresh } })
      return overrides.treeData ?? { bots: [], unowned: [], unreachable: [], at: 1000 }
    },
    async installedAgents(input = {}) {
      calls.push({ method: 'installedAgents', input })
      return {
        environment: input.environment || 'local',
        ...(input.worktree ? { worktree: input.worktree } : {}),
        agents: overrides.installed ?? []
      }
    },
    async canHandoff() { return { ok: true } },
    async handoffs() { return overrides.handoffList ?? [] },
    async handoffBot(input: HostHandoffBotInput) {
      calls.push({ method: 'handoffBot', input })
      return makeHandoff('bot', `bot_${input.bot}`)
    },
    async handoffAgent(input: HostHandoffAgentInput) {
      calls.push({ method: 'handoffAgent', input })
      return makeHandoff('agent', input.handle)
    },
    async startWorker(input: HostStartWorkerInput) {
      calls.push({ method: 'startWorker', input })
      return makeHandoff('worker', input.workspace)
    },
    ...overrides
  }
}

test('HostAdapter mode and input normalizers map continue/context_only and autoReply', () => {
  assert.equal(normalizeHandoffMode('continue'), 'process')
  assert.equal(normalizeHandoffMode('context_only'), 'context')
  assert.equal(normalizeHandoffMode('process'), 'process')
  assert.equal(normalizeHandoffMode('context'), 'context')
  assert.equal(toExecutionMode('process'), 'continue')
  assert.equal(toExecutionMode('context'), 'context_only')

  const normalized = normalizeHostHandoffInput({
    threadId: 'bob',
    card: CARD,
    executionMode: 'context_only',
    autoReply: false
  })
  assert.equal(normalized.mode, 'context')
  assert.equal(normalized.autoSend, false)

  const projects = groupWorkspacesByProject([
    { selector: 'path:/repo-a', name: 'main', path: '/repo-a', branch: 'main', kind: 'worktree', host: { kind: 'local' }, projectId: 'p1', projectName: 'Podpost' },
    { selector: 'path:/repo-b', name: 'feat', path: '/repo-b', branch: 'feat', kind: 'worktree', host: { kind: 'local' }, projectId: 'p1', projectName: 'Podpost' }
  ])
  assert.equal(projects.length, 1)
  assert.equal(projects[0]!.workspaces.length, 2)
})

test('CompositeAdapter merges trees across hosts, isolates failures, and routes handoffs to owning adapters', async () => {
  const claude = fakeAdapter('claude-code', {
    ownsHandle: h => h.startsWith('claude:'),
    ownsAgent: a => a === 'claude',
    installed: [{ id: 'claude', name: 'Claude Code', default: true }],
    treeData: {
      bots: [{
        name: 'Claude Reviewer',
        agent: 'claude',
        host: { kind: 'local' },
        self: false,
        projects: []
      }],
      unowned: [{
        id: 'repo-1',
        name: 'podpost',
        workspaces: [{
          selector: 'claude:/work/podpost',
          host: { kind: 'local' },
          name: 'podpost',
          branch: 'main',
          path: '/work/podpost',
          kind: 'worktree',
          agents: [{ agent: 'claude', state: 'idle', title: 'Session A', terminalId: null, handle: 'claude:sess-a', worker: false }]
        }]
      }],
      unreachable: [],
      at: 2000
    }
  })

  const codex = fakeAdapter('codex', {
    ownsHandle: h => h.startsWith('codex:'),
    ownsAgent: a => a === 'codex',
    installed: [{ id: 'codex', name: 'Codex' }],
    treeData: {
      bots: [{
        name: 'Codex Builder',
        agent: 'codex',
        host: { kind: 'local' },
        self: false,
        projects: []
      }],
      unowned: [{
        id: 'repo-1',
        name: 'podpost',
        workspaces: [{
          selector: 'codex:/work/podpost',
          host: { kind: 'local' },
          name: 'podpost',
          branch: 'main',
          path: '/work/podpost',
          kind: 'worktree',
          agents: [{ agent: 'codex', state: 'working', title: 'Session B', terminalId: null, handle: 'codex:sess-b', worker: false }]
        }]
      }],
      unreachable: ['gpu-box'],
      at: 3000
    }
  })

  const broken = fakeAdapter('broken', {
    async tree() { throw new Error('offline') }
  })

  const composite = new CompositeAdapter([claude, codex, broken])
  const tree = await composite.tree(true)
  assert.deepEqual(tree.bots.map(b => b.name), ['Claude Reviewer', 'Codex Builder'])
  assert.equal(tree.unowned.length, 1)
  assert.equal(tree.unowned[0]!.workspaces.length, 1)
  // Both Claude Code and Codex sessions merged onto the same local workspace path!
  assert.deepEqual(tree.unowned[0]!.workspaces[0]!.agents.map(a => a.handle), ['claude:sess-a', 'codex:sess-b'])
  assert.deepEqual(tree.unreachable, ['gpu-box'])
  assert.equal(tree.at, 3000)

  const agents = await composite.installedAgents()
  assert.deepEqual(agents.agents.map(a => a.id), ['claude', 'codex'])

  await composite.handoffBot({ bot: 'Codex Builder', host: { kind: 'local' }, threadId: 'bob', card: CARD })
  assert.equal(codex.calls.filter(c => c.method === 'handoffBot').length, 1)
  assert.equal(claude.calls.filter(c => c.method === 'handoffBot').length, 0)

  await composite.handoffAgent({ handle: 'claude:sess-a', workspaceName: 'podpost', agent: 'claude', host: { kind: 'local' }, threadId: 'bob', card: CARD })
  assert.equal(claude.calls.filter(c => c.method === 'handoffAgent').length, 1)

  await composite.startWorker({ workspace: 'claude:/work/podpost', workspaceName: 'podpost', agent: 'codex', threadId: 'bob', card: CARD, executionMode: 'continue', autoReply: true })
  const workerCall = codex.calls.find(c => c.method === 'startWorker')
  assert.ok(workerCall)
  assert.equal((workerCall.input as HostStartWorkerInput).mode, 'process')
  assert.equal((workerCall.input as HostStartWorkerInput).autoSend, true)
})
