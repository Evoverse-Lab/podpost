// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { JsonValue } from 'orca/worker'
import type { AttachmentInfo, AttachmentSpec } from './attachment-types'

export type BackendKind = 'lite'

export interface BackendCapabilities {
  dm: boolean
  cards: boolean
  attachments: boolean
  rooms: boolean
  botTriggers: boolean
  hiddenConversations: boolean
  /** Sent history is available on other devices under the same Podpost account. */
  selfCopy: boolean
  knowledge: boolean
  archives: boolean
  inviteRegister: boolean
  /** Compatibility flag. Podpost stores one message for both participants, so this is false. */
  selfCopySplit: boolean
}

/** The Podpost endpoint, without credentials. */
export type BackendConfig = { backend: BackendKind; serverUrl: string }

export type SessionTestInput = { url: string }
export type SessionLoginInput = SessionTestInput & { username: string; password: string }
export type SessionRegisterInput = SessionLoginInput & { inviteCode: string }

/** Public status for the optional knowledge service. The credential is never returned. */
export type HindsightStatus = {
  configured: boolean
  connected: boolean
  url: string | null
  hasApiKey: boolean
  bankCount?: number
  lastError?: string | null
}

/** Null backend means the Podpost server is unconfigured. */
export type SessionBackendState = (BackendConfig | { backend: null; serverUrl?: never }) & {
  /** Knowledge and archives reflect the saved Hindsight configuration. */
  capabilities: BackendCapabilities
}

/** Server-advertised client version guidance for upgrade banners and minimum version enforcement. */
export type ClientVersionPolicy = {
  minVersion?: string
  recommendedVersion?: string
  upgradeMessage?: string
  downloadUrl?: string
}

export type SessionState = SessionBackendState & {
  username: string | null
  /** Null means the host has not allowed a conclusive Podpost credential read yet. */
  hasToken: boolean | null
  ws: WsState
  /** Redacted reason the credential could not be read. */
  tokenError?: string
  syncError?: string
  tokenStore: 'keyring' | 'plaintext'
  hindsight: HindsightStatus
  /** Installed client version (e.g. '0.5.1'). */
  clientVersion?: string
  /** Optional server-provided upgrade guidance. */
  clientVersionPolicy?: ClientVersionPolicy
  /** Non-empty when a 426 upgrade_required error was observed on a send/request. */
  upgradeRequiredMessage?: string
}

export const CREDENTIALS_MISSING = '登录凭据已失效，请重新填写'
export const CREDENTIALS_UNAVAILABLE = '暂时无法读取登录凭据，请检查插件授权。授权恢复后会自动重连。'

export function credentialNotice(username: string | null, hasToken: boolean | null): string {
  if (hasToken === null) return CREDENTIALS_UNAVAILABLE
  return username && !hasToken ? CREDENTIALS_MISSING : ''
}

/** Live connection state of the Podpost SSE stream. */
export type WsState = 'connected' | 'connecting' | 'disconnected'

export type SharedCard = { kind?: 'info' | 'todo'; title: string; content: string; tags: string[] }
export type Assignment = {
  workspaceId: string
  agent: string
  prompt: string
  threadId: string
  cardId?: string
  autoSend?: boolean
  /** When set, create a workspace in this project first and launch the agent there. */
  projectId?: string
  /** Name for that new workspace; the host picks one when empty. */
  newWorkspaceName?: string
}
export type PrivateTask = Assignment & {
  terminalId: string
  state: string
  at: number
  owner: string
  /** Plugin-generated id; the agent writes its result to `.ctx-desk/result-<taskId>.md`. */
  taskId?: string
  /** Absolute path of the workspace, for resolving the result file. */
  workspacePath?: string
  /** Title of the card the task came from, for `Re: …` in the result. */
  cardTitle?: string
  /** True once the result was sent (or a draft created): never send twice. */
  resultHandled?: boolean
}
export type Handled = { at: number }
/** Why a handoff failed, when its error text says so. Local only; never published. */
export type FailureKind = 'policy' | 'api' | 'other'
export type ReviewDraft = {
  handled?: Handled
  id: string
  version: number
  owner: string
  to: string
  agent: string
  request: string
  terminalId: string
  at: number
  card: SharedCard
  /** A failed handoff's reason, so 待审批 names it instead of only 「未完成」. */
  failureKind?: FailureKind
  /** The raw error behind that reason, shown folded under the conclusion. */
  failureError?: string
}
export type Work = { tasks: PrivateTask[]; drafts: ReviewDraft[]; handledDrafts?: ReviewDraft[] }

