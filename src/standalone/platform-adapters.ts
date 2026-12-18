// Bridges ClaudeCodeAdapter, CodexAdapter, and T3CodeAdapter onto the universal
// HostAdapter contract so CompositeAdapter exposes all three platforms inside the
// standalone 4-Tab panel without modifying Orca's worker entry graph.
import {
  ClaudeCodeAdapter,
  type ClaudeAdapterOptions,
  type ClaudeDiscoveryResult
} from '../host/claude-code-adapter'
import {
  CodexAdapter,
  type CodexAdapterOptions,
  type CodexDiscoveryResult
} from '../host/codex-adapter'
import {
  T3CodeAdapter,
  type T3CodeAdapterOptions,
  type T3CodeTargetTree
} from '../host/t3code-adapter'
import {
  normalizeHostHandoffInput,
  type HostAdapter,
  type HostAdapterCallbacks,
  type HostAgentsQuery,
  type HostBotTriggerContext,
  type HostCapabilities,
  type HostHandoffAgentInput,
  type HostHandoffBotInput,
  type HostStartWorkerInput
} from '../host/types'
import type {
  OrcaAgentNode,
  OrcaAgentsResult,
  OrcaBotNode,
  OrcaHandoff,
  OrcaHost,
  OrcaProjectNode,
  OrcaTree,
  OrcaWorkspaceNode
} from '../protocol'
import { codedError } from '../util'

const LOCAL_HOST: OrcaHost = { kind: 'local' }

function newHandoffId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

function defaultCwdFromTree(tree: OrcaTree): string {
  for (const project of tree.unowned) {
    for (const ws of project.workspaces) {
      if (ws.path) return ws.path
    }
  }
  return process.cwd()
}

// ---------------------------------------------------------------------------
// Claude Code HostAdapter

export class ClaudeCodeHostAdapter implements HostAdapter {
  readonly id = 'claude-code'
  readonly kind = 'claude-code' as const
  readonly displayName = 'Claude Code'
  readonly capabilities: HostCapabilities = {
    bots: true,
    sessions: true,
    newSession: true,
    terminalTyping: false,
    settings: false,
    remoteHosts: false
  }

  private readonly adapter: ClaudeCodeAdapter
  private readonly callbacks: HostAdapterCallbacks
  private readonly handoffRecords: OrcaHandoff[] = []
  private readonly sessionCwd = new Map<string, string>()
  private lastTree: OrcaTree | null = null

  constructor(callbacks: HostAdapterCallbacks, options: ClaudeAdapterOptions = {}) {
    this.callbacks = callbacks
    this.adapter = new ClaudeCodeAdapter(options)
  }

  start(): void {}
  stop(): void {}

  async isAvailable(): Promise<boolean> {
    return this.adapter.detectCli(false).available
  }

  private mapDiscovery(discovery: ClaudeDiscoveryResult): OrcaTree {
    this.sessionCwd.clear()
    const unowned: OrcaProjectNode[] = discovery.projects.map(project => {
      const agents: OrcaAgentNode[] = project.sessions.map(session => {
        const handle = `claude:${session.sessionId}`
        this.sessionCwd.set(handle, session.cwd)
        return {
          agent: 'claude',
          state: 'idle',
          title: session.title || session.sessionId.slice(0, 8),
          terminalId: null,
          handle,
          worker: false
        }
      })
      const workspace: OrcaWorkspaceNode = {
        selector: `claude:${project.cwd}`,
        host: LOCAL_HOST,
        name: project.name,
        branch: project.gitBranch,
        path: project.cwd,
        kind: 'worktree',
        agents
      }
      return {
        id: `claude:${project.cwd}`,
        name: `${project.name} (Claude Code)`,
        workspaces: [workspace]
      }
    })

    const bots: OrcaBotNode[] = discovery.cli.available
      ? [{
          name: 'Claude Code',
          purpose: 'Local Claude Code CLI',
          agent: 'claude',
          host: LOCAL_HOST,
          self: false,
          projects: []
        }]
      : []

    const tree: OrcaTree = { bots, unowned, unreachable: [], at: Date.now() }
    this.lastTree = tree
    return tree
  }

