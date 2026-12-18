// Composite HostAdapter: aggregates multiple host adapters (e.g. Orca, Claude Code,
// Codex, T3 Code) into a single unified tree, agent catalog, and handoff router.
import type {
  OrcaAgentNode,
  OrcaAgentsResult,
  OrcaBotNode,
  OrcaHandoff,
  OrcaHost,
  OrcaInstalledAgent,
  OrcaProjectNode,
  OrcaSettings,
  OrcaTree,
  OrcaWorkspaceNode
} from '../protocol'
import { codedError } from '../util'
import {
  normalizeHostHandoffInput,
  type HostAdapter,
  type HostAgentsQuery,
  type HostBotTriggerContext,
  type HostCapabilities,
  type HostHandoffAgentInput,
  type HostHandoffBotInput,
  type HostStartWorkerInput,
  type HostTerminalSendInput
} from './types'

const hostKey = (host: OrcaHost) => (host.kind === 'local' ? 'local' : `env:${host.environment}`)
const botKey = (host: OrcaHost, name: string) => `${hostKey(host)}|${name}`

function mergeAgents(existing: OrcaAgentNode[], incoming: OrcaAgentNode[]): OrcaAgentNode[] {
  const seen = new Set(existing.map(agent => agent.handle || `${agent.agent}:${agent.title ?? ''}:${agent.terminalId ?? ''}`))
  const merged = [...existing]
  for (const agent of incoming) {
    const key = agent.handle || `${agent.agent}:${agent.title ?? ''}:${agent.terminalId ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(agent)
  }
  return merged
}

function mergeWorkspaceLists(base: OrcaWorkspaceNode[], incoming: OrcaWorkspaceNode[]): OrcaWorkspaceNode[] {
  const byPathOrSelector = new Map<string, OrcaWorkspaceNode>()
  const result: OrcaWorkspaceNode[] = []
  const keyOf = (ws: OrcaWorkspaceNode) => `${hostKey(ws.host ?? { kind: 'local' })}|${ws.path || ws.selector}`
  for (const ws of base) {
    const copy: OrcaWorkspaceNode = { ...ws, agents: [...ws.agents] }
    byPathOrSelector.set(keyOf(copy), copy)
    result.push(copy)
  }
  for (const ws of incoming) {
    const key = keyOf(ws)
    const found = byPathOrSelector.get(key)
    if (found) {
      found.agents = mergeAgents(found.agents, ws.agents)
      if (!found.branch && ws.branch) found.branch = ws.branch
    } else {
      const copy: OrcaWorkspaceNode = { ...ws, agents: [...ws.agents] }
      byPathOrSelector.set(key, copy)
      result.push(copy)
    }
  }
  return result
}

function mergeProjects(target: OrcaProjectNode[], incoming: OrcaProjectNode[]): void {
  const byKey = new Map<string, OrcaProjectNode>()
  const keyOf = (project: OrcaProjectNode) => `${project.id ?? ''}|${project.name}`
  for (const project of target) byKey.set(keyOf(project), project)
  for (const project of incoming) {
    const key = keyOf(project)
    const found = byKey.get(key)
    if (found) {
      found.workspaces = mergeWorkspaceLists(found.workspaces, project.workspaces)
    } else {
      const copy: OrcaProjectNode = {
        id: project.id,
        name: project.name,
        workspaces: project.workspaces.map(ws => ({ ...ws, agents: [...ws.agents] }))
      }
      byKey.set(key, copy)
      target.push(copy)
    }
  }
}

export class CompositeAdapter implements HostAdapter {
  readonly id = 'composite'
  readonly kind = 'composite' as const
  readonly displayName = 'Multi-Host'

  private readonly adapters: HostAdapter[]
  private readonly log: (message: string) => void
  private readonly botOwners = new Map<string, HostAdapter>()
  private readonly handleOwners = new Map<string, HostAdapter>()
  private readonly workspaceOwners = new Map<string, HostAdapter>()
  private readonly agentOwners = new Map<string, HostAdapter>()

  constructor(adapters: HostAdapter[] = [], log: (message: string) => void = () => {}) {
    this.adapters = [...adapters]
    this.log = log
  }

  get capabilities(): HostCapabilities {
    return {
      bots: this.adapters.some(adapter => adapter.capabilities.bots),
      sessions: this.adapters.some(adapter => adapter.capabilities.sessions),
      newSession: this.adapters.some(adapter => adapter.capabilities.newSession),
      terminalTyping: this.adapters.some(adapter => adapter.capabilities.terminalTyping),
      settings: this.adapters.some(adapter => adapter.capabilities.settings),
      remoteHosts: this.adapters.some(adapter => adapter.capabilities.remoteHosts)
    }
  }

  list(): readonly HostAdapter[] {
    return this.adapters
  }

  add(adapter: HostAdapter): void {
    if (this.adapters.some(existing => existing.id === adapter.id)) return
    this.adapters.push(adapter)
  }

  remove(id: string): boolean {
    const index = this.adapters.findIndex(adapter => adapter.id === id)
    if (index < 0) return false
    const [removed] = this.adapters.splice(index, 1)
    removed?.stop()
    return true
  }

  start(): void {
    for (const adapter of this.adapters) {
      try {
        adapter.start()
      } catch (error) {
        this.log(`host adapter ${adapter.id} start failed: ${String(error)}`)
      }
    }
  }

  stop(): void {
    for (const adapter of this.adapters) {
      try {
        adapter.stop()
      } catch (error) {
        this.log(`host adapter ${adapter.id} stop failed: ${String(error)}`)
      }
    }
  }

  async isAvailable(): Promise<boolean> {
    if (!this.adapters.length) return false
    const checks = await Promise.all(this.adapters.map(adapter => adapter.isAvailable().catch(() => false)))
    return checks.some(Boolean)
  }

  async tree(refresh = false): Promise<OrcaTree> {
    if (!this.adapters.length) {
      return { bots: [], unowned: [], unreachable: [], at: Date.now() }
    }
    const settled = await Promise.allSettled(this.adapters.map(async adapter => ({ adapter, tree: await adapter.tree(refresh) })))
    const botsByKey = new Map<string, OrcaBotNode>()
    const unowned: OrcaProjectNode[] = []
    const unreachable = new Set<string>()
    let latestAt = 0
    let succeeded = 0
    let firstError: unknown

    for (const item of settled) {
      if (item.status === 'rejected') {
        firstError ??= item.reason
        this.log(`host adapter tree failed: ${String(item.reason)}`)
        continue
      }
      succeeded++
      const { adapter, tree } = item.value
      latestAt = Math.max(latestAt, tree.at || 0)
      for (const name of tree.unreachable) unreachable.add(name)

      for (const bot of tree.bots) {
        const key = botKey(bot.host, bot.name)
        const existing = botsByKey.get(key)
        if (!existing) {
          const copy: OrcaBotNode = {
            ...bot,
            projects: bot.projects.map(project => ({
              ...project,
              workspaces: project.workspaces.map(ws => ({ ...ws, agents: [...ws.agents] }))
            })),
            ...(bot.chats ? { chats: [...bot.chats] } : {})
          }
          botsByKey.set(key, copy)
          this.botOwners.set(key, adapter)
        } else {
          mergeProjects(existing.projects, bot.projects)
          if (!existing.chats?.length && bot.chats?.length) existing.chats = [...bot.chats]
        }
        this.indexProjects(adapter, bot.projects)
      }

      mergeProjects(unowned, tree.unowned)
      this.indexProjects(adapter, tree.unowned)
    }

    if (succeeded === 0 && this.adapters.length === 1 && firstError) {
      throw firstError
    }

    return {
      bots: [...botsByKey.values()],
      unowned,
      unreachable: [...unreachable],
      at: latestAt || Date.now()
    }
  }

  private indexProjects(adapter: HostAdapter, projects: OrcaProjectNode[]): void {
    for (const project of projects) {
      for (const ws of project.workspaces) {
        if (ws.selector && !this.workspaceOwners.has(ws.selector)) {
          this.workspaceOwners.set(ws.selector, adapter)
        }
        for (const agent of ws.agents) {
          if (agent.handle) this.handleOwners.set(agent.handle, adapter)
        }
      }
    }
  }

  async installedAgents(input: HostAgentsQuery = {}): Promise<OrcaAgentsResult> {
    const environment = input.environment?.trim() || 'local'
    const worktree = input.worktree?.trim()
    const target = { environment, ...(worktree ? { worktree } : {}) }
    if (!this.adapters.length) return { ...target, agents: [] }

    const settled = await Promise.allSettled(
      this.adapters.map(async adapter => ({ adapter, result: await adapter.installedAgents(input) }))
    )
    const agentsById = new Map<string, OrcaInstalledAgent>()
    const errors: string[] = []
    let stale = false

    for (const item of settled) {
      if (item.status === 'rejected') {
        errors.push(item.reason instanceof Error ? item.reason.message : String(item.reason))
        continue
      }
      const { adapter, result } = item.value
      if (result.stale) stale = true
      if (result.error) errors.push(result.error)
      for (const agent of result.agents) {
        const existing = agentsById.get(agent.id)
        if (!existing) {
          agentsById.set(agent.id, { ...agent })
          this.agentOwners.set(agent.id, adapter)
        } else if (agent.default && !existing.default) {
          existing.default = true
        }
      }
    }

    const agents = [...agentsById.values()]
    return {
      ...target,
      agents,
      ...(stale && agents.length ? { stale: true } : {}),
      ...(!agents.length && errors.length ? { error: errors[0] } : {})
    }
  }

  async canHandoff(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.adapters.length) return { ok: false, reason: '未检测到可用的本地 Agent 宿主' }
    const results = await Promise.all(
      this.adapters.map(adapter =>
        adapter.canHandoff().catch(error => ({ ok: false, reason: error instanceof Error ? error.message : String(error) }))
      )
    )
    if (results.some(item => item.ok)) return { ok: true }
    const reasons = results.map(item => item.reason).filter((r): r is string => !!r)
    return { ok: false, reason: reasons[0] || '当前没有可用的直接交接宿主' }
  }

  async handoffs(): Promise<OrcaHandoff[]> {
    const settled = await Promise.allSettled(this.adapters.map(adapter => adapter.handoffs()))
    const all: OrcaHandoff[] = []
    for (const item of settled) {
      if (item.status === 'fulfilled') all.push(...item.value)
    }
    return all.sort((left, right) => right.at - left.at)
  }

  private resolveBotAdapter(bot: string, host: OrcaHost): HostAdapter {
    const key = botKey(host, bot)
    const cached = this.botOwners.get(key)
    if (cached && this.adapters.includes(cached)) return cached
    const claimed = this.adapters.find(adapter => adapter.capabilities.bots && adapter.ownsBot?.(bot, host))
    if (claimed) return claimed
    const fallback = this.adapters.find(adapter => adapter.capabilities.bots)
    if (fallback) return fallback
    throw codedError('unavailable', `没有可路由 Bot「${bot}」的宿主适配器`)
  }

  private resolveAgentAdapter(input: HostHandoffAgentInput): HostAdapter {
    const byPredicate = this.adapters.find(adapter => adapter.capabilities.sessions && adapter.ownsHandle?.(input.handle))
    if (byPredicate) return byPredicate
    const cached = this.handleOwners.get(input.handle)
    if (cached && this.adapters.includes(cached)) return cached
    const byAgent = this.adapters.find(adapter => adapter.capabilities.sessions && adapter.ownsAgent?.(input.agent))
    if (byAgent) return byAgent
    const fallback = this.adapters.find(adapter => adapter.capabilities.sessions)
    if (fallback) return fallback
    throw codedError('unavailable', `没有可投递到会话 ${input.handle} 的宿主适配器`)
  }

  private resolveWorkerAdapter(input: HostStartWorkerInput): HostAdapter {
    const byAgent = this.adapters.find(adapter => adapter.capabilities.newSession && adapter.ownsAgent?.(input.agent))
    if (byAgent) return byAgent
    const byAgentCache = this.agentOwners.get(input.agent)
    if (byAgentCache && this.adapters.includes(byAgentCache) && byAgentCache.capabilities.newSession) return byAgentCache
    const byWorkspace = this.adapters.find(adapter => adapter.capabilities.newSession && adapter.ownsWorkspace?.(input.workspace))
    if (byWorkspace) return byWorkspace
    const cachedWorkspace = this.workspaceOwners.get(input.workspace)
    if (cachedWorkspace && this.adapters.includes(cachedWorkspace) && cachedWorkspace.capabilities.newSession) return cachedWorkspace
    const fallback = this.adapters.find(adapter => adapter.capabilities.newSession)
    if (fallback) return fallback
    throw codedError('unavailable', `没有可在工作区「${input.workspaceName}」启动 ${input.agent} 的宿主适配器`)
  }

  handoffBot(input: HostHandoffBotInput): Promise<OrcaHandoff> {
    const normalized = normalizeHostHandoffInput(input)
    return this.resolveBotAdapter(normalized.bot, normalized.host).handoffBot(normalized)
  }

  handoffAgent(input: HostHandoffAgentInput): Promise<OrcaHandoff> {
    const normalized = normalizeHostHandoffInput(input)
    return this.resolveAgentAdapter(normalized).handoffAgent(normalized)
  }

  startWorker(input: HostStartWorkerInput): Promise<OrcaHandoff> {
    const normalized = normalizeHostHandoffInput(input)
    return this.resolveWorkerAdapter(normalized).startWorker(normalized)
  }

  handleBotTrigger(trigger: HostBotTriggerContext): Promise<OrcaHandoff> {
    const adapter = this.resolveBotAdapter(trigger.botName, trigger.host)
    if (adapter.handleBotTrigger) return adapter.handleBotTrigger(trigger)
    return adapter.handoffBot({
      roomId: trigger.roomId,
      replyToMessageId: trigger.replyToMessageId,
      botTriggerId: trigger.botTriggerId,
      senderBotId: trigger.senderBotId,
      threadId: 'room:' + trigger.roomId,
      bot: trigger.botName,
      host: trigger.host,
      mode: 'process',
      autoSend: true,
      ...(trigger.cardId ? { cardId: trigger.cardId } : {}),
      card: { title: trigger.title, content: trigger.content, tags: [] }
    })
  }

  async sendToTerminal(input: HostTerminalSendInput): Promise<{ accepted: boolean }> {
    const adapter = this.adapters.find(item => item.capabilities.terminalTyping && item.sendToTerminal)
    if (!adapter?.sendToTerminal) return { accepted: false }
    return adapter.sendToTerminal(input)
  }

  noteStatus(terminalId?: string): void {
    for (const adapter of this.adapters) adapter.noteStatus?.(terminalId)
  }

  async settings(): Promise<OrcaSettings> {
    const adapter = this.adapters.find(item => item.capabilities.settings && item.settings)
    if (adapter?.settings) return adapter.settings()
    return {
      identity: null,
      workspaces: [],
      cli: { bin: 'orca', source: 'missing', found: false }
    }
  }

  async saveSettings(input: { workspace?: string; bin?: string }): Promise<{ ok: true }> {
    const adapter = this.adapters.find(item => item.capabilities.settings && item.saveSettings)
    if (adapter?.saveSettings) return adapter.saveSettings(input)
    return { ok: true }
  }

  async testCli(): Promise<{ ok: boolean; command: string; output: string }> {
    const adapter = this.adapters.find(item => item.capabilities.settings && item.testCli)
    if (adapter?.testCli) return adapter.testCli()
    return { ok: false, command: 'orca status --json', output: '当前运行在独立面板模式，未配置 Orca CLI' }
  }
}
