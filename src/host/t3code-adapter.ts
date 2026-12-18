import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { HandoffMode, MessageOrigin, SharedCard } from '../protocol.ts'

// ── Verified pingdotgg/t3code Control-Plane Constants ────────────────────────
// Audited against pingdotgg/t3code (commit c210c26b):
// - apps/server/src/config.ts
// - apps/server/src/serverRuntimeState.ts
// - apps/server/src/auth/EnvironmentAuth.ts & apps/server/src/auth/http.ts
// - apps/server/src/ws.ts
// - packages/contracts/src/environment.ts, environmentHttp.ts, auth.ts,
//   orchestrationV2.ts, project.ts, git.ts, rpc.ts, server.ts

export const T3CODE_DEFAULT_PORT = 3773
export const T3CODE_ORCHESTRATION_PROTOCOL_VERSION = 2
export const T3CODE_ORCHESTRATION_PROTOCOL_VERSION_TEXT = '2'
export const T3CODE_ORCHESTRATION_PROTOCOL_HEADER = 'x-t3-orchestration-protocol'
export const T3CODE_ORCHESTRATION_PROTOCOL_QUERY_PARAM = 'orchestrationProtocol'

export const T3CODE_WELL_KNOWN_ENV_PATH = '/.well-known/t3/environment'
export const T3CODE_AUTH_SESSION_PATH = '/api/auth/session'
export const T3CODE_OAUTH_TOKEN_PATH = '/oauth/token'
export const T3CODE_WS_TICKET_RPC_PATH = '/api/auth/websocket-ticket/rpc'
export const T3CODE_WS_TICKET_LEGACY_PATH = '/api/auth/websocket-ticket'
export const T3CODE_ORCHESTRATION_SHELL_PATH = '/api/orchestration/shell'
export const T3CODE_PROJECTS_PATH = '/api/projects'
export const T3CODE_THREAD_DETAIL_PREFIX = '/api/orchestration/threads/'
export const T3CODE_WS_PATH = '/ws'

export const T3CODE_TOKEN_EXCHANGE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:token-exchange'
export const T3CODE_BOOTSTRAP_TOKEN_TYPE = 'urn:t3:params:oauth:token-type:environment-bootstrap'
export const T3CODE_ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token'

export const T3CODE_WS_METHODS = {
  serverGetConfig: 'server.getConfig',
  serverUpdateSettings: 'server.updateSettings',
  vcsListRefs: 'vcs.listRefs',
  launchThread: 'orchestration.launchThread',
  dispatchCommand: 'orchestration.dispatchCommand',
  subscribeShell: 'orchestration.subscribeShell',
  subscribeThread: 'orchestration.subscribeThread',
  getThreadProjection: 'orchestration.getThreadProjection',
  toolsList: 'tools.list',
  toolsAgentMcpServers: 'tools.agentMcpServers'
} as const

export type T3CodeRuntimeMode = 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access'
export type T3CodeInteractionMode = 'default' | 'plan'
export type T3CodeRunStatus =
  | 'preparing'
  | 'queued'
  | 'starting'
  | 'running'
  | 'waiting'
  | 'completed'
  | 'interrupted'
  | 'failed'
  | 'cancelled'
  | 'rolled_back'

export const T3CODE_LIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  'preparing',
  'queued',
  'starting',
  'running',
  'waiting'
])

export const T3CODE_TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'interrupted',
  'failed',
  'cancelled',
  'rolled_back'
])

export const T3CODE_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  claudeAgent: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  pi: 'Pi',
  kiro: 'Kiro',
  antigravity: 'Antigravity',
  fx: 'fx',
  muse: 'Muse Code'
}

const DEFAULT_PROBE_TIMEOUT_MS = 400
const MAX_DISCOVERY_PROBE_TIMEOUT_MS = 500
const DEFAULT_RPC_TIMEOUT_MS = 10_000
const DEFAULT_TURN_TIMEOUT_MS = 10 * 60_000
const HANDOFF_TEXT_LIMIT = 8000

// ── Upstream Wire Types (Subset Used by Podpost) ─────────────────────────────

export type T3CodeModelSelection = {
  instanceId: string
  model: string
  options?: Record<string, unknown>
}

export type T3CodeWorkspaceStrategy =
  | { type: 'root'; branch?: string }
  | { type: 'existing_worktree'; worktreePath: string; branch?: string }
  | { type: 'worktree'; baseRef?: string; branch?: string; startFromOrigin?: boolean }

export type T3CodePersistedRuntimeState = {
  version: 1
  pid: number
  host?: string
  port: number
  origin: string
  devUrl?: string
  startedAt: string
  serverVersion?: string
  serviceManaged?: boolean
}

export type T3CodeEnvironmentDescriptor = {
  environmentId: string
  label: string
  platform: { os: string; arch: string; machine?: string }
  serverVersion: string
  orchestrationProtocolVersion?: number
  capabilities?: Record<string, unknown>
}

export type T3CodeAuthDescriptor = {
  policy: 'desktop-managed-local' | 'loopback-browser' | 'remote-reachable' | 'unsafe-no-auth' | string
  bootstrapMethods: string[]
  sessionMethods: string[]
  sessionCookieName: string
}

export type T3CodeAuthSessionState = {
  authenticated: boolean
  auth?: T3CodeAuthDescriptor
  scopes?: string[]
  permissions?: string[]
  sessionMethod?: string
  sessionId?: string
  expiresAt?: string
}

export type T3CodeProjectShell = {
  id: string
  title: string
  workspaceRoot: string
  defaultModelSelection?: T3CodeModelSelection | null
  defaultThreadEnvMode?: 'local' | 'worktree' | null
  pinnedAt?: string | null
  archivedAt?: string | null
  deletedAt?: string | null
  createdAt?: string
  updatedAt?: string
}

export type T3CodeThreadLineage = {
  parentThreadId: string | null
  relationshipToParent: 'fork' | 'subagent' | null
  rootThreadId: string
  sideChat?: boolean
  workflowStep?: boolean
}

export type T3CodeThreadShell = {
  id: string
  projectId: string
  title: string
  providerInstanceId: string
  modelSelection: T3CodeModelSelection
  runtimeMode: T3CodeRuntimeMode
  interactionMode: T3CodeInteractionMode
  branch: string | null
  worktreePath: string | null
  lineage?: T3CodeThreadLineage
  status: 'idle' | T3CodeRunStatus
  latestRunId: string | null
  activeRunId: string | null
  latestVisibleMessage?: { id: string; role: string; text: string; updatedAt: string } | null
  archivedAt?: string | null
  deletedAt?: string | null
  createdAt?: string
  updatedAt?: string
}

export type T3CodeShellSnapshot = {
  schemaVersion?: number
  snapshotSequence: number
  projects: T3CodeProjectShell[]
  threads: T3CodeThreadShell[]
  archivedThreads?: T3CodeThreadShell[]
}

export type T3CodeProviderModel = {
  slug: string
  name: string
  isDefault?: boolean
}

export type T3CodeServerProvider = {
  instanceId: string
  driver?: string
  displayName?: string
  enabled: boolean
  installed: boolean
  status: string
  models?: T3CodeProviderModel[]
}

export type T3CodeVcsRef = {
  name: string
  current: boolean
  isDefault: boolean
  isRemote?: boolean
  worktreePath: string | null
}

// ── Adapter Public Domain Types ──────────────────────────────────────────────

export type T3CodeProviderSummary = {
  instanceId: string
  driver: string
  label: string
  status: string
  defaultModel: string
  models: T3CodeProviderModel[]
}

export type T3CodeThreadNode = {
  id: string
  projectId: string
  title: string
  providerInstanceId: string
  driver: string
  model: string
  status: 'idle' | T3CodeRunStatus
  busy: boolean
  branch: string | null
  worktreePath: string | null
  runtimeMode: T3CodeRuntimeMode
  interactionMode: T3CodeInteractionMode
  latestRunId: string | null
  activeRunId: string | null
  latestMessagePreview?: string
  updatedAt?: string
}

export type T3CodeWorktreeNode = {
  id: string
  kind: 'root' | 'worktree'
  name: string
  path: string
  branch: string | null
  isDefault: boolean
  threads: T3CodeThreadNode[]
}

export type T3CodeProjectNode = {
  id: string
  title: string
  workspaceRoot: string
  defaultModelSelection: T3CodeModelSelection | null
  defaultThreadEnvMode: 'local' | 'worktree'
  worktrees: T3CodeWorktreeNode[]
  threads: T3CodeThreadNode[]
  canCreateThread: boolean
}

export type T3CodeTargetTree = {
  host: 't3code'
  available: boolean
  online: boolean
  authenticated: boolean
  reason?: 'offline' | 'auth_required' | 'protocol_incompatible' | 'error'
  error?: string
  authHint?: string
  baseUrl?: string
  runtimeSource?: 'explicit' | 'env' | 'runtime_file' | 'default_port'
  environment?: T3CodeEnvironmentDescriptor
  providers: T3CodeProviderSummary[]
  projects: T3CodeProjectNode[]
  checkedUrls: string[]
  at: number
}