export type PublicTarget = { agent?: string; workspaceName?: string; host?: string }
export type CardStatus = PublicTarget & {
  cardId: string
  by: string
  state: 'received' | 'working' | 'stalled' | 'done' | 'returned' | 'unfinished' | 'failed' | 'context' | 'handled'
  at: number
}

/** Who produced a message: an agent CLI acting as its owner. */
export type MessageOrigin = {
  /** Agent CLI name, e.g. 'claude'. */
  agent: string
  /** Short machine name. */
  host: string
  /** Workspace name, when the agent reported one. */
  workspace?: string
}

/** A lease one agent holds on a received card; expired leases are never shown. */
export type CardClaim = {
  agent: string
  host: string
  /** Milliseconds since the epoch. */
  expiresAt: number
}

/** What the settings page tells an agent operator. Never carries the token. */
export type AgentSetupInfo = {
  /** Podpost's standalone MCP backend. */
  backend: BackendKind
  url: string
  agent: string
  host: string
  workspace?: string
}

export type McpEntryKind = 'agent' | 'bot'
export type McpEntryState = 'needs_consent' | 'managed' | 'existing' | 'inherited' | 'manual' | 'conflict' | 'failed'
export type McpEntryStatus = {
  id: string
  kind: McpEntryKind
  label: string
  state: McpEntryState
  managedByPodpost?: boolean
  canToggle?: boolean
  code?: string
  detail?: string
  configPath?: string
  errorKind?: 'dir_missing' | 'config_corrupt' | 'cli_failed' | 'conflict' | 'other'
  manualHint?: string
}

export type McpTargetState = 'ready' | 'needs_node' | 'needs_link' | 'needs_consent' | 'offline' | 'busy' | 'partial'
export type McpTargetStatus = {
  environmentId: string
  name: string
  isLocal: boolean
  sshAlias?: string
  /** Last connection state reported by Orca for the matching SSH target, when available. */
  connected?: boolean
  remoteUser?: string
  auto: boolean
  installedVersion?: string
  bundledVersion: string
  restartHint?: string
  node?: { path: string; version: string }
  account: 'absent' | 'synced' | 'pending_clear' | 'unknown'
  /** The recorded remote cleanup scope when account is pending_clear. */
  pendingClearMode?: 'account' | 'remove'
  entries: McpEntryStatus[]
  state: McpTargetState
  error?: { code: string; message: string }
}

/** Paths offered to the user before a local install or automatic sync. */
export type McpLocalPreview = {
  homePrefix: string
  consentId: string
  mode: 'once' | 'auto'
  runtimePath: string
  accountPath: string
  configPaths: string[]
}

export type McpRemotePreview = {
  consentId: string
  environmentId: string
  name: string
  sshAlias: string
  remoteUser: string
  node?: { path: string; version: string }
  willSyncAccount: boolean
  willRegisterAgents: string[]
  manualAgents: string[]
  mode: 'once' | 'auto'
}

/** A complete settings snapshot. Unknown optional fields are omitted from IPC. */
export type McpState = {
  localAuto: boolean
  bundledVersion: string
  launcherPath: string
  targets: McpTargetStatus[]
}