  async tree(_refresh = false): Promise<OrcaTree> {
    const discovery = this.adapter.discoverTargets()
    return this.mapDiscovery(discovery)
  }

  async installedAgents(input: HostAgentsQuery = {}): Promise<OrcaAgentsResult> {
    const environment = input.environment?.trim() || 'local'
    const cli = this.adapter.detectCli(false)
    return {
      environment,
      ...(input.worktree ? { worktree: input.worktree } : {}),
      agents: cli.available ? [{ id: 'claude', name: 'Claude Code', default: true }] : []
    }
  }

  async canHandoff(): Promise<{ ok: boolean; reason?: string }> {
    const cli = this.adapter.detectCli(false)
    return cli.available ? { ok: true } : { ok: false, reason: cli.reason || '未检测到 claude CLI' }
  }

  async handoffs(): Promise<OrcaHandoff[]> {
    return [...this.handoffRecords].sort((a, b) => b.at - a.at)
  }

  private recordHandoff(handoff: OrcaHandoff): void {
    const idx = this.handoffRecords.findIndex(item => item.id === handoff.id)
    if (idx < 0) this.handoffRecords.unshift(handoff)
    else this.handoffRecords[idx] = handoff
    this.callbacks.onHandoffChanged?.(handoff)
  }

  async handoffAgent(rawInput: HostHandoffAgentInput): Promise<OrcaHandoff> {
    const input = normalizeHostHandoffInput(rawInput)
    const sessionId = input.handle.startsWith('claude:') ? input.handle.slice('claude:'.length) : input.handle
    const cwd =
      input.workspace?.replace(/^claude:/, '') ||
      this.sessionCwd.get(input.handle) ||
      (this.lastTree ? defaultCwdFromTree(this.lastTree) : process.cwd())
    const now = Date.now()
    const handoff: OrcaHandoff = {
      id: newHandoffId('cc'),
      mode: input.mode ?? 'process',
      threadId: input.threadId,
      ...(input.cardId ? { cardId: input.cardId } : {}),
      cardTitle: input.card.title,
      target: { kind: 'agent', handle: input.handle, workspaceName: input.workspaceName, agent: 'claude', host: LOCAL_HOST },
      ref: sessionId,
      state: 'working',
      autoSend: input.autoSend === true,
      at: now,
      updatedAt: now
    }
    this.recordHandoff(handoff)
    const result = await this.adapter.handoff({
      cardId: input.cardId || handoff.id,
      roomId: input.roomId,
      card: input.card,
      from: input.threadId,
      note: input.note,
      mode: handoff.mode === 'context' ? 'context' : 'process',
      cwd,
      sessionId,
      autoReply: handoff.autoSend
    })
    handoff.state = result.ok ? 'done' : 'failed'
    handoff.updatedAt = Date.now()
    if (result.output) handoff.result = result.output
    if (!result.ok && result.error) handoff.error = result.error
    this.recordHandoff(handoff)
    return handoff
  }

  async startWorker(rawInput: HostStartWorkerInput): Promise<OrcaHandoff> {
    const input = normalizeHostHandoffInput(rawInput)
    const cwd = input.workspace.replace(/^claude:/, '') || process.cwd()
    const now = Date.now()
    const handoff: OrcaHandoff = {
      id: newHandoffId('ccw'),
      mode: input.mode ?? 'process',
      threadId: input.threadId,
      ...(input.cardId ? { cardId: input.cardId } : {}),
      cardTitle: input.card.title,
      target: { kind: 'worker', workspace: input.workspace, workspaceName: input.workspaceName, agent: 'claude' },
      ref: cwd,
      state: 'working',
      autoSend: input.autoSend === true,
      at: now,
      updatedAt: now
    }
    this.recordHandoff(handoff)
    const result = await this.adapter.handoff({
      cardId: input.cardId || handoff.id,
      roomId: input.roomId,
      card: input.card,
      from: input.threadId,
      note: input.note,
      mode: handoff.mode === 'context' ? 'context' : 'process',
      cwd,
      autoReply: handoff.autoSend
    })
    handoff.state = result.ok ? 'done' : 'failed'
    handoff.updatedAt = Date.now()
    if (result.output) handoff.result = result.output
    if (!result.ok && result.error) handoff.error = result.error
    this.recordHandoff(handoff)
    return handoff
  }

