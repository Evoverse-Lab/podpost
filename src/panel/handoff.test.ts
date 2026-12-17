// Drop resolution and the confirmation dialogs: where a card goes, and what every
// dialog offers by default (agent type, auto-send).
import { assert, test } from 'orca/testing'
import type { ChatMessage, OrcaAgentNode, OrcaBotNode, OrcaProjectNode, OrcaTree, OrcaWorkspaceNode } from '../protocol'
import { agentHandoffSpec, agentTarget, botHandoffSpec, dragClaimNotice, resolveDrop, retrySource, terminalSpec, withClaimHint, workerPickerSpec, workerStartSpec } from './handoff'
import { DeskState } from './state'
import { buildTree } from './tree'

const agent = (overrides: Partial<OrcaAgentNode> = {}): OrcaAgentNode => ({
  agent: 'claude',
  state: 'working',
  terminalId: null,
  worker: false,
  ...overrides
})

const workspace = (name: string, agents: OrcaAgentNode[] = [], overrides: Partial<OrcaWorkspaceNode> = {}): OrcaWorkspaceNode => ({
  selector: `id:repo::/example/workspaces/${name}`,
  name,
  branch: `refs/heads/${name}`,
  path: `/example/workspaces/${name}`,
  kind: 'worktree',
  agents,
  ...overrides
})

const project = (name: string, workspaces: OrcaWorkspaceNode[]): OrcaProjectNode => ({ id: `repo-${name}`, name, workspaces })

const bot = (name: string, projects: OrcaProjectNode[], overrides: Partial<OrcaBotNode> = {}): OrcaBotNode => ({
  name,
  agent: 'claude',
  host: { kind: 'local' },
  self: false,
  projects,
  ...overrides
})

const tree = (overrides: Partial<OrcaTree> = {}): OrcaTree => ({ bots: [], unowned: [], unreachable: [], at: 0, ...overrides })

const model = buildTree(
  tree({
    bots: [
      bot('demo-bot', [project('core-engineering', [workspace('w1', [agent({ terminalId: 't1' }), agent({ agent: 'codex', worker: true })])])], { self: true }),
      bot('remote', [], { host: { kind: 'remote', environment: 'gpu-node-b' } })
    ]
  })
)

test('a bot row resolves to that bot, in display order', () => {
  const action = resolveDrop(model, { kind: 'bot', index: 0 })
  assert.equal(action?.kind, 'bot')
  assert.equal(action?.kind === 'bot' ? action.bot.name : '', 'demo-bot')
  const remote = resolveDrop(model, { kind: 'bot', index: 1 })
  assert.equal(remote?.kind === 'bot' ? remote.bot.host.kind : '', 'remote')
})

test('a workspace row resolves to that workspace', () => {
  const action = resolveDrop(model, { kind: 'workspace', index: 0 })
  assert.equal(action?.kind, 'workspace')
  assert.equal(action?.kind === 'workspace' ? action.entry.workspace.name : '', 'w1')
})

test('every agent row is a target; its handle decides direct or worker fallback', () => {
  const live = resolveDrop(model, { kind: 'agent', index: 0 })
  assert.equal(live?.kind, 'agent')
  assert.equal(live?.kind === 'agent' ? live.entry.agent.terminalId : '', 't1')
  // A worker agent (no terminal) is still a target: the panel starts a same-type worker.
  const worker = resolveDrop(model, { kind: 'agent', index: 1 })
  assert.equal(worker?.kind, 'agent')
  assert.equal(worker?.kind === 'agent' ? worker.entry.agent.agent : '', 'codex')
})

test('the dashed zone is the picker; a chat drop is a peer send', () => {
  assert.deepEqual(resolveDrop(model, { kind: 'new-agent' }), { kind: 'picker' })
  assert.deepEqual(resolveDrop(model, { kind: 'chat', peer: 'alice' }), { kind: 'peer', peer: 'alice' })
  assert.deepEqual(resolveDrop(model, { kind: 'peer', peer: 'bob' }), { kind: 'peer', peer: 'bob' })
  // Nothing to resolve before the tree arrives, or for a stale index.
  assert.equal(resolveDrop(null, { kind: 'bot', index: 0 }), null)
  assert.equal(resolveDrop(model, { kind: 'bot', index: 9 }), null)
  assert.equal(resolveDrop(model, { kind: 'workspace', index: 9 }), null)
})

test('the bot dialog names the card and the bot, and auto-sends by default', () => {
  const spec = botHandoffSpec('重做面板', 'demo-bot', 'alice')
  assert.equal(spec.title, '交给 bot')
  assert.match(spec.body, /重做面板/)
  assert.match(spec.body, /demo-bot/)
  assert.equal(spec.confirmLabel, '交给 bot')
  assert.deepEqual(spec.toggle, { label: '完成后自动发回给 alice', checked: true })
  assert.match(spec.note ?? '', /交接/)
})

