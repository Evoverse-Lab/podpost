import { t } from './i18n'
// The Orca hierarchy the panel shows, flattened into rows: bot → project → workspace →
// agent. Pure data, no DOM, so the Node test runner can pin the order and the rules.
import type { OrcaAgentNode, OrcaBotChat, OrcaBotNode, OrcaHandoff, OrcaHost, OrcaProjectNode, OrcaTree, OrcaWorkspaceNode } from '../protocol'
import { failureLabel } from '../handoff-failure'
import type { AssignTarget } from './state'

/** An agent is still running (so its project opens by itself) in these states. */
const ACTIVE_AGENT_STATES = new Set(['working', 'blocked', 'waiting'])

export type ProjectEntry = {
  /** Stable across refreshes: bot name plus project id/name. */
  key: string
  project: OrcaProjectNode
  /** Null for the 未归属 bot 的工作区 group. */
  bot: OrcaBotNode | null
}

export type WorkspaceEntry = {
  workspace: OrcaWorkspaceNode
  project: OrcaProjectNode
  bot: OrcaBotNode | null
  /** Index into `TreeModel.workspaces`, used by `workspace:<n>` drop targets. */
  index: number
}

export type AgentEntry = {
  agent: OrcaAgentNode
  workspace: OrcaWorkspaceNode
  project: OrcaProjectNode
  bot: OrcaBotNode | null
  /** Index into `TreeModel.agents`, used by `agent:<n>` drop targets. */
  index: number
  /** Stable selection identity: host plus the agent's own address, so two same-type
   *  agents in one workspace never share a highlight. */
  key: string
}

export type ChatEntry = {
  bot: OrcaBotNode
  chat: OrcaBotChat
}

export type TreeRow =
  | { kind: 'bot'; bot: OrcaBotNode; index: number }
  /** The bot's children wrapper: its existing chats, then its projects. */
  | { kind: 'chats'; bot: OrcaBotNode; key: string; open: boolean; depth: number }
  | { kind: 'chat'; bot: OrcaBotNode; chat: OrcaBotChat; depth: number }
  | { kind: 'project'; entry: ProjectEntry; name: string; open: boolean; depth: number }
  | { kind: 'workspace'; entry: WorkspaceEntry; depth: number }
  | { kind: 'agent'; entry: AgentEntry; depth: number }
  /** The 未归属 bot 的工作区 separator, shown after every bot. */
  | { kind: 'group'; text: string }

export type TreeModel = {
  rows: TreeRow[]
  /** Bots in display order; `bot:<n>` points here. */
  bots: OrcaBotNode[]
  workspaces: WorkspaceEntry[]
  agents: AgentEntry[]
  projects: ProjectEntry[]
  /** Every existing bot chat, in display order. */
  chats: ChatEntry[]
}

const byName = (left: OrcaBotNode, right: OrcaBotNode): number =>
  (right.self ? 1 : 0) - (left.self ? 1 : 0) || left.name.localeCompare(right.name)

/** The bot this plugin runs under first, then the rest by name. */
export function orderBots(bots: OrcaBotNode[]): OrcaBotNode[] {
  return [...bots].sort(byName)
}

/** A project's fold key: stable across a tree refresh and unique per bot. */
export function projectKey(bot: OrcaBotNode | null, project: OrcaProjectNode): string {
  return `${bot?.name ?? ''}|${project.id ?? ''}|${project.name}`
}

/** A project shows unfolded by default while one of its agents is still running. */
export function projectOpen(project: OrcaProjectNode, collapsed: Record<string, boolean>, key = projectKey(null, project)): boolean {
  const explicit = collapsed[key]
  if (explicit !== undefined) return !explicit
  return project.workspaces.some((workspace) => workspace.agents.some((agent) => ACTIVE_AGENT_STATES.has(agent.state)))
}

function projectName(project: OrcaProjectNode): string {
  return project.name.trim() || t('未归属')
}