  async handoffBot(rawInput: HostHandoffBotInput): Promise<OrcaHandoff> {
    const input = normalizeHostHandoffInput(rawInput)
    const cwd = this.lastTree ? defaultCwdFromTree(this.lastTree) : process.cwd()
    const now = Date.now()
    const handoff: OrcaHandoff = {
      id: newHandoffId('ccb'),
      mode: input.mode ?? 'process',
      ...(input.roomId ? { roomId: input.roomId, replyToMessageId: input.replyToMessageId, botTriggerId: input.botTriggerId, senderBotId: input.senderBotId } : {}),
      threadId: input.threadId,
      ...(input.cardId ? { cardId: input.cardId } : {}),
      cardTitle: input.card.title,
      target: { kind: 'bot', bot: input.bot, host: LOCAL_HOST },
      ref: input.bot,
      state: 'working',
      autoSend: input.autoSend === true,
      at: now,
      updatedAt: now
    }
    this.recordHandoff(handoff)
    const result = await this.adapter.handoff({
      cardId: input.cardId || handoff.id,
      roomId: input.roomId,
      card: input.card,
      from: input.threadId,
      note: input.note,
      mode: handoff.mode === 'context' ? 'context' : 'process',
      cwd,
      autoReply: handoff.autoSend
    })
    handoff.state = result.ok ? 'done' : 'failed'
    handoff.updatedAt = Date.now()
    if (result.output) handoff.result = result.output
    if (!result.ok && result.error) handoff.error = result.error
    this.recordHandoff(handoff)
    return handoff
  }

  async handleBotTrigger(trigger: HostBotTriggerContext): Promise<OrcaHandoff> {
    const cwd = this.lastTree ? defaultCwdFromTree(this.lastTree) : process.cwd()
    const now = Date.now()
    const handoff: OrcaHandoff = {
      id: newHandoffId('cct'),
      mode: 'process',
      roomId: trigger.roomId,
      replyToMessageId: trigger.replyToMessageId,
      botTriggerId: trigger.botTriggerId,
      senderBotId: trigger.senderBotId,
      threadId: `room:${trigger.roomId}`,
      ...(trigger.cardId ? { cardId: trigger.cardId } : {}),
      cardTitle: trigger.title,
      target: { kind: 'bot', bot: trigger.botName, host: LOCAL_HOST },
      ref: trigger.botTriggerId,
      state: 'working',
      autoSend: true,
      at: now,
      updatedAt: now
    }
    this.recordHandoff(handoff)
    const result = await this.adapter.runBotTrigger(
      { botId: trigger.senderBotId, botName: trigger.botName, cwd },
      {
        roomId: trigger.roomId,
        roomName: trigger.roomName,
        messageId: trigger.replyToMessageId,
        requestedBy: this.callbacks.me() || 'teammate',
        text: trigger.content,
        cardTitle: trigger.title
      }
    )
    handoff.state = result.ok ? 'done' : 'failed'
    handoff.updatedAt = Date.now()
    if (result.output) handoff.result = result.output
    if (!result.ok && result.error) handoff.error = result.error
    this.recordHandoff(handoff)
    const owner = this.callbacks.me()
    if (owner && this.callbacks.onDeliver) await this.callbacks.onDeliver(owner, handoff)
    return handoff
  }

  ownsHandle(handle: string): boolean { return handle.startsWith('claude:') }
  ownsWorkspace(selector: string): boolean { return selector.startsWith('claude:') }
  ownsBot(botName: string): boolean { return botName === 'Claude Code' }
  ownsAgent(agentId: string): boolean { return agentId === 'claude' || agentId === 'claude-code' }
}

// ---------------------------------------------------------------------------
// Codex HostAdapter

export class CodexHostAdapter implements HostAdapter {
  readonly id = 'codex'
  readonly kind = 'codex' as const
  readonly displayName = 'Codex'
  readonly capabilities: HostCapabilities = {
    bots: true,
    sessions: true,
    newSession: true,
    terminalTyping: false,
    settings: false,
    remoteHosts: false
  }