/** One chat message in a thread with a colleague. */
export type ChatMessage = {
  id: string
  /** The colleague's username: every message with them shares one thread. */
  threadId: string
  /** Sender username; `system` for status lines the plugin inserts itself. */
  from: string
  to: string
  type: 'text' | 'card' | 'system'
  /** type=text: the message body. */
  text?: string
  /** type=card: a shared-context card. */
  card?: SharedCard
  /** type=system: e.g. agent status changes. */
  systemText?: string
  /** Milliseconds since the epoch. */
  at: number
  read: boolean
  handled?: Handled
  remoteStatus?: CardStatus
  peerRead?: boolean
  /** Mine only: sending until storage is confirmed, then sent; failed keeps the error. */
  sendState?: 'sending' | 'sent' | 'failed'
  /** Optional status from older cached messages. Podpost stores a single shared message. */
  selfCopyPending?: boolean
  /** Optional delivery checkpoint from older cached messages. */
  recipientStored?: true | 'confirmed'
  /** Why the send failed, for the retry affordance. */
  sendError?: string
  attachments?: string[]
  uploadPercent?: number
  /** Present when an agent CLI, not a person's client, sent it. */
  origin?: MessageOrigin
  /** A received card's agent lease; absent or null when no agent holds it. */
  claim?: CardClaim | null
}

/** A Hindsight memory bank. */
export type Bank = { id: string; name: string; description?: string; count?: number; canWrite?: boolean }

/** A Hindsight document or an excerpt returned by semantic recall. */
export type KbMemory = {
  /** Document ID, or the memory ID when hasDocument is false. */
  id: string
  bank: string
  /** Document metadata title, first-line Markdown heading, or ID. */
  title: string
  /** Short preview for the list; the full content arrives via `kb.get`. */
  snippet: string
  /** Full document body; only set by `kb.get`. */
  content?: string
  /** False for recall results without a source document ID. */
  hasDocument?: false
  tags: string[]
  /** Milliseconds since the epoch, 0 when the server gave no timestamp. */
  at: number
  /** Full document detail, when provided by Hindsight. */
  documentMetadata?: Record<string, JsonValue>
  updatedAt?: number
  memoryUnitCount?: number
}

/** A local workspace that can host the identity terminal. */
export type OrcaIdentityInfo = {
  /** Selector accepted by `--worktree`, e.g. 'id:folder:<id>'. */
  selector: string
  name: string
  /** True for a bot home folder (from `worktree ps`). */
  botHome: boolean
}

/** Where the `orca` CLI was found. */
export type OrcaCliInfo = {
  bin: string
  source: 'setting' | 'command' | 'env' | 'derived' | 'app' | 'common' | 'path' | 'missing'
  found: boolean
}

/** What the settings page shows about the Orca side: identity workspace and CLI path. */
export type OrcaSettings = {
  identity: OrcaIdentityInfo | null
  workspaces: OrcaIdentityInfo[]
  cli: OrcaCliInfo
  /** Candidates that failed the identity check, with the reason. */
  skipped?: { bin: string; source: OrcaCliInfo['source']; reason: string }[]
  /** The saved manual path and whether it passed the identity check. */
  manual?: { bin: string; valid: boolean; reason?: string }
  /** Why no identity workspace can be used, when none. */
  error?: string
  /** 设置页的「系统通知」开关；缺省视为开。 */
  notifications?: boolean
}

/** One document page, with tag counts for the filter chips. */
export type KbPage = {
  items: KbMemory[]
  /** Total matching the active filters, or null when it is unknown. */
  total: number | null
  /** Whether another page exists. */
  hasMore: boolean
  /** Tags seen across a recent sample, most common first, for the filter chips. */
  tags: { tag: string; count: number }[]
}

// ── Orca bridge contract (frozen 2026-12-10) ─────────────────────────────────
// Cards go to Orca-managed agents through the orca CLI: a bot takes a handoff, or
// an orchestration worker is started. The plugin holds one real Orca terminal in
// the Bots home as its identity, so replies and worker reports have a mailbox.
// Terminal typing (agent.deliver) stays as a fallback.

/** Where a node lives: this computer, or a paired Orca server by its saved name. */
export type OrcaHost = { kind: 'local' } | { kind: 'remote'; environment: string }

export type OrcaInstalledAgent = { id: string; name: string; default?: boolean }
export type OrcaAgentsResult = { environment: string; worktree?: string; agents: OrcaInstalledAgent[]; stale?: boolean; error?: string }

export type OrcaAgentNode = {
  /** agent CLI id, e.g. 'claude', 'codex'. */
  agent: string
  state: 'working' | 'blocked' | 'waiting' | 'done' | 'idle'
  title?: string
  /** Live terminal handle; only these can take the terminal fallback. */
  terminalId: string | null
  /** Orca address of the agent session (orca_session_id:… or term_…), when it has one. */
  handle?: string
  /** True for an orchestration worker (no typing target). */
  worker: boolean
}

