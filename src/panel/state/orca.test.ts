// The Orca store's tree-push rule: an idle push applies, a push during a held drag waits.
import { assert, test } from 'orca/testing'
import type { OrcaTree } from '../../protocol'
import type { PluginBridge } from '../bridge'
import { deferRender } from '../app'
import { DeskState } from './core'

const tree = (at: number, bot = 'b'): OrcaTree => ({
  bots: [{ name: bot, agent: 'claude', host: { kind: 'local' }, self: false, projects: [] }],
  unowned: [],
  unreachable: [],
  at
})

const bridge = (): PluginBridge => ({
  request: () => new Promise(() => {}),
  on: () => ({ dispose() {} })
})

test('an idle tree push replaces the tree and redraws', () => {
  let renders = 0
  const store = new DeskState(bridge(), () => renders++, () => false)
  store.orca.applyTree(tree(100))
  assert.equal(store.s.tree?.at, 100)
  assert.equal(renders, 1)
  // A late, older push must not roll the tree back.
  store.orca.applyTree(tree(50, 'old'))
  assert.equal(store.s.tree?.at, 100)
  assert.equal(renders, 1)
})

test('a push during a held drag waits for the release', () => {
  let renders = 0
  let holding = true
  const store = new DeskState(bridge(), () => renders++, () => holding)
  const current = () => store.s.tree
  store.orca.applyTree(tree(100))
  assert.equal(current(), null)
  assert.equal(renders, 0)
  // Only the newest queued tree survives.
  store.orca.applyTree(tree(120, 'newer'))
  store.orca.applyTree(tree(110, 'older'))
  assert.equal(store.orca.flushTree(), true)
  assert.equal(current()?.at, 120)
  assert.equal(current()?.bots[0]?.name, 'newer')
  assert.equal(renders, 0, 'flush runs inside a render and must not notify')
  assert.equal(store.orca.flushTree(), false)
  // Once released, the next push applies normally.
  holding = false
  store.orca.applyTree(tree(130))
  assert.equal(current()?.at, 130)
  assert.equal(renders, 1)
})

test('setup subscribes to orca.tree.changed', () => {
  const handlers = new Map<string, (payload: never) => void>()
  const api: PluginBridge = {
    request: () => new Promise(() => {}),
    on: (name, handler) => {
      handlers.set(name, handler)
      return { dispose() {} }
    }
  }
  const store = new DeskState(api, () => {}, () => false)
  store.setup()
  const handler = handlers.get('orca.tree.changed')
  assert.ok(handler)
  handler!(tree(200) as never)
  assert.equal(store.s.tree?.at, 200)
})

test('a redraw waits for a held drag, except the navigation or unfold the person asked for', () => {
  assert.equal(deferRender(true, true, false), true)
  assert.equal(deferRender(true, false, false), true)
  assert.equal(deferRender(false, true, false), true)
  assert.equal(deferRender(true, true, true), false)
  assert.equal(deferRender(false, false, true), false)
  assert.equal(deferRender(false, false, false), false)
})

test('unfolding remembers the anchor row for the next redraw', () => {
  const store = new DeskState(bridge(), () => {}, () => false)
  store.orca.applyTree(tree(1))
  store.orca.toggleProject('p1')
  assert.deepEqual(store.orca.anchor, { kind: 'project', key: 'p1' })
  store.orca.expandProjects(['p1'])
  assert.deepEqual(store.orca.anchor, { kind: 'group', key: 'unowned' })
})

test('assign selects context for an existing agent reply and preserves a manual override until the target changes', () => {
  const store = new DeskState(bridge(), () => {})
  const target = { kind: 'agent' as const, id: 'local|term_a', agent: 'claude', handle: 'term_a', workspace: 'w', workspaceName: 'w', host: { kind: 'local' as const } }
  store.orca.startAssign('alice', { card: { title: '结果', content: '正文', tags: ['agent-result'] }, target })
  const mode = () => store.orca.assignMode(store.s.assign!)
  assert.equal(mode(), 'context')
  store.orca.updateAssign({ mode: 'process' })
  store.orca.updateAssign({ prompt: '跟进' })
  assert.equal(mode(), 'process')
  store.orca.updateAssign({ target: { ...target, handle: undefined } })
  assert.equal(mode(), 'process')
  store.orca.updateAssign({ target })
  assert.equal(mode(), 'context')
})