  private readonly adapter: CodexAdapter
  private readonly callbacks: HostAdapterCallbacks
  private readonly handoffRecords: OrcaHandoff[] = []
  private readonly sessionCwd = new Map<string, string>()
  private lastTree: OrcaTree | null = null

  constructor(callbacks: HostAdapterCallbacks, options: CodexAdapterOptions = {}) {
    this.callbacks = callbacks
    this.adapter = new CodexAdapter(options)
  }

  start(): void {}
  stop(): void {}

  async isAvailable(): Promise<boolean> {
    return (await this.adapter.resolveCli()).found
  }

  private mapDiscovery(discovery: CodexDiscoveryResult): OrcaTree {
    this.sessionCwd.clear()
    const unowned: OrcaProjectNode[] = discovery.workspaces.map(ws => {
      const agents: OrcaAgentNode[] = ws.sessions.map(session => {
        const handle = `codex:${session.id}`
        this.sessionCwd.set(handle, session.cwd)
        return {
          agent: 'codex',
          state: 'idle',
          title: session.title || session.id.slice(0, 8),
          terminalId: null,
          handle,
          worker: false
        }
      })
      const workspace: OrcaWorkspaceNode = {
        selector: `codex:${ws.cwd}`,
        host: LOCAL_HOST,
        name: ws.name,
        branch: ws.branch ?? null,
        path: ws.cwd,
        kind: 'worktree',
        agents
      }
      return {
        id: `codex:${ws.cwd}`,
        name: `${ws.name} (Codex)`,
        workspaces: [workspace]
      }
    })

    const bots: OrcaBotNode[] = discovery.available
      ? [{
          name: 'Codex',
          purpose: 'Local OpenAI Codex CLI',
          agent: 'codex',
          host: LOCAL_HOST,
          self: false,
          projects: []
        }]
      : []

    const tree: OrcaTree = { bots, unowned, unreachable: [], at: Date.now() }
    this.lastTree = tree
    return tree
  }

  async tree(refresh = false): Promise<OrcaTree> {
    const discovery = await this.adapter.discoverTargets(refresh)
    return this.mapDiscovery(discovery)
  }

  async installedAgents(input: HostAgentsQuery = {}): Promise<OrcaAgentsResult> {
    const environment = input.environment?.trim() || 'local'
    const cli = await this.adapter.resolveCli(input.force === true)
    return {
      environment,
      ...(input.worktree ? { worktree: input.worktree } : {}),
      agents: cli.found ? [{ id: 'codex', name: 'Codex' }] : []
    }
  }

  async canHandoff(): Promise<{ ok: boolean; reason?: string }> {
    const cli = await this.adapter.resolveCli()
    return cli.found ? { ok: true } : { ok: false, reason: cli.reason || '未检测到 codex CLI' }
  }

  async handoffs(): Promise<OrcaHandoff[]> {
    return [...this.handoffRecords].sort((a, b) => b.at - a.at)
  }

  private recordHandoff(handoff: OrcaHandoff): void {
    const idx = this.handoffRecords.findIndex(item => item.id === handoff.id)
    if (idx < 0) this.handoffRecords.unshift(handoff)
    else this.handoffRecords[idx] = handoff
    this.callbacks.onHandoffChanged?.(handoff)
  }