export type T3CodeHandoffTarget =
  | {
      kind: 'existing_thread'
      threadId: string
      projectId?: string
      modelSelection?: T3CodeModelSelection
      queueIfBusy?: boolean
    }
  | {
      kind: 'new_thread'
      projectId: string
      title?: string
      worktreePath?: string | null
      branch?: string | null
      createWorktree?: boolean
      baseRef?: string
      providerInstanceId?: string
      model?: string
      modelSelection?: T3CodeModelSelection
      runtimeMode?: T3CodeRuntimeMode
      interactionMode?: T3CodeInteractionMode
    }

export type T3CodeKbSource = {
  bankId: string
  bankName: string
  docId: string
  docTitle: string
}

export type T3CodeReplyDelivery = {
  cardId?: string
  to?: string
  roomId?: string
  replyToMessageId?: string
  threadId: string
  runId: string | null
  card: SharedCard
  markHandled: boolean
  origin: MessageOrigin
}

export type T3CodeHandoffStatusUpdate = {
  state: 'working' | 'done' | 'returned' | 'unfinished' | 'failed' | 'context'
  threadId: string
  runId?: string | null
  error?: string
}

export type T3CodeHandoffInput = {
  target: T3CodeHandoffTarget
  card: SharedCard
  cardId?: string
  peer?: string
  note?: string
  mode?: HandoffMode
  autoReply?: boolean
  kbSource?: T3CodeKbSource
  replyToPeer?: string
  waitForTurnCompletion?: boolean
  turnTimeoutMs?: number
  hasCardAlreadyReplied?: (cardId: string) => boolean | Promise<boolean>
  deliverReply?: (delivery: T3CodeReplyDelivery) => void | Promise<void>
  onStatus?: (update: T3CodeHandoffStatusUpdate) => void | Promise<void>
}

export type T3CodeHandoffResult = {
  host: 't3code'
  threadId: string
  projectId?: string
  messageId: string
  runId: string | null
  createdThread: boolean
  mode: HandoffMode
  autoReply: boolean
  turnStatus?: T3CodeRunStatus
  replyText?: string
  autoReplied: boolean
  replySource?: 'agent_mcp' | 'turn_completion_fallback' | 'none'
  error?: string
}

export type T3CodeBotConfig = {
  botId: string
  botName: string
  projectId: string
  worktreePath?: string | null
  branch?: string | null
  createWorktree?: boolean
  baseRef?: string
  reuseThreadId?: string
  providerInstanceId?: string
  model?: string
  modelSelection?: T3CodeModelSelection
  runtimeMode?: T3CodeRuntimeMode
  interactionMode?: T3CodeInteractionMode
}

export type T3CodeBotRoomMessage = {
  id: string
  from: string
  senderBotId?: string
  type: 'text' | 'card' | 'system'
  text?: string
  card?: SharedCard
  at: number
}

export type T3CodeBotTriggerInput = {
  roomId: string
  roomName: string
  members?: Array<{ name: string; kind: 'human' | 'bot'; role?: string; owner?: string }>
  bot: T3CodeBotConfig
  triggerMessage: T3CodeBotRoomMessage
  history?: T3CodeBotRoomMessage[]
  attachments?: Array<{ id: string; name: string; mime?: string; size?: number }>
  turnTimeoutMs?: number
  hasRoomAlreadyReplied?: () => boolean | Promise<boolean>
  postRoomReply: (reply: {
    roomId: string
    replyToMessageId: string
    botId: string
    botName: string
    text: string
    card?: SharedCard
    threadId: string
    runId: string | null
    origin: MessageOrigin
  }) => void | Promise<void>
}

export type T3CodeBotTriggerResult = {
  host: 't3code'
  roomId: string
  botId: string
  threadId: string
  messageId: string
  runId: string | null
  turnStatus: T3CodeRunStatus
  replied: boolean
  replySource: 'agent_mcp' | 'turn_completion_fallback' | 'none'
  replyText?: string
  error?: string
}

export type T3CodeAdapterOptions = {
  url?: string
  token?: string
  baseDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  /** Fast probe timeout for offline detection (default 400ms, clamped to <= 500ms). */
  probeTimeoutMs?: number
  rpcTimeoutMs?: number
  fetchFn?: typeof globalThis.fetch
  webSocketCtor?: typeof globalThis.WebSocket
  isProcessAlive?: (pid: number) => boolean
  logger?: (message: string) => void
}

// ── Internal Utilities ───────────────────────────────────────────────────────

type Rec = Record<string, unknown>

function asRecord(value: unknown): Rec | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function normalizeBaseUrl(raw: string): string {
  const url = new URL(raw.trim())
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw codedError('invalid_url', `Unsupported T3 Code URL protocol: ${url.protocol}`)
  }
  url.pathname = ''
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/+$/, '')
}

function toWebSocketUrl(baseUrl: string, params: Record<string, string | undefined>): string {
  const url = new URL(baseUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = T3CODE_WS_PATH
  url.search = ''
  url.hash = ''
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value.length > 0) url.searchParams.set(key, value)
  }
  return url.toString()
}

function expandHome(input: string, homeDir: string): string {
  if (input === '~') return homeDir
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(homeDir, input.slice(2))
  return input
}

/** Resolve candidate T3 Code base directories (`T3CODE_HOME` or `~/.t3`). */
export function resolveT3CodeBaseDirs(options?: Pick<T3CodeAdapterOptions, 'baseDir' | 'homeDir' | 'env'>): string[] {
  const env = options?.env ?? process.env
  const home = options?.homeDir || env.HOME || env.USERPROFILE || os.homedir()
  const dirs: string[] = []
  const push = (raw?: string) => {
    const trimmed = raw?.trim()
    if (!trimmed) return
    const resolved = path.resolve(expandHome(trimmed, home))
    if (!dirs.includes(resolved)) dirs.push(resolved)
  }
  push(options?.baseDir)
  push(env.T3CODE_HOME)
  push(path.join(home, '.t3'))
  return dirs
}

/** Read and validate a persisted `server-runtime.json` file if its server PID is alive. */
export function readLiveRuntimeStateFile(
  filePath: string,
  checkAlive: (pid: number) => boolean = isProcessAlive
): T3CodePersistedRuntimeState | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim()
    if (!raw) return null
    const parsed = asRecord(JSON.parse(raw))
    if (!parsed) return null
    if (parsed.version !== 1) return null
    const pid = typeof parsed.pid === 'number' ? parsed.pid : -1
    const port = typeof parsed.port === 'number' ? parsed.port : -1
    const origin = asString(parsed.origin)
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0 || !origin) {
      return null
    }
    if (!checkAlive(pid)) return null
    return {
      version: 1,
      pid,
      port,
      origin,
      ...(typeof parsed.host === 'string' ? { host: parsed.host } : {}),
      ...(typeof parsed.devUrl === 'string' ? { devUrl: parsed.devUrl } : {}),
      startedAt: asString(parsed.startedAt) || new Date().toISOString(),
      ...(typeof parsed.serverVersion === 'string' ? { serverVersion: parsed.serverVersion } : {}),
      ...(typeof parsed.serviceManaged === 'boolean' ? { serviceManaged: parsed.serviceManaged } : {})
    }
  } catch {
    return null
  }
}

export type T3CodeDiscoveryCandidate = {
  url: string
  source: 'explicit' | 'env' | 'runtime_file' | 'default_port'
  runtimeState?: T3CodePersistedRuntimeState
}

/** Build ordered unique list of local T3 Code server endpoints to probe. */
export function collectDiscoveryCandidates(
  options?: Pick<T3CodeAdapterOptions, 'url' | 'baseDir' | 'homeDir' | 'env' | 'isProcessAlive'>
): T3CodeDiscoveryCandidate[] {
  const env = options?.env ?? process.env
  const checkAlive = options?.isProcessAlive ?? isProcessAlive
  const seen = new Set<string>()
  const result: T3CodeDiscoveryCandidate[] = []

  const add = (
    rawUrl: string | undefined,
    source: T3CodeDiscoveryCandidate['source'],
    runtimeState?: T3CodePersistedRuntimeState
  ) => {
    if (!rawUrl?.trim()) return
    try {
      const normalized = normalizeBaseUrl(rawUrl)
      if (seen.has(normalized)) return
      seen.add(normalized)
      result.push({ url: normalized, source, ...(runtimeState ? { runtimeState } : {}) })
    } catch {
      // Ignore malformed candidate URLs.
    }
  }

  add(options?.url, 'explicit')
  add(env.PODPOST_T3CODE_URL, 'env')

  // If explicit URL is configured, only probe that URL unless it was omitted.
  if (result.length > 0) return result

  for (const baseDir of resolveT3CodeBaseDirs(options)) {
    for (const variant of ['userdata', 'dev'] as const) {
      const runtimePath = path.join(baseDir, variant, 'server-runtime.json')
      const state = readLiveRuntimeStateFile(runtimePath, checkAlive)
      if (!state) continue
      add(state.origin, 'runtime_file', state)
    }
  }

  const envPort = Number.parseInt(env.T3CODE_PORT ?? '', 10)
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
    add(`http://127.0.0.1:${envPort}`, 'default_port')
  }
  add(`http://127.0.0.1:${T3CODE_DEFAULT_PORT}`, 'default_port')
  return result
}