export type OrcaWorkspaceNode = {
  /** Selector accepted by `--worktree`, e.g. 'id:<repo>::<path>' or 'id:folder:<id>'. */
  selector: string
  /** The machine this workspace was listed from; remote worktrees need `--on`. */
  host?: OrcaHost
  name: string
  branch: string | null
  path: string
  kind: 'worktree' | 'folder'
  agents: OrcaAgentNode[]
}

export type OrcaProjectNode = {
  /** repoId; null groups folder workspaces that belong to no project. */
  id: string | null
  name: string
  workspaces: OrcaWorkspaceNode[]
}

/** One of a bot's chats: the id `--chat <id>` takes, so a card can land in it. */
export type OrcaBotChat = {
  /** Chat id, the only thing `--chat` accepts. */
  id: string
  title: string
  /** True for the bot's Home chat, the default landing spot. */
  home: boolean
}

export type OrcaBotNode = {
  /** Bot name as `--to bot:<name>` takes it. */
  name: string
  purpose?: string
  /** The bot's underlying agent CLI, for its icon. */
  agent: string
  host: OrcaHost
  /** True for the bot this plugin runs under. */
  self: boolean
  projects: OrcaProjectNode[]
  /** Existing chats from `bot chats`; absent when the list could not be read. */
  chats?: OrcaBotChat[]
}

/** Workspaces under no bot still show, grouped by project. */
export type OrcaTree = {
  bots: OrcaBotNode[]
  unowned: OrcaProjectNode[]
  /** Paired servers that did not answer in time; their bots are absent. */
  unreachable: string[]
  at: number
}

/** A card handed to an Orca-managed agent, tracked until it reports. */
export type HandoffMode = 'process' | 'context'
export type KbHandoffOptions = {
  kbSource?: { bankId: string; bankName: string; docId: string; docTitle: string }
  replyToPeer?: string
}
export type CardHandoffInput = KbHandoffOptions & {
  threadId: string
  card: SharedCard
  cardId?: string
  note?: string
  autoSend?: boolean
  mode?: HandoffMode
}
export type OrcaHandoff = {
  mode?: HandoffMode
  roomId?: string
  replyToMessageId?: string
  botTriggerId?: string
  senderBotId?: string
  id: string
  /** Source chat for a DM handoff, or the caller's reference for a KB handoff. */
  threadId: string
  cardId?: string
  cardTitle: string
  target:
    | { kind: 'bot'; bot: string; host: OrcaHost; chat?: string }
    | { kind: 'agent'; handle: string; workspaceName: string; agent: string; host: OrcaHost }
    | { kind: 'worker'; workspace: string; workspaceName: string; agent: string; host?: OrcaHost }
  /** bot: messageId of the send; worker: dispatchId. */
  ref: string
  state: 'sent' | 'working' | 'done' | 'failed' | 'stalled'
  /** Plain text of the bot reply or worker result, once known. */
  result?: string
  error?: string
  /** Set on failure: a target-model refusal or an API error gets its own panel label. */
  failureKind?: FailureKind
  autoSend: boolean
  at: number
  updatedAt: number
} & KbHandoffOptions

// Shared room model. Transport contracts live in docs/lite-rooms-protocol.md.
export const BOT_TRIGGER_TTL_MS = 600_000
export const BOT_TRIGGER_LEASE_MS = 300_000
export const BOT_TRIGGER_RENEW_MS = 60_000
export const BOT_RATE_LIMIT_MAX = 5
export const BOT_RATE_LIMIT_WINDOW_MS = 60_000
export const ROOM_CARD_CLAIM_MS = 600_000
export const ROOM_PAGE_MAX = 100

export type RoomType = 'group' | 'thread'
export type HumanMember = {
  kind: 'human'
  id: string
  username: string
  role: 'creator' | 'member'
  addedBy: string
  joinedAt: number
}
export type BotHostRef =
  | { kind: 'local'; deviceId: string; hostName: string }
  | { kind: 'remote'; environment: string }