  async handoffAgent(rawInput: HostHandoffAgentInput): Promise<OrcaHandoff> {
    const input = normalizeHostHandoffInput(rawInput)
    const sessionId = input.handle.startsWith('codex:') ? input.handle.slice('codex:'.length) : input.handle
    const cwd =
      input.workspace?.replace(/^codex:/, '') ||
      this.sessionCwd.get(input.handle) ||
      (this.lastTree ? defaultCwdFromTree(this.lastTree) : process.cwd())
    const now = Date.now()
    const handoff: OrcaHandoff = {
      id: newHandoffId('cx'),
      mode: input.mode ?? 'process',
      threadId: input.threadId,
      ...(input.cardId ? { cardId: input.cardId } : {}),
      cardTitle: input.card.title,
      target: { kind: 'agent', handle: input.handle, workspaceName: input.workspaceName, agent: 'codex', host: LOCAL_HOST },
      ref: sessionId,
      state: 'working',
      autoSend: input.autoSend === true,
      at: now,
      updatedAt: now
    }
    this.recordHandoff(handoff)
    const result = await this.adapter.handoff({
      card: { id: input.cardId, roomId: input.roomId, title: input.card.title, content: input.card.content, tags: input.card.tags, from: input.threadId },
      mode: 'existing',
      sessionId,
      cwd,
      note: input.note,
      autoReply: handoff.autoSend,
      contextOnly: handoff.mode === 'context'
    })
    handoff.state = result.ok ? 'done' : 'failed'
    handoff.updatedAt = Date.now()
    if (result.finalMessage) handoff.result = result.finalMessage
    this.recordHandoff(handoff)
    return handoff
  }

  async startWorker(rawInput: HostStartWorkerInput): Promise<OrcaHandoff> {
    const input = normalizeHostHandoffInput(rawInput)
    const cwd = input.workspace.replace(/^codex:/, '') || process.cwd()
    const now = Date.now()
    const handoff: OrcaHandoff = {
      id: newHandoffId('cxw'),
      mode: input.mode ?? 'process',
      threadId: input.threadId,
      ...(input.cardId ? { cardId: input.cardId } : {}),
      cardTitle: input.card.title,
      target: { kind: 'worker', workspace: input.workspace, workspaceName: input.workspaceName, agent: 'codex' },
      ref: cwd,
      state: 'working',
      autoSend: input.autoSend === true,
      at: now,
      updatedAt: now
    }
    this.recordHandoff(handoff)
    const result = await this.adapter.handoff({
      card: { id: input.cardId, roomId: input.roomId, title: input.card.title, content: input.card.content, tags: input.card.tags, from: input.threadId },
      mode: 'new-exec',
      cwd,
      note: input.note,
      autoReply: handoff.autoSend,
      contextOnly: handoff.mode === 'context'
    })
    handoff.state = result.ok ? 'done' : 'failed'
    handoff.updatedAt = Date.now()
    if (result.finalMessage) handoff.result = result.finalMessage
    this.recordHandoff(handoff)
    return handoff
  }

  async handoffBot(rawInput: HostHandoffBotInput): Promise<OrcaHandoff> {
    const input = normalizeHostHandoffInput(rawInput)
    const cwd = this.lastTree ? defaultCwdFromTree(this.lastTree) : process.cwd()
    const now = Date.now()
    const handoff: OrcaHandoff = {
      id: newHandoffId('cxb'),
      mode: input.mode ?? 'process',
      ...(input.roomId ? { roomId: input.roomId, replyToMessageId: input.replyToMessageId, botTriggerId: input.botTriggerId, senderBotId: input.senderBotId } : {}),
      threadId: input.threadId,
      ...(input.cardId ? { cardId: input.cardId } : {}),
      cardTitle: input.card.title,
      target: { kind: 'bot', bot: input.bot, host: LOCAL_HOST },
      ref: input.bot,
      state: 'working',
      autoSend: input.autoSend === true,
      at: now,
      updatedAt: now
    }
    this.recordHandoff(handoff)
    const result = await this.adapter.handoff({
      card: { id: input.cardId, roomId: input.roomId, title: input.card.title, content: input.card.content, tags: input.card.tags, from: input.threadId },
      mode: 'new-exec',
      cwd,
      note: input.note,
      autoReply: handoff.autoSend,
      contextOnly: handoff.mode === 'context'
    })
    handoff.state = result.ok ? 'done' : 'failed'
    handoff.updatedAt = Date.now()
    if (result.finalMessage) handoff.result = result.finalMessage
    this.recordHandoff(handoff)
    return handoff
  }