test('a refused direct handoff falls back to a worker on the target’s own machine', async () => {
  const calls: { name: string; input: Record<string, unknown> }[] = []
  const api: PluginBridge = {
    request: (name, input) => {
      calls.push({ name, input: (input ?? {}) as Record<string, unknown> })
      if (name === 'orca.agents') return Promise.resolve({ environment: 'dev-linux-a', agents: [{ id: 'claude', name: 'claude', default: true }] })
      if (name === 'orca.handoffAgent') return Promise.reject(new Error('No workspace matches'))
      if (name === 'orca.startWorker') {
        return Promise.resolve({
          id: 'oh_1', threadId: 'alice', cardTitle: '结果', ref: 'ctx_1', state: 'sent',
          autoSend: true, at: 1, updatedAt: 1,
          target: { kind: 'worker', workspace: 'id:repo::/example/workspaces/core-platform', workspaceName: 'core-platform', agent: 'claude' }
        })
      }
      return Promise.resolve({ handoffs: [] })
    },
    on: () => ({ dispose() {} })
  }
  const store = new DeskState(api, () => {})
  const host = { kind: 'remote' as const, environment: 'dev-linux-a' }
  const target = {
    kind: 'agent' as const,
    id: 'env:dev-linux-a|orca_session_id:s1',
    handle: 'orca_session_id:s1',
    workspace: 'id:repo::/example/workspaces/core-platform',
    workspaceName: 'core-platform',
    agent: 'claude',
    host
  }
  store.orca.startAssign('alice', { card: { title: '结果', content: '正文', tags: [] }, target })
  await store.orca.submitAssign()
  const direct = calls.find((call) => call.name === 'orca.handoffAgent')
  assert.deepEqual(direct?.input.host, host)
  const start = calls.find((call) => call.name === 'orca.startWorker')
  assert.ok(start, 'the refused send falls back to a worker')
  assert.deepEqual(start!.input.host, host, 'the fallback keeps the remote machine')
  assert.equal(start!.input.workspace, 'id:repo::/example/workspaces/core-platform')
  assert.equal(store.s.assign, null)
})

test('an unavailable direct path starts the worker without a failed send', async () => {
  const calls: { name: string; input: Record<string, unknown> }[] = []
  const api: PluginBridge = {
    request: (name, input) => {
      calls.push({ name, input: (input ?? {}) as Record<string, unknown> })
      if (name === 'orca.agents') return Promise.resolve({ environment: 'dev-linux-a', agents: [{ id: 'codex', name: 'codex', default: true }] })
      if (name === 'orca.canHandoff') return Promise.resolve({ ok: false, reason: '身份终端创建失败（id:folder:bots）：boom' })
      if (name === 'orca.startWorker') {
        return Promise.resolve({
          id: 'oh_1', threadId: 'alice', cardTitle: '结果', ref: 'ctx_1', state: 'sent',
          autoSend: true, at: 1, updatedAt: 1,
          target: { kind: 'worker', workspace: 'id:repo::/example/workspaces/core-platform', workspaceName: 'core-platform', agent: 'codex' }
        })
      }
      return Promise.resolve({ handoffs: [] })
    },
    on: () => ({ dispose() {} })
  }
  const store = new DeskState(api, () => {})
  const target = {
    kind: 'agent' as const,
    id: 'env:dev-linux-a|orca_session_id:s1',
    handle: 'orca_session_id:s1',
    workspace: 'id:repo::/example/workspaces/core-platform',
    workspaceName: 'core-platform',
    agent: 'codex',
    host: { kind: 'remote' as const, environment: 'dev-linux-a' }
  }
  store.orca.startAssign('alice', { card: { title: '结果', content: '正文', tags: [] }, target })
  await store.orca.submitAssign()
  assert.equal(calls.some((call) => call.name === 'orca.handoffAgent'), false, 'no send that would be refused')
  assert.ok(calls.some((call) => call.name === 'orca.startWorker'), 'the worker starts on the one click')
  assert.match(store.s.toast?.text ?? '', /无法直达/)
  assert.match(store.s.toast?.text ?? '', /身份终端创建失败/)
  assert.equal(store.s.assign, null)
})

test('submitAssign carries the picked bot chat id to the bridge', async () => {
  const calls: { name: string; input: Record<string, unknown> }[] = []
  const api: PluginBridge = {
    request: (name, input) => {
      calls.push({ name, input: (input ?? {}) as Record<string, unknown> })
      if (name === 'orca.handoffBot') {
        return Promise.resolve({
          id: 'oh_chat', threadId: 'alice', cardTitle: '结果', ref: 'msg_1', state: 'sent',
          autoSend: true, at: 1, updatedAt: 1,
          target: { kind: 'bot', bot: 'demo-bot', host: { kind: 'local' }, chat: 'c2' }
        })
      }
      return Promise.resolve({ handoffs: [] })
    },
    on: () => ({ dispose() {} })
  }
  const store = new DeskState(api, () => {})
  store.orca.startAssign('alice', {
    card: { title: '结果', content: '正文', tags: [] },
    target: { kind: 'bot', bot: 'demo-bot', host: { kind: 'local' }, chat: 'c2', chatTitle: '接口联调' }
  })
  await store.orca.submitAssign()
  const call = calls.find((item) => item.name === 'orca.handoffBot')
  assert.equal(call?.input.chat, 'c2')
  assert.equal(call?.input.bot, 'demo-bot')
})