test('worker dialog specs leave agent discovery to the selected workspace', () => {
  const spec = workerStartSpec('重做面板', 'w1', 'alice')
  assert.deepEqual(spec.fields?.map(field => field.key), ['mode'])
})

test('the picker asks for a workspace and an agent type', () => {
  const spec = workerPickerSpec('重做面板', 'alice', [{ value: 'id:a', label: 'A / w1' }])
  assert.equal(spec.title, '新建 Agent')
  const space = spec.fields?.find((item) => item.key === 'workspace')
  assert.equal(space?.value, 'id:a')
  assert.deepEqual(space?.options, [{ value: 'id:a', label: 'A / w1' }])
  assert.equal(spec.fields?.some(item => item.key === 'agent'), false)
  assert.equal(spec.toggle?.checked, true)
})

test('the terminal fallback says Orca does not track it', () => {
  const spec = terminalSpec('重做面板', 'w1 / claude')
  assert.equal(spec.note, '直接输入到终端，Orca 不跟踪。')
  assert.equal(spec.secondaryLabel, '发送并回车')
  assert.equal(spec.toggle, undefined)
})

test('the auto-send switch writes back to the open dialog', () => {
  const state = new DeskState({ request: async () => ({}), on: () => ({ dispose() {} }) } as never, () => {})
  state.ui.ask({ title: 't', body: 'b', confirmLabel: 'ok', toggle: { label: '完成后自动发回给 alice', checked: true }, run: async () => {} })
  assert.equal(state.s.dialog?.toggle?.checked, true)
  state.ui.setDialogToggle(false)
  assert.equal(state.s.dialog?.toggle?.checked, false)
  state.ui.setDialogField('missing', 'x')
  assert.equal(state.s.dialog?.fields, undefined)
})

test('an agent dialog is direct with a handle, a worker fallback without one', () => {
  const direct = agentHandoffSpec('卡', 'claude', 'w1', 'alice', true, true)
  assert.equal(direct.confirmLabel, '交给 Agent')
  assert.equal(direct.secondaryLabel, '输入到终端')
  assert.match(direct.note ?? '', /已有 agent/)
  const fallback = agentHandoffSpec('卡', 'codex', 'w1', 'alice', false, false)
  assert.equal(fallback.confirmLabel, '开始 worker')
  assert.equal(fallback.secondaryLabel, undefined)
  assert.match(fallback.title, /无法直接接收/)
  assert.match(fallback.body, /新起一个 worker/)
})

test('an unavailable direct path is stated once in the same confirmation', () => {
  const spec = agentHandoffSpec('卡', 'codex', 'core-platform', 'alice', false, false, 'process', '身份终端创建失败（id:folder:x）：boom')
  assert.equal(spec.title, '无法直达，改为起 worker')
  assert.equal(spec.confirmLabel, '开始 worker')
  assert.match(spec.body, /Orca 无法把《卡》直达给「codex」（core-platform）：身份终端创建失败/)
  assert.match(spec.body, /新起一个 worker/)
  assert.match(spec.note ?? '', /活着的终端或聊天 agent/)
})

test('a failed dialog action hands over to a fallback dialog and keeps the reason', async () => {
  const state = new DeskState({ request: async () => ({}), on: () => ({ dispose() {} }) } as never, () => {})
  let seen = ''
  state.ui.ask({
    title: '交给 Agent',
    body: 'b',
    confirmLabel: '交给 Agent',
    run: async () => {
      throw new Error('no workspace matches --worktree')
    },
    onError: (error) => {
      seen = error instanceof Error ? error.message : String(error)
      state.ui.ask({
        title: '直达失败，改为起 worker',
        body: `直达失败：${seen}。改为起 worker？`,
        confirmLabel: '开始 worker',
        run: async () => {}
      })
    }
  })
  await state.ui.confirmDialog()
  assert.match(seen, /no workspace matches/)
  assert.equal(state.s.dialog?.title, '直达失败，改为起 worker')
  assert.match(state.s.dialog?.body ?? '', /直达失败：no workspace matches/)
  assert.match(state.s.dialog?.error ?? '', /no workspace matches/)
})