function isListedThreadLineage(lineage?: T3CodeThreadLineage): boolean {
  if (!lineage) return true
  return (
    lineage.relationshipToParent !== 'subagent' &&
    lineage.sideChat !== true &&
    lineage.workflowStep !== true
  )
}

function truncateText(text: string, limit = HANDOFF_TEXT_LIMIT): string {
  if (text.length <= limit) return text
  const note = '\n\n…（内容过长，已截断）'
  if (limit <= note.length) return note.slice(0, limit)
  return `${text.slice(0, limit - note.length)}${note}`
}

function providerLabel(driverOrId: string, displayName?: string): string {
  if (displayName?.trim()) return displayName.trim()
  return T3CODE_PROVIDER_LABELS[driverOrId] ?? driverOrId
}

function formatCauseError(cause: unknown): string {
  if (!cause) return 'Unknown T3 Code RPC error'
  if (typeof cause === 'string') return cause
  const rec = asRecord(cause)
  if (!rec) return String(cause)
  if (typeof rec.message === 'string' && rec.message.trim()) return rec.message.trim()
  if (rec.error) return formatCauseError(rec.error)
  if (rec.defect) return formatCauseError(rec.defect)
  if (Array.isArray(rec.failures)) {
    for (const failure of rec.failures) {
      const msg = formatCauseError(failure)
      if (msg) return msg
    }
  }
  return JSON.stringify(cause)
}

function extractMcpToolReplyDetected(turnItem: unknown): boolean {
  const item = asRecord(turnItem)
  if (!item) return false
  const candidates = [
    asString(item.toolName),
    asString(item.name),
    asString(item.title),
    asString(asRecord(item.tool)?.name),
    asString(asRecord(item.mcp)?.toolName)
  ]
  return candidates.some((name) =>
    /(?:^|__|_)podpost_(?:reply|room_reply|room_send)$/.test(name) ||
    name === 'podpost_reply'
  )
}

function buildHandoffPrompt(input: T3CodeHandoffInput, mode: HandoffMode): string {
  const title = input.card.title.trim()
  const content = input.card.content.trim()
  const tags = (input.card.tags ?? []).map((t) => t.trim()).filter(Boolean)
  const note = input.note?.trim()

  if (mode === 'context') {
    const parts = [
      `[Podpost Context] Supplementary context from ${input.peer || 'colleague'}: "${title}". No reply to Podpost is required.`,
      note ? `Note: ${note}` : '',
      content,
      tags.length ? `Tags: ${tags.join(', ')}` : ''
    ].filter(Boolean)
    return truncateText(parts.join('\n\n'))
  }

  const lines: string[] = []
  if (input.kbSource) {
    lines.push(`[Podpost Knowledge Base] Bank: ${input.kbSource.bankName}`)
    lines.push(`Document: ${input.kbSource.docTitle}`)
    if (input.replyToPeer?.trim()) {
      lines.push(
        `Recipient: ${input.replyToPeer.trim()}${input.autoReply ? ' (auto-reply enabled)' : ''}`
      )
    }
  } else {
    lines.push(`[Podpost Card] ${title || 'Untitled Card'}`)
    if (input.peer?.trim()) lines.push(`From: ${input.peer.trim()}`)
    if (input.cardId?.trim()) lines.push(`Card ID: ${input.cardId.trim()}`)
    if (tags.length) lines.push(`Tags: ${tags.join(', ')}`)
  }

  if (note) lines.push(`Note: ${note}`)

  if (input.autoReply) {
    if (input.cardId?.trim()) {
      lines.push(
        `Reply Instructions: When finished, prefer calling the Podpost MCP tool \`podpost_reply\` with \`id: "${input.cardId.trim()}"\` to send your conclusion back as a Re: card and mark this card handled. If you do not call \`podpost_reply\`, Podpost will automatically send your final response in this turn as a Re: card.`
      )
    } else {
      lines.push(
        'Reply Instructions: Provide a clear, complete final response in this turn. Podpost will package your final response as a Re: card.'
      )
    }
  }

  lines.push('', content)
  return truncateText(lines.join('\n'))
}

function formatBotRoomBody(message: T3CodeBotRoomMessage): string {
  if (message.type === 'card' && message.card) {
    return [message.card.title, message.card.content, ...(message.card.tags ?? [])]
      .filter(Boolean)
      .join('\n')
  }
  return message.text ?? ''
}

export function buildBotTriggerPrompt(input: T3CodeBotTriggerInput): string {
  const { roomName, bot, triggerMessage, history = [], attachments = [], members = [] } = input
  const header = [
    `You are @${bot.botName}, a group bot in Podpost room "${roomName}" (roomId: ${input.roomId}).`,
    'Answer the request below directly and concisely. Podpost will post your final turn response back to the room. Do not @mention other bots.'
  ].join(' ')

  const attachmentLines = attachments.map(
    (file) => `Attachment: ${file.name}${file.mime ? ` (${file.mime})` : ''}${file.size !== undefined ? ` ${file.size} B` : ''} #${file.id}`
  )
  const triggerBlock = [
    `Triggered by: ${triggerMessage.from}`,
    formatBotRoomBody(triggerMessage),
    ...attachmentLines
  ]
    .filter(Boolean)
    .join('\n')

  const memberLine = members.length
    ? `Members: ${members.map((m) => (m.kind === 'bot' ? `${m.name} (Bot)` : m.name)).join(', ')}`
    : ''

  let prompt = [header, triggerBlock, memberLine].filter(Boolean).join('\n\n').slice(0, HANDOFF_TEXT_LIMIT)

  const recentLines: string[] = []
  for (const item of history
    .filter((m) => m.type !== 'system' && m.id !== triggerMessage.id)
    .slice(-10)
    .reverse()) {
    const line = `${new Date(item.at).toISOString()} ${item.senderBotId ?? item.from}: ${formatBotRoomBody(item).slice(0, 500)}`
    if (prompt.length + recentLines.join('\n').length + line.length + 24 > HANDOFF_TEXT_LIMIT) break
    recentLines.unshift(line)
  }

  if (recentLines.length > 0) {
    prompt += '\n\nRecent room history:\n' + recentLines.join('\n')
  }
  return prompt
}

// ── Effect RPC WebSocket Client (RpcSerialization.layerJson) ─────────────────

type PendingUnary = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type ActiveStream = {
  onItem: (item: unknown) => void
  onEnd?: (error?: Error) => void
}

export class T3CodeWsRpcClient {
  private readonly url: string
  private readonly wsCtor: typeof globalThis.WebSocket
  private readonly defaultTimeoutMs: number
  private ws: WebSocket | null = null
  private nextId = 1
  private closed = false
  private readonly unary = new Map<string, PendingUnary>()
  private readonly streams = new Map<string, ActiveStream>()

  constructor(
    url: string,
    options?: { webSocketCtor?: typeof globalThis.WebSocket; timeoutMs?: number }
  ) {
    this.url = url
    this.wsCtor = options?.webSocketCtor ?? globalThis.WebSocket
    this.defaultTimeoutMs = options?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
  }

  async connect(timeoutMs = this.defaultTimeoutMs): Promise<void> {
    if (this.ws && this.ws.readyState === this.wsCtor.OPEN) return
    if (typeof this.wsCtor !== 'function') {
      throw codedError('ws_unavailable', 'Global WebSocket is not available in this runtime.')
    }
    this.closed = false
    await new Promise<void>((resolve, reject) => {
      const ws = new this.wsCtor(this.url)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          ws.close()
        } catch {
          // Ignore close error on timeout.
        }
        reject(codedError('t3code_ws_timeout', `Timed out connecting to T3 Code WebSocket after ${timeoutMs}ms.`))
      }, timeoutMs)
      ;(timer as { unref?: () => void }).unref?.()