export type RoomBotInput = { botName: string; host: BotHostRef; agent: string; autoTrigger?: boolean }
export type BotMember = RoomBotInput & {
  kind: 'bot'
  id: string
  owner: string
  autoTrigger: boolean
  addedBy: string
  joinedAt: number
}
export type RoomMember = HumanMember | BotMember
export type Mention =
  | { kind: 'human'; id: string; username: string }
  | { kind: 'bot'; id: string; owner: string; botName: string }
  | { kind: 'all' }
export type CardAssignees = 'all' | string[]
export type RoomCardCloseState = {
  status: 'open' | 'closed'
  closedBy?: string
  closedAt?: number
  reopenedBy?: string
  reopenedAt?: number
}
export type Room = {
  id: string
  roomType: RoomType
  name: string
  createdBy: string
  createdAt: number
  updatedAt: number
  lastMessageAt: number
  lastSeq: number
  revision: number
  preview: string
  dissolvedAt?: number | null
  rootCardId?: string
  rootCardStatus?: RoomCardCloseState['status']
  members: RoomMember[]
  myReadSeq: number
  unreadCount: number
  hasUnreadMention: boolean
  hasPendingCard: boolean
  /** Whether the room contains any card, regardless of its handling or close state. */
  hasCards?: boolean
  lastCardTitle?: string
  /** Open, assigned to-do cards from others that the viewer has not handled. */
  openTodoCount?: number
}
export type RoomCardState = {
  close: RoomCardCloseState
  statuses: (CardStatus & { participantId: string; note?: string })[]
  claim?: (CardClaim & { by: string; at: number }) | null
  myHandled?: Handled | null
}
export type RoomMessage = {
  id: string
  roomId: string
  seq: number
  from: string
  mentions?: Mention[]
  replyTo?: string
  attachments?: string[]
  origin?: MessageOrigin & { botName?: string }
  triggerDepth: number
  at: number
  pendingBotTriggers?: BotTriggerRecord[]
} & (
  | { senderKind: 'human'; senderBotId?: never }
  | { senderKind: 'bot'; senderBotId: string }
) & (
  | { type: 'text' | 'system'; text: string; card?: never; cardState?: never }
  | { type: 'card'; card: SharedCard & { assignees: CardAssignees }; cardState: RoomCardState; text?: never }
)
export type BotTriggerRecord = {
  id: string
  roomId: string
  messageId: string
  botId: string
  owner: string
  requestedBy: string
  status: 'pending' | 'pending_approval' | 'claimed' | 'running' | 'done' | 'failed' | 'rejected' | 'expired'
  claimedByDevice?: string
  leaseUntil?: number
  replyMessageId?: string
  error?: string
  createdAt: number
  updatedAt: number
}
export type BotAutoTriggerSettings = { autoTrigger: boolean }
export type PresenceBot = { name: string; hostKey: string; agent: string }
export type RoomPresence = { online: Record<string, { devices: number; bots: string[] }> }
export type HiddenPreferenceEntry = { hidden: boolean; at: number; action: 'hide' | 'unhide' | 'message' }
export type HiddenPreferenceSnapshot = { entries: Record<string, HiddenPreferenceEntry> }
export type LiteRoomEvents = {
  room_updated: { roomId: string; revision: number; removed?: true }
  room_message: { roomId: string; messageId: string; seq: number }
  room_card_state: { roomId: string; cardId: string }
  room_trigger: { roomId: string; triggerId: string }
  room_presence: { roomId: string }
  hidden_updated: HiddenPreferenceSnapshot
}
export type BotTriggerQuery = {
  roomId?: string
  status?: BotTriggerRecord['status']
  limit?: number
  cursor?: string
}
export type BotTriggerPage = { triggers: BotTriggerRecord[]; nextCursor: string | null }