test('agentTarget: an agent in an unclaimed remote workspace keeps its machine', () => {
  const cloud = { kind: 'remote', environment: 'dev-linux-a' } as const
  const live = agent({ handle: 'orca_session_id:s1' })
  const robots = workspace('core-platform', [live], { host: cloud })
  const entryOf = (node: OrcaAgentNode, ws: OrcaWorkspaceNode, owner: OrcaBotNode | null = null) => {
    const holder = { ...ws, agents: [node] }
    return buildTree(
      tree(
        owner
          ? { bots: [{ ...owner, projects: [project('p', [holder])] }] }
          : { unowned: [project('p', [holder])] }
      )
    ).agents[0]!
  }
  // The bug this pins: no bot row means no bot host, and the workspace's own host must win.
  assert.deepEqual(agentTarget(entryOf(live, robots)).host, cloud)
  assert.deepEqual(agentTarget(entryOf(live, robots)), {
    kind: 'agent',
    id: 'env:dev-linux-a|orca_session_id:s1',
    handle: 'orca_session_id:s1',
    workspace: robots.selector,
    workspaceName: 'core-platform',
    agent: 'claude',
    host: cloud
  })
  // A bot host still applies when the workspace row carries none.
  const remote = bot('remote', [], { host: cloud })
  const remoteEntry = entryOf(agent(), workspace('w1'), remote)
  assert.deepEqual(agentTarget(remoteEntry).host, cloud)
  const bare = agentTarget(entryOf(agent(), workspace('w1')))
  assert.equal(bare.kind === 'agent' ? bare.handle : 'unexpected', undefined)
})

test('a claimed card warns in the handoff dialog and still goes through', () => {
  const spec = workerStartSpec('发布检查', 'core-engineering', 'alice')
  const warned = withClaimHint(spec, '已被 claude 领取')
  assert.match(warned.note ?? '', /^已被 claude 领取，继续会把卡片交给新的目标。/)
  assert.equal(warned.note?.includes(spec.note ?? ''), true)
  assert.equal(warned.confirmLabel, spec.confirmLabel)
  assert.equal(warned.title, spec.title)
  // No claim, no warning: the dialog is untouched.
  assert.equal(withClaimHint(spec, undefined), spec)
  assert.equal(withClaimHint(spec, ''), spec)
})

test('a dragged card an agent already holds warns, an expired lease does not', () => {
  const live = { agent: 'claude', host: 'dev-linux-a', expiresAt: Date.now() + 60_000 }
  const messages = [
    { id: 'm1', claim: live },
    { id: 'm2', claim: { ...live, agent: 'codex', expiresAt: Date.now() - 1 } },
    { id: 'm3', claim: null }
  ]
  assert.equal(dragClaimNotice(messages, 'm1'), '已被 claude 领取')
  assert.equal(dragClaimNotice(messages, 'm2'), undefined)
  assert.equal(dragClaimNotice(messages, 'm3'), undefined)
  assert.equal(dragClaimNotice(messages, undefined), undefined)
  assert.equal(dragClaimNotice(messages, 'unknown'), undefined)
})

test('a result draft retries with the original card, never the Re card itself', () => {
  const original = { kind: 'todo' as const, title: '整理接口', content: '把 v2 接口列出来', tags: ['api'] }
  const messages: ChatMessage[] = [
    { id: 'card-1', threadId: 'alice', from: 'alice', to: 'me', type: 'card', card: original, at: 1, read: true }
  ]
  const draft = { kind: 'info' as const, title: 'Re: 整理接口（未完成）', content: '拒绝处理', tags: ['agent-result', 'handoff-failed', 're:card-1'] }
  assert.deepEqual(retrySource(draft, messages), { card: original, cardId: 'card-1' })
  // Not a result card, or the original is not loaded: no retry target rather than the wrong card.
  assert.equal(retrySource({ ...draft, tags: ['agent-result'] }, messages), null)
  assert.equal(retrySource({ ...draft, tags: ['re:missing'] }, messages), null)
  assert.equal(retrySource({ ...draft, tags: ['re:card-1'] }, []), null)
})

test('the bot dialog names the picked chat, and a bare bot says Home — never a new chat', () => {
  const picked = botHandoffSpec('整理接口', 'demo-bot', 'alice', { title: '接口联调' })
  assert.match(picked.body, /接口联调/)
  assert.match(picked.body, /已有会话/)
  assert.match(picked.note ?? '', /已有会话/)
  const home = botHandoffSpec('整理接口', 'demo-bot', 'alice', { title: 'Home', home: true })
  assert.match(home.body, /主对话「Home」/)
  assert.match(home.note ?? '', /不会新开会话/)
  const fresh = botHandoffSpec('整理接口', 'demo-bot', 'alice')
  assert.match(fresh.note ?? '', /主对话/)
  assert.equal(/新聊天/.test(fresh.note ?? ''), false, 'a bare bot is not sold as a new chat')
})