      ws.addEventListener('open', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.ws = ws
        resolve()
      })

      ws.addEventListener('error', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(codedError('t3code_ws_error', 'Failed to establish T3 Code WebSocket RPC connection.'))
      })

      ws.addEventListener('message', (event) => {
        this.handleRawMessage(event.data)
      })

      ws.addEventListener('close', () => {
        if (this.ws === ws) this.ws = null
        const err = codedError('t3code_ws_closed', 'T3 Code WebSocket connection closed.')
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(err)
          return
        }
        this.failAll(err)
      })
    })
  }

  private sendFrame(frame: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== this.wsCtor.OPEN) {
      throw codedError('t3code_ws_closed', 'T3 Code WebSocket is not open.')
    }
    this.ws.send(JSON.stringify(frame))
  }

  private handleRawMessage(raw: unknown): void {
    const text =
      typeof raw === 'string'
        ? raw
        : raw instanceof ArrayBuffer
          ? Buffer.from(raw).toString('utf8')
          : ArrayBuffer.isView(raw)
            ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
            : ''
    if (!text) return
    let decoded: unknown
    try {
      decoded = JSON.parse(text)
    } catch {
      return
    }
    const messages = Array.isArray(decoded) ? decoded : [decoded]
    for (const msg of messages) {
      const frame = asRecord(msg)
      if (!frame) continue
      const tag = asString(frame._tag)
      if (tag === 'Ping') {
        try {
          this.sendFrame({ _tag: 'Pong' })
        } catch {
          // Ignore send error on closing socket.
        }
        continue
      }
      if (tag === 'Pong') continue
      if (tag === 'Defect') {
        this.failAll(codedError('t3code_rpc_defect', formatCauseError(frame.defect)))
        continue
      }
      const requestId = frame.requestId !== undefined ? String(frame.requestId) : ''
      if (!requestId) continue

      if (tag === 'Chunk') {
        const stream = this.streams.get(requestId)
        if (!stream) continue
        const values = Array.isArray(frame.values) ? frame.values : []
        for (const value of values) {
          try {
            stream.onItem(value)
          } catch {
            // Protect socket reader loop from listener errors.
          }
        }
        // Effect RPC stream backpressure requires Ack per Chunk.
        if (this.streams.has(requestId)) {
          try {
            this.sendFrame({ _tag: 'Ack', requestId })
          } catch {
            // Socket may have closed while processing chunk.
          }
        }
        continue
      }

      if (tag === 'Exit') {
        const exit = asRecord(frame.exit)
        const success = exit?._tag === 'Success'
        const pending = this.unary.get(requestId)
        if (pending) {
          this.unary.delete(requestId)
          clearTimeout(pending.timer)
          if (success) {
            pending.resolve(exit?.value)
          } else {
            pending.reject(codedError('t3code_rpc_failed', formatCauseError(exit?.cause)))
          }
          continue
        }
        const stream = this.streams.get(requestId)
        if (stream) {
          this.streams.delete(requestId)
          stream.onEnd?.(success ? undefined : codedError('t3code_rpc_failed', formatCauseError(exit?.cause)))
        }
      }
    }
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.unary) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.unary.delete(id)
    }
    for (const [id, stream] of this.streams) {
      this.streams.delete(id)
      stream.onEnd?.(error)
    }
  }

  async call<T = unknown>(tag: string, payload: unknown = {}, timeoutMs = this.defaultTimeoutMs): Promise<T> {
    if (!this.ws || this.ws.readyState !== this.wsCtor.OPEN) {
      await this.connect(timeoutMs)
    }
    const id = String(this.nextId++)
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.unary.delete(id)
        try {
          this.sendFrame({ _tag: 'Interrupt', requestId: id, interruptors: [] })
        } catch {
          // Ignore interrupt failure on timeout.
        }
        reject(codedError('t3code_rpc_timeout', `T3 Code RPC "${tag}" timed out after ${timeoutMs}ms.`))
      }, timeoutMs)
      ;(timer as { unref?: () => void }).unref?.()

      this.unary.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer
      })
      try {
        this.sendFrame({ _tag: 'Request', id, tag, payload, headers: [] })
      } catch (error) {
        clearTimeout(timer)
        this.unary.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async subscribe(
    tag: string,
    payload: unknown,
    handlers: ActiveStream
  ): Promise<() => void> {
    if (!this.ws || this.ws.readyState !== this.wsCtor.OPEN) {
      await this.connect()
    }
    const id = String(this.nextId++)
    this.streams.set(id, handlers)
    try {
      this.sendFrame({ _tag: 'Request', id, tag, payload, headers: [] })
    } catch (error) {
      this.streams.delete(id)
      throw error
    }
    return () => {
      if (!this.streams.delete(id)) return
      try {
        this.sendFrame({ _tag: 'Interrupt', requestId: id, interruptors: [] })
      } catch {
        // Socket already closed.
      }
    }
  }

  close(): void {
    this.closed = true
    const ws = this.ws
    this.ws = null
    if (ws) {
      try {
        ws.close()
      } catch {
        // Ignore close errors.
      }
    }
    this.failAll(codedError('t3code_ws_closed', 'T3 Code WebSocket client closed.'))
  }

  isClosed(): boolean {
    return this.closed
  }
}

// ── T3CodeAdapter ────────────────────────────────────────────────────────────

type DiscoveredServer = {
  baseUrl: string
  source: T3CodeDiscoveryCandidate['source']
  descriptor: T3CodeEnvironmentDescriptor
}

export class T3CodeAdapter {
  private readonly options: T3CodeAdapterOptions
  private readonly fetchFn: typeof globalThis.fetch
  private readonly probeTimeoutMs: number
  private readonly rpcTimeoutMs: number
  private cachedAccessToken: string | null = null
  private cachedBaseUrl: string | null = null
  private cachedDescriptor: T3CodeEnvironmentDescriptor | null = null

  constructor(options: T3CodeAdapterOptions = {}) {
    this.options = options
    this.fetchFn = options.fetchFn ?? globalThis.fetch
    const requestedProbe = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    this.probeTimeoutMs = Math.max(50, Math.min(requestedProbe, MAX_DISCOVERY_PROBE_TIMEOUT_MS))
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
  }

  private rawConfiguredToken(): string | undefined {
    const env = this.options.env ?? process.env
    const token = this.options.token ?? env.PODPOST_T3CODE_TOKEN
    return token?.trim() || undefined
  }

  private async fetchJson<T>(
    url: string,
    init: RequestInit & { timeoutMs?: number } = {}
  ): Promise<{ ok: boolean; status: number; data: T | null; rawText: string }> {
    const timeoutMs = init.timeoutMs ?? this.rpcTimeoutMs
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    ;(timer as { unref?: () => void }).unref?.()
    try {
      const response = await this.fetchFn(url, {
        ...init,
        signal: controller.signal
      })
      const rawText = await response.text()
      let data: T | null = null
      if (rawText) {
        try {
          data = JSON.parse(rawText) as T
        } catch {
          data = null
        }
      }
      return { ok: response.ok, status: response.status, data, rawText }
    } finally {
      clearTimeout(timer)
    }
  }

  /** Fast non-blocking probe of /.well-known/t3/environment (always <= 500ms per candidate). */
  async probeEnvironment(
    baseUrl: string,
    timeoutMs = this.probeTimeoutMs
  ): Promise<{ ok: true; descriptor: T3CodeEnvironmentDescriptor } | { ok: false; incompatible?: boolean }> {
    try {
      const res = await this.fetchJson<unknown>(`${baseUrl}${T3CODE_WELL_KNOWN_ENV_PATH}`, {
        method: 'GET',
        timeoutMs
      })
      if (!res.ok) return { ok: false }
      const rec = asRecord(res.data)
      if (!rec) return { ok: false }
      const environmentId = asString(rec.environmentId)
      const label = asString(rec.label)
      const serverVersion = asString(rec.serverVersion)
      const platform = asRecord(rec.platform)
      if (!environmentId || !label || !serverVersion || !platform) return { ok: false }
      const protocolVersion =
        typeof rec.orchestrationProtocolVersion === 'number'
          ? rec.orchestrationProtocolVersion
          : undefined
      if (protocolVersion !== undefined && protocolVersion !== T3CODE_ORCHESTRATION_PROTOCOL_VERSION) {
        return { ok: false, incompatible: true }
      }
      return {
        ok: true,
        descriptor: {
          environmentId,
          label,
          serverVersion,
          ...(protocolVersion !== undefined ? { orchestrationProtocolVersion: protocolVersion } : {}),
          platform: {
            os: asString(platform.os) || 'unknown',
            arch: asString(platform.arch) || 'other',
            ...(typeof platform.machine === 'string' ? { machine: platform.machine } : {})
          },
          ...(asRecord(rec.capabilities) ? { capabilities: rec.capabilities as Record<string, unknown> } : {})
        }
      }
    } catch {
      return { ok: false }
    }
  }

  private async locateRunningServer(): Promise<{
    server: DiscoveredServer | null
    checkedUrls: string[]
    incompatible: boolean
  }> {
    const candidates = collectDiscoveryCandidates(this.options)
    const checkedUrls: string[] = []
    let incompatible = false

    // Keep total offline probe wall-clock time bounded by probing candidates concurrently.
    const probes = candidates.map(async (candidate) => {
      checkedUrls.push(candidate.url)
      const probed = await this.probeEnvironment(candidate.url, this.probeTimeoutMs)
      return { candidate, probed }
    })

    const settled = await Promise.all(probes)
    for (const { candidate, probed } of settled) {
      if (probed.ok) {
        this.cachedBaseUrl = candidate.url
        this.cachedDescriptor = probed.descriptor
        return {
          server: { baseUrl: candidate.url, source: candidate.source, descriptor: probed.descriptor },
          checkedUrls,
          incompatible: false
        }
      }
      if (probed.incompatible) incompatible = true
    }

    return { server: null, checkedUrls, incompatible }
  }