  async handleBotTrigger(trigger: HostBotTriggerContext): Promise<OrcaHandoff> {
    const cwd = this.lastTree ? defaultCwdFromTree(this.lastTree) : process.cwd()
    const now = Date.now()
    const handoff: OrcaHandoff = {
      id: newHandoffId('cxt'),
      mode: 'process',
      roomId: trigger.roomId,
      replyToMessageId: trigger.replyToMessageId,
      botTriggerId: trigger.botTriggerId,
      senderBotId: trigger.senderBotId,
      threadId: `room:${trigger.roomId}`,
      ...(trigger.cardId ? { cardId: trigger.cardId } : {}),
      cardTitle: trigger.title,
      target: { kind: 'bot', bot: trigger.botName, host: LOCAL_HOST },
      ref: trigger.botTriggerId,
      state: 'working',
      autoSend: true,
      at: now,
      updatedAt: now
    }
    this.recordHandoff(handoff)
    const result = await this.adapter.runBotTrigger({
      triggerId: trigger.botTriggerId,
      roomId: trigger.roomId,
      roomName: trigger.roomName,
      botName: trigger.botName,
      cwd,
      message: { id: trigger.replyToMessageId, from: this.callbacks.me() || 'teammate', at: now, text: trigger.content }
    })
    handoff.state = result.ok ? 'done' : 'failed'
    handoff.updatedAt = Date.now()
    if (result.replyText) handoff.result = result.replyText
    this.recordHandoff(handoff)
    const owner = this.callbacks.me()
    if (owner && this.callbacks.onDeliver) await this.callbacks.onDeliver(owner, handoff)
    return handoff
  }

  ownsHandle(handle: string): boolean { return handle.startsWith('codex:') }
  ownsWorkspace(selector: string): boolean { return selector.startsWith('codex:') }
  ownsBot(botName: string): boolean { return botName === 'Codex' }
  ownsAgent(agentId: string): boolean { return agentId === 'codex' }
}

// ---------------------------------------------------------------------------
// T3 Code HostAdapter

export class T3CodeHostAdapter implements HostAdapter {
  readonly id = 't3code'
  readonly kind = 't3code' as const
  readonly displayName = 'T3 Code'
  readonly capabilities: HostCapabilities = {
    bots: true,
    sessions: true,
    newSession: true,
    terminalTyping: false,
    settings: false,
    remoteHosts: false
  }

  private readonly adapter: T3CodeAdapter
  private readonly callbacks: HostAdapterCallbacks
  private readonly handoffRecords: OrcaHandoff[] = []
  private lastDiscovery: T3CodeTargetTree | null = null

  constructor(callbacks: HostAdapterCallbacks, options: T3CodeAdapterOptions = {}) {
    this.callbacks = callbacks
    this.adapter = new T3CodeAdapter(options)
  }

  start(): void {}
  stop(): void { this.adapter.resetAuth() }

  async isAvailable(): Promise<boolean> {
    const discovered = await this.adapter.discoverTargets().catch(() => null)
    return Boolean(discovered?.available)
  }

  private mapDiscovery(discovered: T3CodeTargetTree): OrcaTree {
    this.lastDiscovery = discovered
    if (!discovered.available) {
      return { bots: [], unowned: [], unreachable: [], at: discovered.at || Date.now() }
    }
    const unowned: OrcaProjectNode[] = discovered.projects.map(project => {
      const workspaces: OrcaWorkspaceNode[] = project.worktrees.map(wt => ({
        selector: `t3code:${project.id}:${wt.path}`,
        host: LOCAL_HOST,
        name: wt.name,
        branch: wt.branch,
        path: wt.path,
        kind: wt.kind === 'worktree' ? 'worktree' : 'folder',
        agents: wt.threads.map(thread => ({
          agent: thread.driver || 't3code',
          state: thread.busy ? 'working' : 'idle',
          title: thread.title,
          terminalId: null,
          handle: `t3code:${project.id}:${thread.id}`,
          worker: false
        }))
      }))
      return {
        id: `t3code:${project.id}`,
        name: `${project.title} (T3 Code)`,
        workspaces
      }
    })

    const bots: OrcaBotNode[] = discovered.projects.length
      ? [{
          name: 'T3 Code',
          purpose: 'Local T3 Code server',
          agent: discovered.providers[0]?.driver || 'codex',
          host: LOCAL_HOST,
          self: false,
          projects: []
        }]
      : []

    return { bots, unowned, unreachable: [], at: discovered.at || Date.now() }
  }

