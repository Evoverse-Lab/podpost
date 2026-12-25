// Multi-host adapter contract for Podpost v0.5.0+.
// Allows the same 4-Tab panel ("Ask Agent" drawer + "Contacts -> My Bots") and
// room @Bot router to work seamlessly across Orca, Claude Code, Codex, T3 Code,
// and composite multi-host setups without rewriting UI components.
import type {
  CardHandoffInput,
  HandoffMode,
  OrcaAgentNode,
  OrcaAgentsResult,
  OrcaBotChat,
  OrcaBotNode,
  OrcaHandoff,
  OrcaHost,
  OrcaInstalledAgent,
  OrcaProjectNode,
  OrcaSettings,
  OrcaTree,
  OrcaWorkspaceNode,
  PublicTarget
} from '../protocol'

export type HostKind = 'orca' | 'claude-code' | 'codex' | 't3code' | 'local' | 'composite' | (string & {})

/** Execution modes supported by host adapters.
 *  - `process` / `continue`: ask the agent to act on the card/document and return a result.
 *  - `context` / `context_only`: inject as background context only, mark handled immediately. */
export type HostExecutionMode = HandoffMode | 'continue' | 'context_only'

export function normalizeHandoffMode(mode?: HostExecutionMode): HandoffMode | undefined {
  if (!mode) return undefined
  if (mode === 'continue' || mode === 'process') return 'process'
  if (mode === 'context_only' || mode === 'context') return 'context'
  return undefined
}

export function toExecutionMode(mode?: HandoffMode): 'continue' | 'context_only' {
  return mode === 'context' ? 'context_only' : 'continue'
}

export type HostCapabilities = {
  /** Can expose Bots in the hierarchy and accept bot handoffs / room @Bot triggers. */
  bots: boolean
  /** Can discover active or resumable sessions and deliver into an existing session. */
  sessions: boolean
  /** Can launch a new session / worker in a local or remote workspace. */
  newSession: boolean
  /** Supports typing text directly into a live terminal handle. */
  terminalTyping: boolean
  /** Exposes host CLI / workspace settings UI. */
  settings: boolean
  /** Supports paired/remote execution hosts beyond this machine. */
  remoteHosts: boolean
}

export type HostHandoffInput = CardHandoffInput &
  Pick<OrcaHandoff, 'roomId' | 'replyToMessageId' | 'botTriggerId' | 'senderBotId'> & {
    /** Alias for `mode` using host-neutral naming (`continue` | `context_only`). */
    executionMode?: HostExecutionMode
    /** Alias for `autoSend`: automatically send back a `Re:` result card when done. */
    autoReply?: boolean
  }

export type HostHandoffBotInput = HostHandoffInput & {
  bot: string
  host: OrcaHost
  chat?: string
}

export type HostHandoffAgentInput = HostHandoffInput & {
  handle: string
  workspaceName: string
  agent: string
  host: OrcaHost
  workspace?: string
}

export type HostStartWorkerInput = HostHandoffInput & {
  workspace: string
  workspaceName: string
  agent: string
  host?: OrcaHost
}

export type HostTerminalSendInput = {
  terminalId: string
  text: string
  enter?: boolean
  cardId?: string
  target?: PublicTarget
}

export type HostAgentsQuery = {
  environment?: string
  worktree?: string
  force?: boolean
}

/** Structured room @Bot trigger context passed to adapters that support group mentions. */
export type HostBotTriggerContext = {
  roomId: string
  roomName: string
  replyToMessageId: string
  botTriggerId: string
  senderBotId: string
  botName: string
  agent: string
  host: OrcaHost
  title: string
  content: string
  cardId?: string
}

/** Normalized workspace descriptor that adapters can map into `OrcaWorkspaceNode`. */
export type HostWorkspaceDescriptor = {
  selector: string
  name: string
  path: string
  branch: string | null
  kind: 'worktree' | 'folder'
  host: OrcaHost
  projectId?: string | null
  projectName?: string
  agents?: OrcaAgentNode[]
}

/** Normalized session descriptor that adapters can map into `OrcaAgentNode`. */
export type HostSessionDescriptor = {
  id: string
  handle: string
  agent: string
  state: OrcaAgentNode['state']
  title?: string
  workspaceSelector: string
  workspaceName: string
  host: OrcaHost
  terminalId?: string | null
  worker?: boolean
}

/** Normalized bot descriptor that adapters can map into `OrcaBotNode`. */
export type HostBotDescriptor = {
  name: string
  agent: string
  purpose?: string
  host: OrcaHost
  self?: boolean
  chats?: OrcaBotChat[]
  projects?: OrcaProjectNode[]
}

/** Callbacks supplied by ContextDesk / standalone daemon to any HostAdapter. */
export type HostAdapterCallbacks = {
  log: (message: string) => void
  me: () => string | null
  onTreeChanged?: (tree: OrcaTree) => void
  onHandoffChanged?: (handoff: OrcaHandoff) => void
  onSystemLine?: (threadId: string, text: string) => Promise<void>
  onMarkHandled?: (owner: string, id: string) => Promise<void>
  onPublishStatus?: (owner: string, handoff: OrcaHandoff, resultDelivered: boolean) => Promise<void>
  isIncomingCard?: (owner: string, peer: string, id: string) => boolean
  onDeliver?: (owner: string, handoff: OrcaHandoff, incomingCard?: boolean, deliveryId?: string) => Promise<void>
  onDeliveryFailed?: (owner: string, handoff: OrcaHandoff, reason: string) => Promise<void>
}