  /**
   * Verify or establish a Bearer access token with the T3 Code server.
   * Supports:
   *  1. Direct scoped Bearer token (`t3 auth session issue --token-only`)
   *  2. One-time pairing/bootstrap token (`t3 pair` / `t3 auth pairing create`), automatically
   *     exchanged via `POST /oauth/token`
   *  3. Open `unsafe-no-auth` loopback servers
   */
  async authenticate(baseUrl: string): Promise<{
    authenticated: boolean
    accessToken: string | null
    session: T3CodeAuthSessionState | null
    authHint?: string
  }> {
    const token = this.cachedAccessToken ?? this.rawConfiguredToken()
    const checkSession = async (bearer?: string): Promise<T3CodeAuthSessionState | null> => {
      const headers: Record<string, string> = {}
      if (bearer) headers.authorization = `Bearer ${bearer}`
      const res = await this.fetchJson<T3CodeAuthSessionState>(`${baseUrl}${T3CODE_AUTH_SESSION_PATH}`, {
        method: 'GET',
        headers,
        timeoutMs: Math.min(this.rpcTimeoutMs, 2_000)
      })
      return res.ok && res.data ? res.data : null
    }

    const session = await checkSession(token)
    if (session?.authenticated) {
      if (token) this.cachedAccessToken = token
      return { authenticated: true, accessToken: token ?? null, session }
    }

    // If token was provided and wasn't already a live Bearer session, attempt RFC 8693 token exchange
    // (T3 Code's one-time pairing / bootstrap token flow at POST /oauth/token).
    if (token && token !== this.cachedAccessToken) {
      const form = new URLSearchParams({
        grant_type: T3CODE_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: token,
        subject_token_type: T3CODE_BOOTSTRAP_TOKEN_TYPE,
        requested_token_type: T3CODE_ACCESS_TOKEN_TYPE,
        client_label: 'Podpost',
        client_device_type: 'bot'
      })
      const exchanged = await this.fetchJson<{ access_token?: string; token_type?: string }>(
        `${baseUrl}${T3CODE_OAUTH_TOKEN_PATH}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
          timeoutMs: Math.min(this.rpcTimeoutMs, 3_000)
        }
      )
      const accessToken = asString(exchanged.data?.access_token)
      if (exchanged.ok && accessToken) {
        this.cachedAccessToken = accessToken
        const verified = await checkSession(accessToken)
        if (verified?.authenticated) {
          return { authenticated: true, accessToken, session: verified }
        }
        return { authenticated: true, accessToken, session: verified }
      }
    }

    const policy = session?.auth?.policy ?? 'unknown'
    return {
      authenticated: false,
      accessToken: null,
      session,
      authHint: `T3 Code server (${policy}) requires authentication. Issue a scoped bearer token with \`t3 auth session issue --token-only\` (or a one-time token via \`t3 pair\`) and configure PODPOST_T3CODE_TOKEN.`
    }
  }

  private authHeaders(accessToken: string | null, orchestration = false): Record<string, string> {
    const headers: Record<string, string> = {}
    if (accessToken) headers.authorization = `Bearer ${accessToken}`
    if (orchestration) {
      headers[T3CODE_ORCHESTRATION_PROTOCOL_HEADER] = T3CODE_ORCHESTRATION_PROTOCOL_VERSION_TEXT
    }
    return headers
  }

  /** Mint a short-lived `wsTicket` over authenticated HTTP and open an Effect RPC WebSocket. */
  async openWsClient(baseUrl: string, accessToken: string | null): Promise<T3CodeWsRpcClient> {
    let wsTicket: string | undefined
    if (accessToken) {
      const headers = this.authHeaders(accessToken)
      let res = await this.fetchJson<{ ticket?: string }>(`${baseUrl}${T3CODE_WS_TICKET_RPC_PATH}`, {
        method: 'POST',
        headers,
        timeoutMs: Math.min(this.rpcTimeoutMs, 3_000)
      })
      if (res.status === 404) {
        res = await this.fetchJson<{ ticket?: string }>(`${baseUrl}${T3CODE_WS_TICKET_LEGACY_PATH}`, {
          method: 'POST',
          headers,
          timeoutMs: Math.min(this.rpcTimeoutMs, 3_000)
        })
      }
      if (!res.ok || !asString(res.data?.ticket)) {
        throw codedError(
          't3code_ws_ticket_failed',
          `Failed to mint T3 Code WebSocket ticket (HTTP ${res.status}).`
        )
      }
      wsTicket = asString(res.data?.ticket)
    }

    const wsUrl = toWebSocketUrl(baseUrl, {
      [T3CODE_ORCHESTRATION_PROTOCOL_QUERY_PARAM]: T3CODE_ORCHESTRATION_PROTOCOL_VERSION_TEXT,
      wsTicket
    })
    const client = new T3CodeWsRpcClient(wsUrl, {
      webSocketCtor: this.options.webSocketCtor,
      timeoutMs: this.rpcTimeoutMs
    })
    await client.connect()
    return client
  }

  /** Fetch projects + threads shell snapshot over HTTP REST. */
  private async fetchShellSnapshot(baseUrl: string, accessToken: string | null): Promise<T3CodeShellSnapshot> {
    const res = await this.fetchJson<T3CodeShellSnapshot>(`${baseUrl}${T3CODE_ORCHESTRATION_SHELL_PATH}`, {
      method: 'GET',
      headers: this.authHeaders(accessToken, true),
      timeoutMs: this.rpcTimeoutMs
    })
    if (res.ok && res.data && Array.isArray(res.data.projects)) {
      return {
        schemaVersion: res.data.schemaVersion,
        snapshotSequence: typeof res.data.snapshotSequence === 'number' ? res.data.snapshotSequence : 0,
        projects: res.data.projects,
        threads: Array.isArray(res.data.threads) ? res.data.threads : [],
        archivedThreads: Array.isArray(res.data.archivedThreads) ? res.data.archivedThreads : []
      }
    }

    // Fallback to /api/projects when shell endpoint is unavailable.
    const fallback = await this.fetchJson<{ projects?: T3CodeProjectShell[] }>(
      `${baseUrl}${T3CODE_PROJECTS_PATH}`,
      {
        method: 'GET',
        headers: this.authHeaders(accessToken, false),
        timeoutMs: this.rpcTimeoutMs
      }
    )
    if (fallback.ok && fallback.data && Array.isArray(fallback.data.projects)) {
      return {
        snapshotSequence: 0,
        projects: fallback.data.projects,
        threads: [],
        archivedThreads: []
      }
    }
    throw codedError(
      't3code_snapshot_failed',
      `Failed to read T3 Code orchestration snapshot (HTTP ${res.status}).`
    )
  }

  /**
   * Discover local T3 Code server and build the full Project -> Worktree/Branch -> Thread tree
   * plus available providers (Claude Code, Codex, etc.).
   * Fast non-blocking degrade (<= 500ms) when T3 Code is offline.
   */
  async discoverTargets(): Promise<T3CodeTargetTree> {
    const now = Date.now()
    const { server, checkedUrls, incompatible } = await this.locateRunningServer()
    if (!server) {
      return {
        host: 't3code',
        available: false,
        online: false,
        authenticated: false,
        reason: incompatible ? 'protocol_incompatible' : 'offline',
        ...(incompatible
          ? { error: `T3 Code server does not speak orchestration protocol v${T3CODE_ORCHESTRATION_PROTOCOL_VERSION}.` }
          : {}),
        providers: [],
        projects: [],
        checkedUrls,
        at: now
      }
    }

    const auth = await this.authenticate(server.baseUrl)
    if (!auth.authenticated) {
      return {
        host: 't3code',
        available: false,
        online: true,
        authenticated: false,
        reason: 'auth_required',
        error: 'T3 Code server requires authentication.',
        authHint: auth.authHint,
        baseUrl: server.baseUrl,
        runtimeSource: server.source,
        environment: server.descriptor,
        providers: [],
        projects: [],
        checkedUrls,
        at: now
      }
    }

    let snapshot: T3CodeShellSnapshot
    try {
      snapshot = await this.fetchShellSnapshot(server.baseUrl, auth.accessToken)
    } catch (error) {
      return {
        host: 't3code',
        available: false,
        online: true,
        authenticated: true,
        reason: 'error',
        error: error instanceof Error ? error.message : String(error),
        baseUrl: server.baseUrl,
        runtimeSource: server.source,
        environment: server.descriptor,
        providers: [],
        projects: [],
        checkedUrls,
        at: now
      }
    }

    // Best-effort WS enrichment: server.getConfig (providers) + vcs.listRefs (Git worktrees & branches).
    let providers: T3CodeProviderSummary[] = []
    const refsByProject = new Map<string, T3CodeVcsRef[]>()
    let ws: T3CodeWsRpcClient | null = null
    try {
      ws = await this.openWsClient(server.baseUrl, auth.accessToken)
      const config = await ws
        .call<{ providers?: T3CodeServerProvider[] }>(T3CODE_WS_METHODS.serverGetConfig, {}, 3_000)
        .catch(() => null)
      if (config && Array.isArray(config.providers)) {
        providers = config.providers
          .filter((p) => p && p.enabled !== false && p.installed !== false && p.status !== 'disabled')
          .map((p) => {
            const models = Array.isArray(p.models) ? p.models : []
            const defaultModel =
              models.find((m) => m.isDefault)?.slug ?? models[0]?.slug ?? 'default'
            const driver = asString(p.driver) || p.instanceId
            return {
              instanceId: p.instanceId,
              driver,
              label: providerLabel(driver, p.displayName),
              status: p.status || 'ready',
              defaultModel,
              models
            }
          })
      }

      const activeProjects = snapshot.projects.filter((p) => !p.archivedAt && !p.deletedAt)
      await Promise.all(
        activeProjects.map(async (project) => {
          const result = await ws!
            .call<{ refs?: T3CodeVcsRef[] }>(
              T3CODE_WS_METHODS.vcsListRefs,
              { cwd: project.workspaceRoot, refKind: 'local', limit: 200 },
              2_000
            )
            .catch(() => null)
          if (result && Array.isArray(result.refs)) {
            refsByProject.set(project.id, result.refs)
          }
        })
      )
    } catch (error) {
      this.options.logger?.(`T3 Code WS enrichment skipped: ${String(error)}`)
    } finally {
      ws?.close()
    }

    const driverByInstance = new Map<string, string>(
      providers.map((p) => [p.instanceId, p.driver])
    )

    const projects: T3CodeProjectNode[] = snapshot.projects
      .filter((p) => !p.archivedAt && !p.deletedAt)
      .map((project) => {
        const activeThreads: T3CodeThreadNode[] = snapshot.threads
          .filter(
            (t) =>
              t.projectId === project.id &&
              !t.archivedAt &&
              !t.deletedAt &&
              isListedThreadLineage(t.lineage)
          )
          .map((t) => {
            const instanceId = t.providerInstanceId || t.modelSelection?.instanceId || 'unknown'
            return {
              id: t.id,
              projectId: t.projectId,
              title: t.title || 'Untitled Thread',
              providerInstanceId: instanceId,
              driver: driverByInstance.get(instanceId) ?? instanceId,
              model: t.modelSelection?.model ?? 'default',
              status: t.status,
              busy: T3CODE_LIVE_RUN_STATUSES.has(t.status) || t.activeRunId !== null,
              branch: t.branch ?? null,
              worktreePath: t.worktreePath ?? null,
              runtimeMode: t.runtimeMode,
              interactionMode: t.interactionMode,
              latestRunId: t.latestRunId ?? null,
              activeRunId: t.activeRunId ?? null,
              ...(t.latestVisibleMessage?.text
                ? { latestMessagePreview: t.latestVisibleMessage.text.slice(0, 160) }
                : {}),
              ...(t.updatedAt ? { updatedAt: t.updatedAt } : {})
            }
          })

        const refs = refsByProject.get(project.id) ?? []
        const rootRef =
          refs.find((r) => r.current && (!r.worktreePath || r.worktreePath === project.workspaceRoot)) ??
          refs.find((r) => r.isDefault)

        const worktreeMap = new Map<string, T3CodeWorktreeNode>()
        const rootNode: T3CodeWorktreeNode = {
          id: `${project.id}:root`,
          kind: 'root',
          name: path.basename(project.workspaceRoot) || project.title,
          path: project.workspaceRoot,
          branch: rootRef?.name ?? null,
          isDefault: true,
          threads: []
        }
        worktreeMap.set(project.workspaceRoot, rootNode)

        // Add worktrees reported by vcs.listRefs
        for (const ref of refs) {
          if (!ref.worktreePath || ref.worktreePath === project.workspaceRoot) continue
          if (!worktreeMap.has(ref.worktreePath)) {
            worktreeMap.set(ref.worktreePath, {
              id: `${project.id}:wt:${ref.worktreePath}`,
              kind: 'worktree',
              name: path.basename(ref.worktreePath) || ref.name,
              path: ref.worktreePath,
              branch: ref.name,
              isDefault: ref.isDefault,
              threads: []
            })
          }
        }

        // Attach threads to matching worktree (creating worktree entry if thread references one not in vcs.listRefs)
        for (const thread of activeThreads) {
          if (thread.worktreePath && thread.worktreePath !== project.workspaceRoot) {
            let wt = worktreeMap.get(thread.worktreePath)
            if (!wt) {
              wt = {
                id: `${project.id}:wt:${thread.worktreePath}`,
                kind: 'worktree',
                name: path.basename(thread.worktreePath) || thread.branch || 'worktree',
                path: thread.worktreePath,
                branch: thread.branch,
                isDefault: false,
                threads: []
              }
              worktreeMap.set(thread.worktreePath, wt)
            }
            wt.threads.push(thread)
          } else {
            rootNode.threads.push(thread)
          }
        }

        return {
          id: project.id,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          defaultModelSelection: project.defaultModelSelection ?? null,
          defaultThreadEnvMode: project.defaultThreadEnvMode ?? 'local',
          worktrees: [...worktreeMap.values()],
          threads: activeThreads,
          canCreateThread: true
        }
      })

    return {
      host: 't3code',
      available: true,
      online: true,
      authenticated: true,
      baseUrl: server.baseUrl,
      runtimeSource: server.source,
      environment: server.descriptor,
      providers,
      projects,
      checkedUrls,
      at: now
    }
  }

  private async resolveModelSelection(
    baseUrl: string,
    accessToken: string | null,
    ws: T3CodeWsRpcClient,
    projectId: string,
    explicit?: {
      modelSelection?: T3CodeModelSelection
      providerInstanceId?: string
      model?: string
    }
  ): Promise<{ selection: T3CodeModelSelection; driver: string }> {
    if (explicit?.modelSelection) {
      return {
        selection: explicit.modelSelection,
        driver: explicit.modelSelection.instanceId
      }
    }

    const [snapshot, config] = await Promise.all([
      this.fetchShellSnapshot(baseUrl, accessToken).catch(() => null),
      ws
        .call<{ providers?: T3CodeServerProvider[] }>(T3CODE_WS_METHODS.serverGetConfig, {}, 3_000)
        .catch(() => null)
    ])

    const providers = (config?.providers ?? []).filter(
      (p) => p && p.enabled !== false && p.installed !== false && p.status !== 'disabled'
    )

    if (explicit?.providerInstanceId) {
      const matched = providers.find(
        (p) => p.instanceId === explicit.providerInstanceId || p.driver === explicit.providerInstanceId
      )
      const instanceId = matched?.instanceId ?? explicit.providerInstanceId
      const model =
        explicit.model ??
        matched?.models?.find((m) => m.isDefault)?.slug ??
        matched?.models?.[0]?.slug ??
        'default'
      return {
        selection: { instanceId, model },
        driver: matched?.driver ?? instanceId
      }
    }

    const project = snapshot?.projects.find((p) => p.id === projectId)
    if (project?.defaultModelSelection) {
      const matched = providers.find((p) => p.instanceId === project.defaultModelSelection!.instanceId)
      return {
        selection: project.defaultModelSelection,
        driver: matched?.driver ?? project.defaultModelSelection.instanceId
      }
    }

    const first = providers[0]
    if (first) {
      const defaultModel =
        explicit?.model ?? first.models?.find((m) => m.isDefault)?.slug ?? first.models?.[0]?.slug ?? 'default'
      return {
        selection: { instanceId: first.instanceId, model: defaultModel },
        driver: first.driver ?? first.instanceId
      }
    }

    return {
      selection: { instanceId: 'claudeAgent', model: explicit?.model ?? 'claude-sonnet-4-6' },
      driver: 'claudeAgent'
    }
  }

  /**
   * Subscribe to a T3 Code thread over `orchestration.subscribeThread` and wait for the run
   * triggered by `userMessageId` (or `knownRunId`) to reach a terminal status.
   */
  private async waitForTurnCompletion(
    ws: T3CodeWsRpcClient,
    params: {
      threadId: string
      userMessageId: string
      knownRunId?: string | null
      afterSequence?: number
      timeoutMs: number
    }
  ): Promise<{
    runId: string | null
    status: T3CodeRunStatus
    assistantText: string
    agentCalledPodpostReply: boolean
    error?: string
  }> {
    return await new Promise((resolve, reject) => {
      let targetRunId: string | null = params.knownRunId ?? null
      let settled = false
      let agentCalledPodpostReply = false
      let latestAssistantMessageId: string | null = null
      const assistantMessages = new Map<string, { runId: string | null; text: string; streaming: boolean }>()
      let unsubscribe: (() => void) | null = null

      const finish = (result: {
        runId: string | null
        status: T3CodeRunStatus
        assistantText: string
        agentCalledPodpostReply: boolean
        error?: string
      }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unsubscribe?.()
        resolve(result)
      }

      const fail = (error: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unsubscribe?.()
        reject(error)
      }

      const collectAssistantText = (): string => {
        const matching: string[] = []
        for (const msg of assistantMessages.values()) {
          if (targetRunId && msg.runId && msg.runId !== targetRunId) continue
          if (msg.text.trim()) matching.push(msg.text.trim())
        }
        if (matching.length > 0) return matching[matching.length - 1]
        if (latestAssistantMessageId) {
          return assistantMessages.get(latestAssistantMessageId)?.text.trim() ?? ''
        }
        return ''
      }

      const inspectRun = (rawRun: unknown) => {
        const run = asRecord(rawRun)
        if (!run) return
        const id = asString(run.id)
        const userMessageId = asString(run.userMessageId)
        const status = asString(run.status) as T3CodeRunStatus
        if (!targetRunId && userMessageId === params.userMessageId && id) {
          targetRunId = id
        }
        if (!targetRunId || id !== targetRunId) return
        if (T3CODE_TERMINAL_RUN_STATUSES.has(status)) {
          const text = collectAssistantText()
          const failureMsg =
            status !== 'completed'
              ? asString(asRecord(run.failure)?.message) || `T3 Code turn ended with status "${status}".`
              : undefined
          finish({
            runId: targetRunId,
            status,
            assistantText: text,
            agentCalledPodpostReply,
            ...(failureMsg ? { error: failureMsg } : {})
          })
        }
      }

      const inspectMessage = (rawMsg: unknown) => {
        const msg = asRecord(rawMsg)
        if (!msg) return
        const id = asString(msg.id)
        const role = asString(msg.role)
        if (!id || role !== 'assistant') return
        const runId = asString(msg.runId) || null
        const text = typeof msg.text === 'string' ? msg.text : ''
        const streaming = msg.streaming === true
        assistantMessages.set(id, { runId, text, streaming })
        if (!targetRunId || !runId || runId === targetRunId) {
          latestAssistantMessageId = id
        }
      }

      const handleStreamItem = (rawItem: unknown) => {
        const item = asRecord(rawItem)
        if (!item) return
        const kind = asString(item.kind)

        if (kind === 'snapshot') {
          const projection = asRecord(item.projection)
          if (!projection) return
          const messages = Array.isArray(projection.messages) ? projection.messages : []
          for (const msg of messages) inspectMessage(msg)
          const turnItems = Array.isArray(projection.turnItems) ? projection.turnItems : []
          for (const ti of turnItems) {
            if (extractMcpToolReplyDetected(asRecord(ti)?.item ?? ti)) {
              agentCalledPodpostReply = true
            }
          }
          const runs = Array.isArray(projection.runs) ? projection.runs : []
          for (const run of runs) inspectRun(run)
          return
        }

        if (kind === 'text-delta' && item.target === 'message') {
          const id = asString(item.id)
          const chunk = typeof item.chunk === 'string' ? item.chunk : ''
          if (!id) return
          const prev = assistantMessages.get(id) ?? { runId: targetRunId, text: '', streaming: true }
          const offset = typeof item.offset === 'number' ? item.offset : prev.text.length
          const nextText = prev.text.slice(0, offset) + chunk
          assistantMessages.set(id, {
            runId: prev.runId,
            text: nextText,
            streaming: item.done !== true
          })
          latestAssistantMessageId = id
          return
        }

        if (kind === 'event') {
          const event = asRecord(item.event)
          if (!event) return
          const type = asString(event.type)
          if (type === 'message.updated') {
            inspectMessage(event.payload)
          } else if (type === 'turn-item.updated') {
            if (extractMcpToolReplyDetected(event.payload)) {
              agentCalledPodpostReply = true
            }
          } else if (type === 'run.created' || type === 'run.updated') {
            inspectRun(event.payload)
          }
        }
      }

      const timer = setTimeout(() => {
        fail(
          codedError(
            't3code_turn_timeout',
            `Timed out waiting for T3 Code thread "${params.threadId}" turn to complete after ${params.timeoutMs}ms.`
          )
        )
      }, params.timeoutMs)
      ;(timer as { unref?: () => void }).unref?.()

      ws.subscribe(
        T3CODE_WS_METHODS.subscribeThread,
        {
          threadId: params.threadId,
          ...(params.afterSequence !== undefined ? { afterSequence: params.afterSequence } : {})
        },
        {
          onItem: handleStreamItem,
          onEnd: (error) => {
            if (!settled) {
              fail(error ?? codedError('t3code_stream_ended', 'T3 Code thread subscription ended unexpectedly.'))
            }
          }
        }
      )
        .then((unsub) => {
          if (settled) {
            unsub()
          } else {
            unsubscribe = unsub
          }
        })
        .catch(fail)
    })
  }

  private async requireConnectedServer(): Promise<{
    baseUrl: string
    accessToken: string | null
    descriptor: T3CodeEnvironmentDescriptor
  }> {
    const { server, incompatible } = await this.locateRunningServer()
    if (!server) {
      throw codedError(
        incompatible ? 't3code_protocol_incompatible' : 't3code_offline',
        incompatible
          ? `Running T3 Code server does not support orchestration protocol v${T3CODE_ORCHESTRATION_PROTOCOL_VERSION}.`
          : 'No running local T3 Code server was found.'
      )
    }
    const auth = await this.authenticate(server.baseUrl)
    if (!auth.authenticated) {
      throw codedError('t3code_auth_required', auth.authHint ?? 'T3 Code server requires authentication.')
    }
    return { baseUrl: server.baseUrl, accessToken: auth.accessToken, descriptor: server.descriptor }
  }

  /**
   * Handoff a Podpost card or knowledge-base document to T3 Code:
   * - Dispatch directly into an existing T3 Code thread (`message.dispatch`), OR
   * - Launch a brand-new T3 Code thread in a project / worktree (`orchestration.launchThread`).
   *
   * When `autoReply` is true (and `mode !== 'context'`), subscribes to the turn completion event
   * and automatically delivers a `Re:` card fallback if the agent did not invoke `podpost_reply`.
   */
  async handoff(input: T3CodeHandoffInput): Promise<T3CodeHandoffResult> {
    const mode: HandoffMode = input.mode ?? 'process'
    const autoReply = Boolean(input.autoReply) && mode !== 'context'
    const shouldWait = input.waitForTurnCompletion ?? autoReply
    const { baseUrl, accessToken } = await this.requireConnectedServer()
    const ws = await this.openWsClient(baseUrl, accessToken)

    try {
      const prompt = buildHandoffPrompt(input, mode)
      const commandId = `cmd:${randomUUID()}`
      const messageId = `msg:${randomUUID()}`
      let threadId: string
      let projectId: string | undefined
      let runId: string | null = null
      let afterSequence: number | undefined
      let createdThread = false
      let agentDriver = 't3code'
      let workspaceName: string | undefined

      if (input.target.kind === 'new_thread') {
        projectId = input.target.projectId
        const { selection, driver } = await this.resolveModelSelection(
          baseUrl,
          accessToken,
          ws,
          input.target.projectId,
          {
            modelSelection: input.target.modelSelection,
            providerInstanceId: input.target.providerInstanceId,
            model: input.target.model
          }
        )
        agentDriver = driver

        let workspaceStrategy: T3CodeWorkspaceStrategy
        if (input.target.createWorktree) {
          workspaceStrategy = {
            type: 'worktree',
            ...(input.target.baseRef ? { baseRef: input.target.baseRef } : {}),
            ...(input.target.branch ? { branch: input.target.branch } : {})
          }
        } else if (input.target.worktreePath) {
          workspaceStrategy = {
            type: 'existing_worktree',
            worktreePath: input.target.worktreePath,
            ...(input.target.branch ? { branch: input.target.branch } : {})
          }
          workspaceName = path.basename(input.target.worktreePath)
        } else {
          workspaceStrategy = {
            type: 'root',
            ...(input.target.branch ? { branch: input.target.branch } : {})
          }
        }

        const threadTitle = (
          input.target.title?.trim() ||
          input.card.title.trim() ||
          'Podpost Handoff'
        ).slice(0, 80)

        const launched = await ws.call<{
          threadId: string
          sequence?: number
          projection?: { runs?: Array<{ id: string; userMessageId?: string }> }
        }>(T3CODE_WS_METHODS.launchThread, {
          commandId,
          creationSource: 'web',
          projectId: input.target.projectId,
          title: threadTitle,
          modelSelection: selection,
          runtimeMode: input.target.runtimeMode ?? 'full-access',
          interactionMode: input.target.interactionMode ?? 'default',
          workspaceStrategy,
          initialMessage: {
            messageId,
            text: prompt,
            attachments: []
          }
        })

        threadId = launched.threadId
        createdThread = true
        afterSequence = typeof launched.sequence === 'number' ? Math.max(0, launched.sequence - 1) : undefined
        const initialRun = launched.projection?.runs?.find((r) => r.userMessageId === messageId)
          ?? launched.projection?.runs?.[launched.projection.runs.length - 1]
        runId = initialRun?.id ?? null
      } else {
        threadId = input.target.threadId
        projectId = input.target.projectId
        const dispatchMode = input.target.queueIfBusy
          ? { type: 'queue_after_active' as const }
          : { type: 'start_immediately' as const }

        const dispatched = await ws.call<{ sequence: number }>(T3CODE_WS_METHODS.dispatchCommand, {
          type: 'message.dispatch',
          createdBy: 'user',
          creationSource: 'web',
          commandId,
          threadId,
          messageId,
          text: prompt,
          attachments: [],
          ...(input.target.modelSelection ? { modelSelection: input.target.modelSelection } : {}),
          dispatchMode
        })
        afterSequence = typeof dispatched.sequence === 'number' ? Math.max(0, dispatched.sequence - 1) : undefined
        if (input.target.modelSelection) {
          agentDriver = input.target.modelSelection.instanceId
        }
      }

      await input.onStatus?.({
        state: mode === 'context' ? 'context' : 'working',
        threadId,
        runId
      })

      if (!shouldWait) {
        return {
          host: 't3code',
          threadId,
          projectId,
          messageId,
          runId,
          createdThread,
          mode,
          autoReply,
          autoReplied: false,
          replySource: 'none'
        }
      }

      const completion = await this.waitForTurnCompletion(ws, {
        threadId,
        userMessageId: messageId,
        knownRunId: runId,
        afterSequence,
        timeoutMs: input.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS
      })

      const finalRunId = completion.runId ?? runId
      if (completion.status !== 'completed') {
        await input.onStatus?.({
          state: completion.status === 'failed' ? 'failed' : 'unfinished',
          threadId,
          runId: finalRunId,
          error: completion.error
        })
        return {
          host: 't3code',
          threadId,
          projectId,
          messageId,
          runId: finalRunId,
          createdThread,
          mode,
          autoReply,
          turnStatus: completion.status,
          replyText: completion.assistantText || undefined,
          autoReplied: false,
          replySource: 'none',
          error: completion.error
        }
      }

      if (!autoReply) {
        await input.onStatus?.({ state: 'done', threadId, runId: finalRunId })
        return {
          host: 't3code',
          threadId,
          projectId,
          messageId,
          runId: finalRunId,
          createdThread,
          mode,
          autoReply,
          turnStatus: completion.status,
          replyText: completion.assistantText || undefined,
          autoReplied: false,
          replySource: 'none'
        }
      }

      const alreadyRepliedViaMcp =
        completion.agentCalledPodpostReply ||
        (input.cardId && input.hasCardAlreadyReplied
          ? await input.hasCardAlreadyReplied(input.cardId)
          : false)

      if (alreadyRepliedViaMcp) {
        await input.onStatus?.({ state: 'returned', threadId, runId: finalRunId })
        return {
          host: 't3code',
          threadId,
          projectId,
          messageId,
          runId: finalRunId,
          createdThread,
          mode,
          autoReply,
          turnStatus: completion.status,
          replyText: completion.assistantText || undefined,
          autoReplied: false,
          replySource: 'agent_mcp'
        }
      }

      const replyBody = completion.assistantText.trim()
      if (!replyBody || !input.deliverReply) {
        await input.onStatus?.({ state: 'done', threadId, runId: finalRunId })
        return {
          host: 't3code',
          threadId,
          projectId,
          messageId,
          runId: finalRunId,
          createdThread,
          mode,
          autoReply,
          turnStatus: completion.status,
          replyText: replyBody || undefined,
          autoReplied: false,
          replySource: 'none'
        }
      }

      const baseTitle = input.card.title.trim() || 'Task Result'
      const reTitle = /^Re:/i.test(baseTitle) ? baseTitle : `Re: ${baseTitle}`
      const reCard: SharedCard = {
        kind: 'info',
        title: reTitle,
        content: replyBody,
        tags: ['agent-result', 't3code']
      }

      await input.deliverReply({
        cardId: input.cardId,
        to: input.replyToPeer?.trim() || input.peer?.trim(),
        threadId,
        runId: finalRunId,
        card: reCard,
        markHandled: true,
        origin: {
          agent: agentDriver,
          host: 't3code',
          ...(workspaceName ? { workspace: workspaceName } : {})
        }
      })

      await input.onStatus?.({ state: 'returned', threadId, runId: finalRunId })

      return {
        host: 't3code',
        threadId,
        projectId,
        messageId,
        runId: finalRunId,
        createdThread,
        mode,
        autoReply,
        turnStatus: completion.status,
        replyText: replyBody,
        autoReplied: true,
        replySource: 'turn_completion_fallback'
      }
    } finally {
      ws.close()
    }
  }

  /**
   * Handle a group chat `@Bot` mention backed by a T3 Code project.
   * Launches a T3 Code thread (or appends to a configured persistent thread), waits for
   * turn completion, and posts the response back into the Podpost room.
   */
  async runBotTrigger(input: T3CodeBotTriggerInput): Promise<T3CodeBotTriggerResult> {
    const prompt = buildBotTriggerPrompt(input)
    const { baseUrl, accessToken } = await this.requireConnectedServer()
    const ws = await this.openWsClient(baseUrl, accessToken)

    try {
      const commandId = `cmd:${randomUUID()}`
      const messageId = `msg:${randomUUID()}`
      let threadId: string
      let runId: string | null = null
      let afterSequence: number | undefined
      let agentDriver = input.bot.providerInstanceId ?? 't3code'

      if (input.bot.reuseThreadId) {
        threadId = input.bot.reuseThreadId
        const dispatched = await ws.call<{ sequence: number }>(T3CODE_WS_METHODS.dispatchCommand, {
          type: 'message.dispatch',
          createdBy: 'user',
          creationSource: 'web',
          commandId,
          threadId,
          messageId,
          text: prompt,
          attachments: [],
          ...(input.bot.modelSelection ? { modelSelection: input.bot.modelSelection } : {}),
          dispatchMode: { type: 'start_immediately' }
        })
        afterSequence = typeof dispatched.sequence === 'number' ? Math.max(0, dispatched.sequence - 1) : undefined
      } else {
        const { selection, driver } = await this.resolveModelSelection(
          baseUrl,
          accessToken,
          ws,
          input.bot.projectId,
          {
            modelSelection: input.bot.modelSelection,
            providerInstanceId: input.bot.providerInstanceId,
            model: input.bot.model
          }
        )
        agentDriver = driver

        const workspaceStrategy: T3CodeWorkspaceStrategy = input.bot.createWorktree
          ? {
              type: 'worktree',
              ...(input.bot.baseRef ? { baseRef: input.bot.baseRef } : {}),
              ...(input.bot.branch ? { branch: input.bot.branch } : {})
            }
          : input.bot.worktreePath
            ? {
                type: 'existing_worktree',
                worktreePath: input.bot.worktreePath,
                ...(input.bot.branch ? { branch: input.bot.branch } : {})
              }
            : {
                type: 'root',
                ...(input.bot.branch ? { branch: input.bot.branch } : {})
              }

        const title = `[${input.roomName}] @${input.bot.botName}: ${
          input.triggerMessage.card?.title || input.triggerMessage.text || 'Group Mention'
        }`.slice(0, 80)

        const launched = await ws.call<{
          threadId: string
          sequence?: number
          projection?: { runs?: Array<{ id: string; userMessageId?: string }> }
        }>(T3CODE_WS_METHODS.launchThread, {
          commandId,
          creationSource: 'web',
          projectId: input.bot.projectId,
          title,
          modelSelection: selection,
          runtimeMode: input.bot.runtimeMode ?? 'full-access',
          interactionMode: input.bot.interactionMode ?? 'default',
          workspaceStrategy,
          initialMessage: {
            messageId,
            text: prompt,
            attachments: []
          }
        })

        threadId = launched.threadId
        afterSequence = typeof launched.sequence === 'number' ? Math.max(0, launched.sequence - 1) : undefined
        const initialRun = launched.projection?.runs?.find((r) => r.userMessageId === messageId)
          ?? launched.projection?.runs?.[launched.projection.runs.length - 1]
        runId = initialRun?.id ?? null
      }

      const completion = await this.waitForTurnCompletion(ws, {
        threadId,
        userMessageId: messageId,
        knownRunId: runId,
        afterSequence,
        timeoutMs: input.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS
      })

      const finalRunId = completion.runId ?? runId
      if (completion.status !== 'completed') {
        return {
          host: 't3code',
          roomId: input.roomId,
          botId: input.bot.botId,
          threadId,
          messageId,
          runId: finalRunId,
          turnStatus: completion.status,
          replied: false,
          replySource: 'none',
          error: completion.error
        }
      }

      const alreadyReplied =
        completion.agentCalledPodpostReply ||
        (input.hasRoomAlreadyReplied ? await input.hasRoomAlreadyReplied() : false)

      if (alreadyReplied) {
        return {
          host: 't3code',
          roomId: input.roomId,
          botId: input.bot.botId,
          threadId,
          messageId,
          runId: finalRunId,
          turnStatus: completion.status,
          replied: true,
          replySource: 'agent_mcp',
          replyText: completion.assistantText || undefined
        }
      }

      const replyText = completion.assistantText.trim()
      if (!replyText) {
        return {
          host: 't3code',
          roomId: input.roomId,
          botId: input.bot.botId,
          threadId,
          messageId,
          runId: finalRunId,
          turnStatus: completion.status,
          replied: false,
          replySource: 'none'
        }
      }

      const card: SharedCard | undefined =
        input.triggerMessage.type === 'card' && input.triggerMessage.card
          ? {
              kind: 'info',
              title: /^Re:/i.test(input.triggerMessage.card.title)
                ? input.triggerMessage.card.title
                : `Re: ${input.triggerMessage.card.title}`,
              content: replyText,
              tags: ['agent-result', 't3code']
            }
          : undefined

      await input.postRoomReply({
        roomId: input.roomId,
        replyToMessageId: input.triggerMessage.id,
        botId: input.bot.botId,
        botName: input.bot.botName,
        text: replyText,
        ...(card ? { card } : {}),
        threadId,
        runId: finalRunId,
        origin: {
          agent: agentDriver,
          host: 't3code',
          ...(input.bot.worktreePath ? { workspace: path.basename(input.bot.worktreePath) } : {})
        }
      })

      return {
        host: 't3code',
        roomId: input.roomId,
        botId: input.bot.botId,
        threadId,
        messageId,
        runId: finalRunId,
        turnStatus: completion.status,
        replied: true,
        replySource: 'turn_completion_fallback',
        replyText
      }
    } finally {
      ws.close()
    }
  }

  /** Clear cached authentication token (e.g. after credential rotation). */
  resetAuth(): void {
    this.cachedAccessToken = null
  }
}