type RoomRef = { roomId: string }
type RoomCardRef = RoomRef & { cardId: string }
type RoomTriggerRef = RoomRef & { triggerId: string }
export type RoomListQuery = { roomType?: RoomType; unreadOnly?: boolean; cursor?: string; limit?: number }
export type RoomListPage = { rooms: Room[]; nextCursor: string | null }
export type RoomMessagesQuery = RoomRef & { limit?: number } & (
  | { afterSeq?: number; beforeSeq?: never }
  | { beforeSeq: number; afterSeq?: never }
)
export type RoomMessagePage = { messages: RoomMessage[]; hasMore: boolean }
type RoomSendInput = { id: string; mentions?: Mention[]; replyTo?: string; files?: AttachmentSpec[] }
export type RoomCardInput = RoomSendInput & { card: SharedCard; assignees?: CardAssignees }
export type RoomCreateInput = RoomRef & { usernames: string[]; bots?: RoomBotInput[] } & (
  | { roomType: 'group'; name: string; rootCard?: never }
  | { roomType: 'thread'; name?: string; rootCard: RoomCardInput }
)
type RoomResult = { room: Room }
type RoomMessageResult = { message: RoomMessage }

declare module 'orca' {
  interface PluginRequests {
    /** Conversation keys are dm:<peer username> or room:<roomId>. Values are hidden-at timestamps in ms. */
    'conversations.hidden': { input: undefined; output: { hidden: Record<string, number> } }
    'conversations.hide': { input: { key: string }; output: { hidden: Record<string, number> } }
    'conversations.unhide': { input: { key: string }; output: { hidden: Record<string, number> } }
    'rooms.list': { input: RoomListQuery; output: RoomListPage }
    'rooms.get': { input: RoomRef; output: RoomResult }
    'rooms.create': { input: RoomCreateInput; output: RoomResult }
    'rooms.rename': { input: RoomRef & { name: string }; output: RoomResult }
    'rooms.convertToGroup': { input: RoomRef; output: RoomResult }
    'rooms.dissolve': { input: RoomRef; output: { ok: true } }
    'rooms.addMembers': { input: RoomRef & { usernames: string[] }; output: RoomResult }
    'rooms.removeMember': { input: RoomRef & { username: string }; output: RoomResult }
    'rooms.leave': { input: RoomRef; output: { ok: true } }
    'rooms.addBot': { input: RoomRef & { bot: RoomBotInput }; output: RoomResult }
    'rooms.removeBot': { input: RoomRef & { botId: string }; output: RoomResult }
    'rooms.setBotConfig': { input: RoomRef & { botId: string; autoTrigger: boolean }; output: RoomResult }
    'rooms.messages': { input: RoomMessagesQuery; output: RoomMessagePage }
    'rooms.send': { input: RoomRef & RoomSendInput & { text: string }; output: RoomMessageResult }
    'rooms.sendCard': { input: RoomRef & RoomCardInput; output: RoomMessageResult }
    'rooms.markRead': { input: RoomRef & { upToSeq: number }; output: { myReadSeq: number } }
    'rooms.cardMarkHandled': { input: RoomCardRef & { handled: boolean }; output: RoomMessageResult }
    'rooms.cardClose': { input: RoomCardRef; output: RoomMessageResult }
    'rooms.cardReopen': { input: RoomCardRef; output: RoomMessageResult }
    /** Archives a room card in a selected Hindsight bank. */
    'rooms.cardArchive': { input: RoomCardRef & { bank: string }; output: { ok: true } }
    /** Archives the visible messages of a card thread in a selected Hindsight bank. */
    'rooms.threadArchive': { input: RoomRef & { bank: string }; output: { ok: true } }
    'rooms.botTriggers': { input: BotTriggerQuery; output: BotTriggerPage }
    'rooms.botApprove': { input: RoomTriggerRef; output: { trigger: BotTriggerRecord } }
    'rooms.botReject': { input: RoomTriggerRef; output: { trigger: BotTriggerRecord } }
    'rooms.botSettings': { output: BotAutoTriggerSettings }
    'rooms.setBotSettings': { input: BotAutoTriggerSettings; output: BotAutoTriggerSettings }
    'rooms.presence': { input: RoomRef; output: RoomPresence }
    /** Bot → project → workspace → agent, local and paired servers. Cached ≥30s. */
    'orca.tree': { input: { refresh?: boolean }; output: OrcaTree }
    /** Installed, enabled launch targets for this environment and optional worktree. */
    'orca.agents': { input: { environment?: string; worktree?: string; force?: boolean }; output: OrcaAgentsResult }
    /** Hand a card to a bot: into the selected chat, or a new one when no chat is given. */
    'orca.handoffBot': {
      input: CardHandoffInput & { bot: string; host: OrcaHost; chat?: string }
      output: OrcaHandoff
    }
    /** Hand a card to one existing agent session by its Orca handle. */
    'orca.handoffAgent': {
      input: CardHandoffInput & { handle: string; workspaceName: string; agent: string; host: OrcaHost }
      output: OrcaHandoff
    }
    /** Whether a direct handoff can start now: Orca needs a live sender terminal. */
    'orca.canHandoff': { output: { ok: boolean; reason?: string } }
    /** Start an orchestration worker on a workspace with the card as its spec. */
    'orca.startWorker': {
      input: CardHandoffInput & { workspace: string; workspaceName: string; agent: string; host?: OrcaHost }
      output: OrcaHandoff
    }
    /** Handoffs made from this plugin, newest first. */
    'orca.handoffs': { output: { handoffs: OrcaHandoff[] } }
    /** The Podpost account, SSE state, and independent Hindsight status. */
    'session.logout': { output: { ok: true } }
    'session.get': { output: SessionState }
    'session.login': { input: SessionLoginInput; output: { ok: true; username: string } }
    'session.register': { input: SessionRegisterInput; output: { ok: true; username: string } }
    'session.test': { input: SessionTestInput; output: { ok: true; api: number; capabilities?: BackendCapabilities } }
    'session.reconnect': { output: { ok: true } }
    /** Re-read stored credentials and return the current session. */
    'session.reloadToken': { input: undefined; output: SessionState }
    'hindsight.get': { input: void; output: HindsightStatus }
    'hindsight.test': {
      input: { url: string; apiKey?: string; useSavedApiKey?: boolean }
      output: { ok: boolean; bankCount?: number; error?: string }
    }
    'hindsight.configure': {
      input: { url: string; apiKey?: string; keepSavedApiKey?: boolean }
      output: SessionState
    }
    'hindsight.disconnect': { input: void; output: SessionState }
    /** What an agent operator calls Podpost with: backend, URL, agent and host, never the token. */
    'agent.info': { output: AgentSetupInfo }
    'mcp.status': { input: { refresh?: boolean }; output: McpState }
    'mcp.localPreview': { input: { mode: 'once' | 'auto' }; output: McpLocalPreview }
    'mcp.syncLocal': { input: { consentId: string }; output: McpState }
    'mcp.setAutoInstall': { input: { enabled: boolean; consentId?: string }; output: McpState }
    'mcp.uninstallLocal': { input: undefined; output: McpState }
    'mcp.remotePreview': { input: { environmentId: string; sshAlias?: string; mode: 'once' | 'auto' }; output: McpRemotePreview }
    'mcp.syncRemote': { input: { environmentId: string; sshAlias?: string; consentId: string }; output: McpState }
    'mcp.setRemoteAuto': { input: { environmentId: string; enabled: boolean; sshAlias?: string; consentId?: string }; output: McpState }
    'mcp.removeRemote': { input: { environmentId: string }; output: McpState }
    'mcp.retryRemoteClear': { input: { environmentId: string }; output: McpState }
    'mcp.toggleBot': { input: { environmentId: string; botName: string; enabled: boolean }; output: McpState }
    /** Public member usernames, minus me, sorted. */
    'peers.list': { output: { peers: string[] } }
    /** Every stored chat message (all threads) plus the total unread count. */
    'chat.page': { input: { after?: string }; output: { messages: ChatMessage[]; next?: string } }
    'chat.list': { output: { messages: ChatMessage[]; unread: number } }
    /** Marks every message of one thread read. */
    'chat.markRead': { input: { threadId: string; upTo?: string }; output: { ok: true } }
    /** Pulls missed Podpost messages into the threads. */
    'chat.recall': { output: { added: number } }
    /** Explicitly discards a failed outgoing message from the durable outbox. */
    'chat.discard': { input: { id: string }; output: { ok: true } }
    /** Retries storing one failed outgoing message; the same id keeps it idempotent. */
    'chat.retry': { input: { id: string }; output: { ok: true } }
    /** Stages a local attachment part for a later Podpost send. */
    'attachment.stage': { input: { owner: string; id: string; part: number; data: string }; output: { ok: true } }
    'attachment.read': { input: { messageId: string; id: string; part?: number }; output: { info: AttachmentInfo } | { data: string } }
    'message.send': {
      input: { to: string; text: string; id?: string; files?: AttachmentSpec[] }
      output: { ok: true; notified: boolean; memoryId: string | null }
    }
    'card.statusSettings': { output: { details: boolean } }
    'card.setStatusSettings': { input: { details: boolean }; output: { ok: true } }
    'card.markHandled': { input: { id: string; handled: boolean }; output: { ok: true } }
    'card.archive': { input: { id: string; bank: string }; output: { ok: true } }
    'card.send': { input: { to: string; card: SharedCard; id?: string }; output: { ok: true; notified: boolean; memoryId: string | null } }
    'work.list': { output: Work }
    'draft.save': { input: { id: string; version: number; card: SharedCard }; output: ReviewDraft }
    /** Sends the draft's card to its colleague and clears it from 待审批. A failed send keeps it. */
    'draft.approve': { input: { id: string; version: number }; output: { ok: true; memoryId: string | null } }
    /** Takes a draft back for revision: clears it from 待审批 without sending. */
    'draft.reject': { input: { id: string; version: number }; output: { ok: true } }
    /** The panel reports whether it is visible and which thread is open, so the worker can
     *  skip desktop notifications for the thread the person is already watching. */
    'presence.update': { input: { visible: boolean; thread: string }; output: { ok: true } }
    /** Identity terminal workspace and the `orca` CLI in use, for the settings page. */
    'orca.settings': { output: OrcaSettings }
    /** Chooses the identity workspace, a path to the `orca` CLI and/or the 系统通知 switch. */
    'orca.saveSettings': { input: { workspace?: string; bin?: string; notifications?: boolean }; output: { ok: true } }
    /** Runs `orca status --json` with the CLI in use; the settings page shows the result. */
    'orca.testCli': { output: { ok: boolean; command: string; output: string } }
    /** Lists every knowledge bank visible to the Hindsight credential, with description and entry count
     *  when the server provides them. */
    'kb.banks': { output: { banks: Bank[] } }
    /** Recalls memories from the selected Hindsight bank in server relevance order. */
    'kb.search': { input: { query: string; bank?: string }; output: { items: KbMemory[] } }
    /** One page of Hindsight documents. Tags and dates filter the visible documents. */
    'kb.page': {
      input: { bank?: string; tags?: string[]; start?: string; end?: string; offset?: number; limit?: number }
      output: KbPage
    }
    /** Reads one Hindsight document's full content. */
    'kb.get': { input: { bank: string; id: string }; output: { memory: KbMemory | null } }
    /** A colleague's locally generated avatar; null lets the panel draw its own fallback. */
    'avatar.get': { input: { name: string }; output: { dataUrl: string | null } }
    /** Types a card into an agent's terminal. `enter` defaults to false, so it only
     *  fills the input and the person decides when to submit. */
    'terminal.send': {
      input: { terminalId: string; text: string; enter?: boolean; cardId?: string; target?: PublicTarget }
      output: { accepted: boolean }
    }
  }
  interface PluginPanelEvents {
    'mcp.changed': McpState
    'conversations.changed': { hidden: Record<string, number> }
    'rooms.changed': { owner: string }
    'room.messages.changed': { owner: string; roomId: string }
    'room.presence.changed': { owner: string; roomId: string; presence: RoomPresence }
    /** Posted whenever the Podpost SSE connection state changes. */
    'ws.status': { state: WsState }
    'work.changed': { owner: string }
    /** Also invalidates the session snapshot when Hindsight status or capabilities change. */
    'session.changed': { username: string }
    /** Posted whenever any thread changes (new message, recall merge, marked read). */
    'chat.invalidated': { owner: string }
    'chat.changed': { messages: ChatMessage[]; unread: number }
    /** A handoff changed state (sent → working → done/failed/stalled). */
    'orca.handoff.changed': OrcaHandoff
    /** The cached tree changed (background activity filled in, or a refresh landed). */
    'orca.tree.changed': OrcaTree
  }
}