/** The machine key selection identities use: two same-name agents on different hosts
 *  must never share one. */
export function hostKey(host: OrcaHost): string {
  return host.kind === 'local' ? 'local' : `env:${host.environment}`
}

/** Where a bot's chat list folds: host plus bot name, so two same-name bots stay apart. */
export function chatListKey(bot: OrcaBotNode): string {
  return `chats:${hostKey(bot.host)}|${bot.name}`
}

/** A bot's chats start folded: the workspaces are the common target, the chat list is the
 *  explicit one. */
export function chatListOpen(collapsed: Record<string, boolean>, key: string): boolean {
  const explicit = collapsed[key]
  return explicit === undefined ? false : !explicit
}

/** An agent's stable selection identity: its host plus its Orca address. Only an agent
 *  with neither a handle nor a terminal id falls back to its place in the model, so two
 *  same-type agents in one workspace still select one row at a time. */
export function agentKey(agent: OrcaAgentNode, workspace: OrcaWorkspaceNode, bot: OrcaBotNode | null, index: number): string {
  const address = agent.handle || agent.terminalId
  return `${hostKey(rowHost(workspace, bot))}|${address || `${workspace.selector}|${agent.agent}|#${index}`}`
}

/** Flattens the tree into the rows the panel draws, plus the lookup lists drop
 *  targets use. Collapsed projects contribute only their own row. */
export function buildTree(tree: OrcaTree, collapsed: Record<string, boolean> = {}, expandAll = false): TreeModel {
  const bots = orderBots(tree.bots)
  const workspaces: WorkspaceEntry[] = []
  const agents: AgentEntry[] = []
  const projects: ProjectEntry[] = []
  const chats: ChatEntry[] = []
  const rows: TreeRow[] = []

  const pushProject = (project: OrcaProjectNode, bot: OrcaBotNode | null, depth: number): void => {
    const key = projectKey(bot, project)
    const entry: ProjectEntry = { key, project, bot }
    projects.push(entry)
    const open = expandAll || projectOpen(project, collapsed, key)
    rows.push({ kind: 'project', entry, name: projectName(project), open, depth })
    if (!open) return
    for (const workspace of project.workspaces) {
      const workspaceEntry: WorkspaceEntry = { workspace, project, bot, index: workspaces.length }
      workspaces.push(workspaceEntry)
      rows.push({ kind: 'workspace', entry: workspaceEntry, depth: depth + 1 })
      for (const agent of workspace.agents) {
        const agentEntry: AgentEntry = {
          agent,
          workspace,
          project,
          bot,
          index: agents.length,
          key: agentKey(agent, workspace, bot, agents.length)
        }
        agents.push(agentEntry)
        rows.push({ kind: 'agent', entry: agentEntry, depth: depth + 2 })
      }
    }
  }

  bots.forEach((bot, index) => {
    rows.push({ kind: 'bot', bot, index })
    const botChats = bot.chats ?? []
    if (botChats.length) {
      const key = chatListKey(bot)
      const open = chatListOpen(collapsed, key)
      rows.push({ kind: 'chats', bot, key, open, depth: 1 })
      if (open) {
        for (const chat of botChats) {
          chats.push({ bot, chat })
          rows.push({ kind: 'chat', bot, chat, depth: 2 })
        }
      }
    }
    for (const project of bot.projects) pushProject(project, bot, 1)
  })
  if (tree.unowned.length) {
    rows.push({ kind: 'group', text: t('未归属 bot 的工作区') })
    for (const project of tree.unowned) pushProject(project, null, 1)
  }
  return { rows, bots, workspaces, agents, projects, chats }
}

/** The line above the tree when a paired server did not answer. */
export function unreachableText(names: string[]): string | null {
  const clean = names.map((name) => name.trim()).filter(Boolean)
  return clean.length ? t("{0} 暂时连不上", clean.join('、')) : null
}