test('the worker sees the thread disappear and return around card editing and assignment', () => {
  const threads: string[] = []
  const store = new DeskState({
    ...bridge(),
    request(name, input) {
      if (name === 'presence.update') threads.push((input as { thread: string }).thread)
      return new Promise(() => {})
    }
  }, () => {})
  store.chat.open('alice')
  store.review.startCard('alice')
  store.review.closeEditor()
  store.orca.startAssign('alice')
  store.orca.cancelAssign()
  assert.deepEqual(threads, ['alice', '', 'alice', '', 'alice'])
})

test('reconnecting republishes the current thread after the worker loses presence', () => {
  const threads: string[] = []
  const store = new DeskState({
    ...bridge(),
    async request(name, input) {
      if (name === 'presence.update') threads.push((input as { thread: string }).thread)
    }
  }, () => {})
  store.chat.open('alice')
  store.session.onStatus('disconnected')
  store.session.onStatus('connected')
  assert.deepEqual(threads, ['alice', 'alice'])
})

test('agent catalogs are scoped to host and worktree, with explicit selection ahead of the reported default', async () => {
  const calls: any[] = []
  const store = new DeskState({ ...bridge(), async request(name, input: any) {
    if (name !== 'orca.agents') return { bots: [], unowned: [], at: 1, unreachable: [] }
    calls.push(input)
    const agents = input.environment === 'local' ? [
      { id: 'codex', name: 'OpenAI Codex', default: true }, { id: 'agy', name: 'Google Antigravity' }
    ] : [{ id: 'agy', name: 'Google Antigravity' }]
    return { ...input, agents }
  } }, () => {})
  const target = { kind: 'workspace' as const, selector: 'w', name: 'demo' }
  store.orca.startAssign('peer', { prompt: '审阅', target })
  const form = store.s.assign!, picker = form.agents
  await picker.use({ environment: 'local', worktree: 'w' })
  assert.equal(picker.value, 'codex')
  assert.equal(calls.length, 1)
  store.orca.updateAssign({ target: { ...target, host: { kind: 'remote', environment: 'dev-linux-a' } } })
  await picker.use({ environment: 'dev-linux-a', worktree: 'w' })
  assert.equal(picker.value, '')
  assert.equal(store.orca.assignReady(store.s.assign!), false)
  picker.select('agy')
  assert.equal(store.orca.assignReady(store.s.assign!), true)
  await picker.use({ environment: 'local', worktree: 'w' })
  assert.equal(picker.value, 'agy')
  await picker.use({ environment: 'local', worktree: 'other' })
  assert.equal(calls.length, 3)
  store.orca.startAssign('peer', { prompt: 'another', target })
  assert.equal(store.s.assign?.agents.value, 'codex')
})

test('stale catalog permits a worker and an empty catalog blocks only worker creation', async () => {
  const calls: any[] = []
  const scope = { environment: 'gpu-node-b', worktree: 'w' }
  const store = new DeskState({ ...bridge(), async request(name, input: any) {
    calls.push({ name, input })
    if (name === 'orca.agents') return input.force ? { ...scope, agents: [], error: '未能读取列表' } :
      { ...scope, agents: [{ id: 'remote/tool', name: 'Remote', default: true }], stale: true }
    if (name === 'orca.canHandoff') return { ok: true }
    if (name === 'orca.handoffAgent') return { id: 'h', updatedAt: 1 }
    return { bots: [], unowned: [], at: 1, unreachable: [], handoffs: [] }
  } }, () => {})
  const host = { kind: 'remote' as const, environment: scope.environment }
  store.orca.startAssign('peer', { prompt: '核查', target: { kind: 'workspace', selector: 'w', name: 'W', host } })
  const form = store.s.assign!
  await form.agents.use(scope)
  assert.equal(form.agents.result?.stale, true)
  assert.equal(store.orca.assignReady(form), true)
  form.agents.retry()
  await store.orca.loadAgents(scope)
  assert.equal(form.agents.result?.error, '未能读取列表')
  assert.equal(store.orca.assignReady(form), false)
  await store.orca.submitAssign()
  assert.equal(calls.some(c => c.name === 'orca.startWorker'), false)
  assert.deepEqual(calls.filter(c => c.name === 'orca.agents').at(-1)?.input, { ...scope, force: true })
  store.orca.updateAssign({ target: { kind: 'agent', id: 'a', handle: 'term_1', workspace: 'w', workspaceName: 'W', host, agent: 'agy' } })
  assert.equal(store.orca.assignReady(store.s.assign!), true)
  await store.orca.submitAssign()
  assert.equal(calls.some(c => c.name === 'orca.handoffAgent'), true)
})