  async tree(_refresh = false): Promise<OrcaTree> {
    const discovered = await this.adapter.discoverTargets()
    return this.mapDiscovery(discovered)
  }

  async installedAgents(input: HostAgentsQuery = {}): Promise<OrcaAgentsResult> {
    const environment = input.environment?.trim() || 'local'
    const discovered = this.lastDiscovery && !input.force ? this.lastDiscovery : await this.adapter.discoverTargets()
    this.lastDiscovery = discovered
    return {
      environment,
      ...(input.worktree ? { worktree: input.worktree } : {}),
      agents: discovered.available
        ? discovered.providers.map(p => ({ id: `t3code:${p.instanceId}`, name: `T3 Code · ${p.label}` }))
        : []
    }
  }

  async canHandoff(): Promise<{ ok: boolean; reason?: string }> {
    const discovered = await this.adapter.discoverTargets()
    this.lastDiscovery = discovered
    return discovered.available
      ? { ok: true }
      : { ok: false, reason: discovered.authHint || discovered.error || '未检测到运行中的 T3 Code 本地服务' }
  }

  async handoffs(): Promise<OrcaHandoff[]> {
    return [...this.handoffRecords].sort((a, b) => b.at - a.at)
  }

  private recordHandoff(handoff: OrcaHandoff): void {
    const idx = this.handoffRecords.findIndex(item => item.id === handoff.id)
    if (idx < 0) this.handoffRecords.unshift(handoff)
    else this.handoffRecords[idx] = handoff
    this.callbacks.onHandoffChanged?.(handoff)
  }

  async handoffAgent(rawInput: HostHandoffAgentInput): Promise<OrcaHandoff> {
    const input = normalizeHostHandoffInput(rawInput)
    const parts = input.handle.split(':')
    const projectId = parts[1]
    const threadId = parts.slice(2).join(':')
    if (!threadId) throw codedError('invalid_params', '无效的 T3 Code 线程标识')
    const now = Date.now()
    const handoff: OrcaHandoff = {
      id: newHandoffId('t3'),
      mode: input.mode ?? 'process',
      threadId: input.threadId,
      ...(input.cardId ? { cardId: input.cardId } : {}),
      cardTitle: input.card.title,
      target: { kind: 'agent', handle: input.handle, workspaceName: input.workspaceName, agent: input.agent, host: LOCAL_HOST },
      ref: threadId,
      state: 'working',
      autoSend: input.autoSend === true,
      at: now,
      updatedAt: now
    }
    this.recordHandoff(handoff)
    const result = await this.adapter.handoff({
      target: { kind: 'existing_thread', threadId, ...(projectId ? { projectId } : {}) },
      card: input.card,
      cardId: input.cardId,
      peer: input.threadId,
      note: input.note,
      mode: handoff.mode,
      autoReply: handoff.autoSend,
      kbSource: input.kbSource,
      replyToPeer: input.replyToPeer
    })
    handoff.state = result.error ? 'failed' : 'done'
    handoff.updatedAt = Date.now()
    if (result.replyText) handoff.result = result.replyText
    if (result.error) handoff.error = result.error
    this.recordHandoff(handoff)
    return handoff
  }

  async startWorker(rawInput: HostStartWorkerInput): Promise<OrcaHandoff> {
    const input = normalizeHostHandoffInput(rawInput)
    const parts = input.workspace.split(':')
    const projectId = parts[1] || this.lastDiscovery?.projects[0]?.id
    const worktreePath = parts.slice(2).join(':') || undefined
    if (!projectId) throw codedError('invalid_params', '未找到可用的 T3 Code 项目')
    const providerInstanceId = input.agent.startsWith('t3code:') ? input.agent.slice('t3code:'.length) : undefined
    const now = Date.now()
    const handoff: OrcaHandoff = {
      id: newHandoffId('t3w'),
      mode: input.mode ?? 'process',
      threadId: input.threadId,
      ...(input.cardId ? { cardId: input.cardId } : {}),
      cardTitle: input.card.title,
      target: { kind: 'worker', workspace: input.workspace, workspaceName: input.workspaceName, agent: input.agent },
      ref: projectId,
      state: 'working',
      autoSend: input.autoSend === true,
      at: now,
      updatedAt: now
    }
    this.recordHandoff(handoff)
    const result = await this.adapter.handoff({
      target: {
        kind: 'new_thread',
        projectId,
        title: input.card.title,
        ...(worktreePath ? { worktreePath } : {}),
        ...(providerInstanceId ? { providerInstanceId } : {})
      },
      card: input.card,
      cardId: input.cardId,
      peer: input.threadId,
      note: input.note,
      mode: handoff.mode,
      autoReply: handoff.autoSend,
      kbSource: input.kbSource,
      replyToPeer: input.replyToPeer
    })
    handoff.state = result.error ? 'failed' : 'done'
    handoff.updatedAt = Date.now()
    if (result.replyText) handoff.result = result.replyText
    if (result.error) handoff.error = result.error
    this.recordHandoff(handoff)
    return handoff
  }