/** Minimal surface BotRouter requires from any host adapter or bridge. */
export type BotHostBridge = {
  tree(refresh?: boolean): Promise<OrcaTree>
  handoffs(): Promise<OrcaHandoff[]>
  handoffBot(input: HostHandoffBotInput): Promise<OrcaHandoff>
  handleBotTrigger?(trigger: HostBotTriggerContext): Promise<OrcaHandoff>
}

/** Universal HostAdapter contract implemented by Orca, Claude Code, Codex, T3 Code,
 *  and CompositeAdapter. */
export interface HostAdapter extends BotHostBridge {
  readonly id: string
  readonly kind: HostKind
  readonly displayName: string
  readonly capabilities: HostCapabilities

  /** Starts background polling / watchers if needed. */
  start(): void
  /** Stops background polling / watchers and releases resources. */
  stop(): void

  /** Lightweight probe returning whether this host runtime/CLI is available locally. */
  isAvailable(): Promise<boolean>

  /** Discovers Bots, projects, workspaces, and active/resumable agent sessions. */
  tree(refresh?: boolean): Promise<OrcaTree>
  /** Lists installed agent launchers available for creating a new session in a workspace. */
  installedAgents(input?: HostAgentsQuery): Promise<OrcaAgentsResult>
  /** Reports whether direct handoff into an existing session is currently ready. */
  canHandoff(): Promise<{ ok: boolean; reason?: string }>
  /** Lists handoffs initiated by the current signed-in user, newest first. */
  handoffs(): Promise<OrcaHandoff[]>

  /** Hands a card or knowledge document to a registered Bot (and optional chat). */
  handoffBot(input: HostHandoffBotInput): Promise<OrcaHandoff>
  /** Hands a card or knowledge document to an active/resumable session by handle. */
  handoffAgent(input: HostHandoffAgentInput): Promise<OrcaHandoff>
  /** Starts a new agent session/worker on a workspace with the card as task spec. */
  startWorker(input: HostStartWorkerInput): Promise<OrcaHandoff>

  /** Optional specialized room @Bot trigger executor (defaults to `handoffBot`). */
  handleBotTrigger?(trigger: HostBotTriggerContext): Promise<OrcaHandoff>
  /** Optional direct terminal typing fallback. */
  sendToTerminal?(input: HostTerminalSendInput): Promise<{ accepted: boolean }>
  /** Optional hook when an external host reports agent status changes. */
  noteStatus?(terminalId?: string): void

  /** Optional host-specific CLI/workspace settings. */
  settings?(): Promise<OrcaSettings>
  saveSettings?(input: { workspace?: string; bin?: string }): Promise<{ ok: true }>
  testCli?(): Promise<{ ok: boolean; command: string; output: string }>

  /** Routing predicates used by CompositeAdapter to dispatch to the right host. */
  ownsHandle?(handle: string): boolean
  ownsWorkspace?(selector: string): boolean
  ownsBot?(botName: string, host: OrcaHost): boolean
  ownsAgent?(agentId: string): boolean
}

/** Helper to normalize standard `HostHandoffInput` aliases (`executionMode`, `autoReply`). */
export function normalizeHostHandoffInput<T extends HostHandoffInput>(input: T): T & Pick<HostHandoffInput, 'mode' | 'autoSend'> {
  const mode = normalizeHandoffMode(input.mode ?? input.executionMode)
  const autoSend = input.autoSend ?? input.autoReply
  return {
    ...input,
    ...(mode !== undefined ? { mode } : {}),
    ...(autoSend !== undefined ? { autoSend } : {})
  }
}

/** Helper to convert workspace descriptors into a grouped `OrcaProjectNode[]` array. */
export function groupWorkspacesByProject(workspaces: HostWorkspaceDescriptor[]): OrcaProjectNode[] {
  const map = new Map<string, OrcaProjectNode>()
  const order: OrcaProjectNode[] = []
  for (const ws of workspaces) {
    const projectId = ws.projectId ?? null
    const projectName = ws.projectName?.trim() || ws.name
    const hostKey = ws.host.kind === 'local' ? 'local' : `env:${ws.host.environment}`
    const key = `${hostKey}|${projectId ?? projectName}`
    let project = map.get(key)
    if (!project) {
      project = { id: projectId, name: projectName, workspaces: [] }
      map.set(key, project)
      order.push(project)
    }
    const node: OrcaWorkspaceNode = {
      selector: ws.selector,
      host: ws.host,
      name: ws.name,
      branch: ws.branch,
      path: ws.path,
      kind: ws.kind,
      agents: ws.agents ?? []
    }
    project.workspaces.push(node)
  }
  return order
}

export type {
  OrcaAgentNode,
  OrcaAgentsResult,
  OrcaBotChat,
  OrcaBotNode,
  OrcaHandoff,
  OrcaHost,
  OrcaInstalledAgent,
  OrcaProjectNode,
  OrcaSettings,
  OrcaTree,
  OrcaWorkspaceNode
}
