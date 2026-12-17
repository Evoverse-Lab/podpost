// The Orca hierarchy: bot order, fold rules, the flattened rows and drop-target indexes.
import { assert, test } from 'orca/testing'
import type { OrcaAgentNode, OrcaBotNode, OrcaHandoff, OrcaProjectNode, OrcaTree, OrcaWorkspaceNode } from '../protocol'
import {
  buildTree,
  chatListKey,
  handoffView,
  hostTag,
  isSelectedAgent,
  isSelectedBot,
  isSelectedChat,
  orderBots,
  projectOpen,
  rowHost,
  unreachableText,
  workspaceStatus
} from './tree'

const agent = (overrides: Partial<OrcaAgentNode> = {}): OrcaAgentNode => ({
  agent: 'claude',
  state: 'idle',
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

const project = (name: string, workspaces: OrcaWorkspaceNode[], id: string | null = `repo-${name}`): OrcaProjectNode => ({
  id,
  name,
  workspaces
})

const bot = (name: string, projects: OrcaProjectNode[], overrides: Partial<OrcaBotNode> = {}): OrcaBotNode => ({
  name,
  agent: 'claude',
  host: { kind: 'local' },
  self: false,
  projects,
  ...overrides
})

const tree = (overrides: Partial<OrcaTree> = {}): OrcaTree => ({
  bots: [],
  unowned: [],
  unreachable: [],
  at: 0,
  ...overrides
})

test('the self bot comes first, then bots by name', () => {
  const bots = [bot('zeta', []), bot('demo-bot', [], { self: true }), bot('alpha', [])]
  assert.deepEqual(orderBots(bots).map((item) => item.name), ['demo-bot', 'alpha', 'zeta'])
  assert.deepEqual(orderBots([bot('b', []), bot('a', [])]).map((item) => item.name), ['a', 'b'])
})

test('rows nest bot → project → workspace → agent, with unowned last', () => {
  const model = buildTree(
    tree({
      bots: [
        bot('alpha', [project('p1', [workspace('w1', [agent({ title: 'task one', state: 'working' })])])]),
        bot('demo-bot', [], { self: true })
      ],
      unowned: [project('loose', [workspace('w9', [agent({ title: 'loose task', state: 'working' })])], null)]
    })
  )
  assert.deepEqual(
    model.rows.map((row) =>
      row.kind === 'bot' ? `bot:${row.bot.name}`
        : row.kind === 'group' ? 'group'
          : row.kind === 'chats' ? `chats@${row.depth}`
            : row.kind === 'chat' ? `chat:${row.chat.title}@${row.depth}`
              : row.kind === 'project' ? `project:${row.name}@${row.depth}`
                : row.kind === 'workspace' ? `ws:${row.entry.workspace.name}@${row.depth}`
                  : `agent:${row.entry.agent.title}@${row.depth}`),
    ['bot:demo-bot', 'bot:alpha', 'project:p1@1', 'ws:w1@2', 'agent:task one@3', 'group', 'project:loose@1', 'ws:w9@2', 'agent:loose task@3']
  )
})

test('a project with a running agent opens; an idle one stays folded', () => {
  const running = project('running', [workspace('w1', [agent({ state: 'working' })])])
  const idle = project('idle', [workspace('w2', [agent({ state: 'idle' })])])
  assert.equal(projectOpen(running, {}), true)
  assert.equal(projectOpen(idle, {}), false)
  const model = buildTree(tree({ bots: [bot('b', [running, idle])] }))
  const rows = model.rows.map((row) => (row.kind === 'project' ? `${row.name}:${row.open}` : row.kind === 'workspace' ? row.entry.workspace.name : row.kind))
  assert.deepEqual(rows, ['bot', 'running:true', 'w1', 'agent', 'idle:false'])
})

test('an explicit fold wins over the default, in both directions', () => {
  const running = project('running', [workspace('w1', [agent({ state: 'working' })])])
  const idle = project('idle', [workspace('w2', [agent({ state: 'idle' })])])
  const botNode = bot('b', [running, idle])
  const collapsed = { [`b|repo-running|running`]: true, [`b|repo-idle|idle`]: false }
  const model = buildTree(tree({ bots: [botNode] }), collapsed)
  const names = model.rows.filter((row) => row.kind === 'workspace').map((row) => (row.kind === 'workspace' ? row.entry.workspace.name : ''))
  assert.deepEqual(names, ['w2'])
})

test('a folded project contributes no rows and no drop targets', () => {
  const model = buildTree(
    tree({
      bots: [bot('b', [project('p', [workspace('w1'), workspace('w2', [agent()])])])]
    }),
    { 'b|repo-p|p': true }
  )
  assert.equal(model.workspaces.length, 0)
  assert.equal(model.agents.length, 0)
  assert.deepEqual(model.rows.map((row) => row.kind), ['bot', 'project'])
})

test('workspace and agent indexes follow the rows, unowned included', () => {
  const model = buildTree(
    tree({
      bots: [bot('a', [project('p1', [workspace('w1', [agent({ agent: 'codex', state: 'working' })])])])],
      unowned: [project('loose', [workspace('w2', [agent({ state: 'working' })])], null)]
    })
  )
  assert.deepEqual(model.workspaces.map((entry) => entry.workspace.name), ['w1', 'w2'])
  assert.deepEqual(model.agents.map((entry) => entry.workspace.name), ['w1', 'w2'])
  assert.deepEqual(model.workspaces.map((entry) => entry.index), [0, 1])
  assert.deepEqual(model.agents.map((entry) => entry.index), [0, 1])
  assert.equal(model.bots[0]!.name, 'a')
})

test('unreachable servers become one notice line', () => {
  assert.equal(unreachableText([]), null)
  assert.equal(unreachableText(['  ']), null)
  assert.equal(unreachableText(['dev-linux-a']), 'dev-linux-a 暂时连不上')
  assert.equal(unreachableText(['dev-linux-a', 'gpu-node-b']), 'dev-linux-a、gpu-node-b 暂时连不上')
})

test('only a remote bot carries a machine tag', () => {
  assert.equal(hostTag(bot('local', [])), null)
  assert.equal(hostTag(bot('remote', [], { host: { kind: 'remote', environment: 'dev-linux-a' } })), 'dev-linux-a')
})

test('a workspace dot follows its busiest agent', () => {
  assert.deepEqual(workspaceStatus([]), { tone: 'idle', label: '没有 agent' })
  assert.equal(workspaceStatus([agent({ state: 'idle' })]).tone, 'idle')
  assert.equal(workspaceStatus([agent({ state: 'done' })]).tone, 'done')
  assert.equal(workspaceStatus([agent({ state: 'blocked' })]).tone, 'blocked')
  assert.equal(workspaceStatus([agent({ state: 'working' }), agent()]).tone, 'working')
})

const handoff = (overrides: Partial<OrcaHandoff> = {}): OrcaHandoff => ({
  id: 'h1',
  threadId: 'alice',
  cardId: 'm1',
  cardTitle: 'refactor',
  target: { kind: 'bot', bot: 'demo-bot', host: { kind: 'local' } },
  ref: 'msg-1',
  state: 'working',
  autoSend: true,
  at: 0,
  updatedAt: 0,
  ...overrides
})

test('a handoff reads as one status line', () => {
  assert.deepEqual(handoffView(handoff()), { text: '已交给 bot demo-bot · 处理中', tone: 'working' })
  assert.deepEqual(handoffView(handoff({ state: 'sent' })), { text: '已交给 bot demo-bot · 已发送', tone: 'working' })
  assert.deepEqual(handoffView(handoff({ state: 'done' })), { text: '已交给 bot demo-bot · 已完成', tone: 'done' })
  assert.deepEqual(
    handoffView(handoff({ state: 'working', target: { kind: 'worker', workspace: 'id:repo::/example/workspaces/a', workspaceName: 'a', agent: 'claude' }, ref: 'ctx_123' })),
    { text: 'worker · ctx_123 · 处理中', tone: 'working' }
  )
  assert.deepEqual(handoffView(handoff({ state: 'failed', error: 'token 过期' })), { text: '失败：token 过期', tone: 'error' })
  assert.deepEqual(handoffView(handoff({ state: 'failed' })), { text: '失败：未知原因', tone: 'error' })
  assert.deepEqual(handoffView(handoff({ state: 'stalled' })), { text: '卡住了，可去 Orca 查看', tone: 'warn' })
})

test('a refused or failed API handoff names the cause, not a generic failure', () => {
  assert.deepEqual(
    handoffView(handoff({ state: 'failed', failureKind: 'policy', error: "API Error: safeguards flagged this message Details: '[cyber]'" })),
    { text: '目标模型拒绝处理', tone: 'error' }
  )
  assert.deepEqual(
    handoffView(handoff({ state: 'failed', failureKind: 'api', error: 'overloaded_error' })),
    { text: '接口错误', tone: 'error' }
  )
  // A plain failure keeps the error itself, and an old stored handoff has no failureKind.
  assert.deepEqual(handoffView(handoff({ state: 'failed', failureKind: 'other', error: 'token 过期' })), { text: '失败：token 过期', tone: 'error' })
  assert.deepEqual(handoffView(handoff({ state: 'failed', error: 'token 过期' })), { text: '失败：token 过期', tone: 'error' })
})

test('rowHost: a workspace keeps the machine it was listed from, then its bot’s', () => {
  const cloud = { kind: 'remote', environment: 'dev-linux-a' } as const
  const other = { kind: 'remote', environment: 'other' } as const
  assert.deepEqual(rowHost(workspace('plain')), { kind: 'local' })
  // An unclaimed remote workspace (no bot) still knows its own machine.
  assert.deepEqual(rowHost(workspace('robots', [], { host: cloud })), cloud)
  // The workspace's host wins over the owning bot's.
  assert.deepEqual(rowHost(workspace('robots', [], { host: cloud }), bot('b', [], { host: other })), cloud)
  assert.deepEqual(rowHost(workspace('robots'), bot('b', [], { host: cloud })), cloud)
})

test('one agent row selected at a time: same-type agents no longer share a key', () => {
  const model = buildTree(
    tree({
      bots: [
        bot('b', [
          project('p', [
            workspace('w', [
              agent({ handle: 'orca_session_id:s1', state: 'working' }),
              agent({ handle: 'orca_session_id:s2', state: 'idle' }),
              // No address at all: the place in the model still tells the two apart.
              agent({ state: 'idle' }),
              agent({ state: 'idle' })
            ])
          ])
        ])
      ]
    })
  )
  const keys = model.agents.map((entry) => entry.key)
  assert.equal(new Set(keys).size, keys.length, 'every agent has its own key')
  const target = {
    kind: 'agent' as const,
    id: model.agents[1]!.key,
    agent: 'claude',
    workspace: 'id:repo::/example/workspaces/w',
    workspaceName: 'w',
    host: { kind: 'local' as const }
  }
  assert.deepEqual(model.agents.filter((entry) => isSelectedAgent(target, entry)).map((entry) => entry.index), [1])
})

test('a same-name agent on another host never shares the selection', () => {
  const cloud = { kind: 'remote', environment: 'dev-linux-a' } as const
  const local = buildTree(
    tree({ unowned: [project('p', [workspace('w', [agent({ handle: 'orca_session_id:s1', state: 'working' })])], null)] })
  )
  const remote = buildTree(
    tree({ unowned: [project('p', [workspace('w', [agent({ handle: 'orca_session_id:s1', state: 'working' })], { host: cloud })], null)] })
  )
  assert.notEqual(local.agents[0]!.key, remote.agents[0]!.key)
  const target = {
    kind: 'agent' as const,
    id: remote.agents[0]!.key,
    agent: 'claude',
    workspace: 'id:repo::/example/workspaces/w',
    workspaceName: 'w',
    host: cloud
  }
  assert.equal(local.agents.filter((entry) => isSelectedAgent(target, entry)).length, 0)
  assert.equal(remote.agents.filter((entry) => isSelectedAgent(target, entry)).length, 1)
})

test('a bot’s chats fold under it, and a picked chat is the only selected row', () => {
  const chats = [
    { id: 'c1', title: 'Home', home: true },
    { id: 'c2', title: '接口联调', home: false }
  ]
  const holder = bot('b', [project('p', [workspace('w')])], { chats })
  const folded = buildTree(tree({ bots: [holder] }))
  assert.deepEqual(folded.rows.filter((row) => row.kind === 'chats').map((row) => row.open), [false])
  assert.equal(folded.rows.some((row) => row.kind === 'chat'), false)

  const open = buildTree(tree({ bots: [holder] }), { [chatListKey(holder)]: false })
  const chatRows = open.rows.filter((row) => row.kind === 'chat')
  assert.deepEqual(chatRows.map((row) => row.chat.id), ['c1', 'c2'])
  const picked = { kind: 'bot' as const, bot: 'b', host: { kind: 'local' as const }, chat: 'c2', chatTitle: '接口联调' }
  assert.equal(chatRows.filter((row) => isSelectedChat(picked, row.bot, row.chat)).length, 1)
  assert.equal(isSelectedBot(picked, holder), false, 'the bot row itself stays unselected')
  const plain = { kind: 'bot' as const, bot: 'b', host: { kind: 'local' as const } }
  assert.equal(isSelectedBot(plain, holder), true)
  assert.equal(chatRows.filter((row) => isSelectedChat(plain, row.bot, row.chat)).length, 0)
})