  async handoffBot(rawInput: HostHandoffBotInput): Promise<OrcaHandoff> {
    const input = normalizeHostHandoffInput(rawInput)
    const projectId = this.lastDiscovery?.projects[0]?.id
    if (!projectId) throw codedError('unavailable', '未检测到运行中的 T3 Code 项目')
    return this.startWorker({
      ...input,
      workspace: `t3code:${projectId}:`,
      workspaceName: this.lastDiscovery?.projects[0]?.title || 'T3 Code',
      agent: this.lastDiscovery?.providers[0] ? `t3code:${this.lastDiscovery.providers[0].instanceId}` : 't3code'
    })
  }

  async handleBotTrigger(trigger: HostBotTriggerContext): Promise<OrcaHandoff> {
    const discovered = this.lastDiscovery ?? (await this.adapter.discoverTargets())
    this.lastDiscovery = discovered
    const projectId = discovered.projects[0]?.id
    if (!projectId) throw codedError('unavailable', '未检测到运行中的 T3 Code 项目')
    const now = Date.now()
    const handoff: OrcaHandoff = {
      id: newHandoffId('t3t'),
      mode: 'process',
      roomId: trigger.roomId,
      replyToMessageId: trigger.replyToMessageId,
      botTriggerId: trigger.botTriggerId,
      senderBotId: trigger.senderBotId,
      threadId: `room:${trigger.roomId}`,
      ...(trigger.cardId ? { cardId: trigger.cardId } : {}),
      cardTitle: trigger.title,
      target: { kind: 'bot', bot: trigger.botName, host: LOCAL_HOST },
      ref: trigger.botTriggerId,
      state: 'working',
      autoSend: true,
      at: now,
      updatedAt: now
    }
    this.recordHandoff(handoff)
    const result = await this.adapter.runBotTrigger({
      roomId: trigger.roomId,
      roomName: trigger.roomName,
      bot: { botId: trigger.senderBotId, botName: trigger.botName, projectId },
      triggerMessage: { id: trigger.replyToMessageId, from: this.callbacks.me() || 'teammate', type: 'text', text: trigger.content, at: now },
      postRoomReply: () => {}
    })
    handoff.state = result.error ? 'failed' : 'done'
    handoff.updatedAt = Date.now()
    if (result.replyText) handoff.result = result.replyText
    if (result.error) handoff.error = result.error
    this.recordHandoff(handoff)
    const owner = this.callbacks.me()
    if (owner && this.callbacks.onDeliver) await this.callbacks.onDeliver(owner, handoff)
    return handoff
  }

  ownsHandle(handle: string): boolean { return handle.startsWith('t3code:') }
  ownsWorkspace(selector: string): boolean { return selector.startsWith('t3code:') }
  ownsBot(botName: string): boolean { return botName === 'T3 Code' }
  ownsAgent(agentId: string): boolean { return agentId.startsWith('t3code:') }
}

/** Instantiates all three local platform adapters for the standalone daemon's CompositeAdapter. */
export function createDefaultPlatformAdapters(callbacks: HostAdapterCallbacks): HostAdapter[] {
  return [
    new ClaudeCodeHostAdapter(callbacks),
    new CodexHostAdapter(callbacks),
    new T3CodeHostAdapter(callbacks)
  ]
}