/** The machine a row is reachable on: the host the workspace was listed from, then the bot
 *  that owns it. A remote workspace no bot claimed still belongs to its own environment, so
 *  it never degrades to this machine. */
export function rowHost(workspace: OrcaWorkspaceNode, bot: OrcaBotNode | null = null): OrcaHost {
  return workspace.host ?? bot?.host ?? { kind: 'local' }
}

/** The machine tag beside a remote bot's name; null for a local bot. */
export function hostTag(bot: OrcaBotNode): string | null {
  return bot.host.kind === 'remote' ? bot.host.environment : null
}

const sameHost = (left: OrcaHost, right: OrcaHost): boolean =>
  left.kind === right.kind && (left.kind === 'local' || right.kind === 'local' || left.environment === right.environment)

/** The bot row is selected only when no particular chat was picked. */
export function isSelectedBot(target: AssignTarget | undefined, bot: OrcaBotNode): boolean {
  return target?.kind === 'bot' && !target.chat && target.bot === bot.name && sameHost(target.host, bot.host)
}

/** One chat row is selected, never the bot row beside it. */
export function isSelectedChat(target: AssignTarget | undefined, bot: OrcaBotNode, chat: OrcaBotChat): boolean {
  return target?.kind === 'bot' && target.chat === chat.id && target.bot === bot.name && sameHost(target.host, bot.host)
}

/** One agent row is selected by its stable key, never its same-type neighbours. */
export function isSelectedAgent(target: AssignTarget | undefined, entry: AgentEntry): boolean {
  return target?.kind === 'agent' && target.id === entry.key
}

/** A workspace's dot: the busiest agent under it decides its colour. */
export function workspaceStatus(agents: OrcaAgentNode[]): { tone: 'working' | 'blocked' | 'done' | 'idle'; label: string } {
  if (!agents.length) return { tone: 'idle', label: t('没有 agent') }
  const running = agents.filter((agent) => ACTIVE_AGENT_STATES.has(agent.state)).length
  if (agents.some((agent) => agent.state === 'working')) {
    return { tone: 'working', label: t("{0} 个 agent，{1} 个在跑", agents.length, running) }
  }
  if (agents.some((agent) => agent.state === 'blocked' || agent.state === 'waiting')) {
    return { tone: 'blocked', label: t("{0} 个 agent，有需要协助的", agents.length) }
  }
  if (agents.some((agent) => agent.state === 'done')) return { tone: 'done', label: t("{0} 个 agent，已结束", agents.length) }
  return { tone: 'idle', label: t("{0} 个 agent，空闲", agents.length) }
}

export type HandoffTone = 'working' | 'done' | 'error' | 'warn'

const HANDOFF_STATE_TEXT: Record<string, string> = {
  sent: '已发送',
  working: '处理中',
  done: '已完成'
}

/** The one-line status bar under a handed-off card. */
export function handoffView(handoff: OrcaHandoff): { text: string; tone: HandoffTone } {
  if (handoff.mode === 'context' && handoff.state === 'done') {
    const name = handoff.target.kind === 'bot' ? handoff.target.bot : handoff.target.agent
    return { text: t("已作为上下文交给 {0}", name), tone: 'done' }
  }
  if (handoff.state === 'failed') {
    const label = t(failureLabel(handoff.failureKind))
    if (label) return { text: label, tone: 'error' }
    return { text: t("失败：{0}", handoff.error?.trim() || t('未知原因')), tone: 'error' }
  }
  if (handoff.state === 'stalled') return { text: t('卡住了，可去 Orca 查看'), tone: 'warn' }
  const state = t(HANDOFF_STATE_TEXT[handoff.state] ?? handoff.state)
  if (handoff.target.kind === 'bot') {
    return { text: t("已交给 bot {0} · {1}", handoff.target.bot, state), tone: handoff.state === 'done' ? 'done' : 'working' }
  }
  return { text: `worker · ${handoff.ref} · ${state}`, tone: handoff.state === 'done' ? 'done' : 'working' }
}
