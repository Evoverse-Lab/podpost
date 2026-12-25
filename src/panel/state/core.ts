import { t } from '../i18n'
// The panel's single store: every screen reads `s`, every action writes it and asks
// the shell to redraw. No DOM here, so the interaction rules stay separate from paint.
import type {
  BackendCapabilities,
  BackendKind,
  ClientVersionPolicy,
  HindsightStatus,
  Bank,
  KbHandoffOptions,
  ChatMessage,
  HandoffMode,
  McpState,
  KbMemory,
  OrcaHandoff,
  OrcaHost,
  OrcaTree,
  SharedCard,
  Work,
  WsState
} from '../../protocol'
import { withoutUndefined, type PluginBridge } from '../bridge'
import { ConversationsStore, type primaryTabs } from './conversations'
import { RoomsStore } from './rooms'
import type { RoomEditor } from './participants'
import type { RoomPresence } from '../../protocol'
import { ChatStore } from './chat'
import { initialKbState, KbStore } from './kb'
import { SettingsStore } from './settings'
import { HindsightStore, unconfiguredHindsight } from './hindsight'
import { McpStore } from './mcp'
import { UiStore } from './ui'
import { OrcaStore } from './orca'
import { ReviewStore } from './review'
import { SessionStore } from './session'

import type { AgentSelection } from './agent-selection'

export type Tab = (typeof primaryTabs)[number]['value']

const blankWork = (): Work => ({ tasks: [], drafts: [] })

export type Editor = {
  room?: RoomEditor
  replyTo?: string
  to: string
  origin: Tab
  nextTab?: Tab
  draft?: { id: string; version: number; agent: string; request: string; at: number; card: SharedCard }
  card: SharedCard
  tags: string
  dirty: boolean
  preview: boolean
  leaving: boolean
  error: string
  busy: boolean
}

/** Where an assign form will hand its card: one bot (optionally one of its chats), or a
 *  new worker on a workspace. */
export type AssignTarget =
  | { kind: 'bot'; bot: string; host: OrcaHost; chat?: string; chatTitle?: string }
  | { kind: 'agent'; id: string; handle?: string; workspace: string; workspaceName: string; agent: string; host: OrcaHost }
  | { kind: 'workspace'; selector: string; name: string; host?: OrcaHost }

export type KbAssignSource = { kind: 'kb'; kbSource: NonNullable<KbHandoffOptions['kbSource']>; card: SharedCard }

export type Assign = {
  source?: KbAssignSource
  to: string
  prompt: string
  original?: string
  card?: SharedCard
  /** Chat message the card came from, so the worker attaches its snapshot. */
  cardId?: string
  /** Picked in the hierarchy; null until the person chooses. */
  target?: AssignTarget
  agents: AgentSelection
  mode?: HandoffMode
  autoSend: boolean
  busy: boolean
  error: string
}

/** A select inside a confirmation dialog; its value lives in the dialog's state. */
export type DialogField = {
  key: string
  label: string
  value: string
  options: { value: string; label: string }[]
}

export type Dialog = {
  agents?: AgentSelection
  onWorkspace?: (value: string) => void
  roomId?: string
  title: string
  body: string
  /** A quieter line under the body, e.g. what Orca does and does not track. */
  note?: string
  confirmLabel: string
  /** A second, clearly-worded action such as 「发送并回车」. */
  secondaryLabel?: string
  tone: 'primary' | 'danger'
  fields?: DialogField[]
  toggle?: { label: string; checked: boolean }
  busy: boolean
  error: string
  run(): Promise<void>
  runSecondary?: () => Promise<void>
  /** Runs when `run` throws, before the dialog shows the error: the caller can turn the
   *  same dialog into a fallback action instead of closing and losing the reason. */
  onError?: (error: unknown) => void
}

export type Toast = { id: number; text: string; tone: 'ok' | 'error'; undo?: () => void }

export type State = {
  tab: Tab
  peer: string
  query: string
  username: string
  backend?: BackendKind | null
  serverUrl?: string
  capabilities?: BackendCapabilities
  hindsight: HindsightStatus
  hasToken: boolean | null
  tokenError: string
  tokenBusy: boolean
  ws: WsState
  tokenStore: 'keyring' | 'plaintext'
  initial: boolean
  initError: string
  peers: string[]
  peersBusy: boolean
  peersError: string
  messages: ChatMessage[]
  work: Work
  workBusy: boolean
  workError: string
  editor: Editor | null
  assign: Assign | null
  /** The Orca hierarchy behind the assign page and the drop sheet. */
  tree: OrcaTree | null
  treeBusy: boolean
  treeError: string
  /** Projects the person folded or unfolded by hand, by `projectKey`. */
  projectCollapsed: Record<string, boolean>
  /** Handoffs this panel started, newest first; shown under their cards. */
  handoffs: OrcaHandoff[]
  texts: Record<string, string>
  cards: Record<string, SharedCard>
  sendErrors: Record<string, string>
  sending: Record<string, boolean>
  /** How many messages of each thread the thread view shows. */
  visibleCounts: Record<string, number>
  kbBanks: Bank[]
  kbBanksBusy: boolean
  kbBanksError: string
  kbFilter: string
  kbBank: Bank | null
  kbQuery: string
  kbResults: KbMemory[] | null
  kbSearchBusy: boolean
  kbSearchError: string
  kbItems: KbMemory[]
  /** Server-reported total, or null when `list_memories` gives none. */
  kbTotal: number | null
  kbHasMore: boolean
  kbTags: { tag: string; count: number }[]
  kbActiveTags: string[]
  /** Server-side created_at lower bound: all, 7, 30 or 90 days. */
  kbRange: 'all' | '7' | '30' | '90'
  kbPage: number
  kbBrowseBusy: boolean
  kbBrowseError: string
  kbDoc: KbMemory | null
  kbDocBusy: boolean
  kbDocError: string
  kbPeer: string
  alert: { from: string; id?: string } | null
  dialog: Dialog | null
  toast: Toast | null
  draftBusy: string
  settingsBusy: boolean
  accountSyncError: string
  settingsError: string
  settingsSaved: boolean
  clientVersion: string
  clientVersionPolicy: ClientVersionPolicy | null
  upgradeRequiredMessage: string
  upgradeDismissedVersion: string
  /** Seeded DiceBear avatars as data URLs, fetched by the worker. */
  /** `null` remembers a failed fetch so the panel does not retry every redraw. */
  avatars: Record<string, string | null>
}

const initialState = (): State => ({
  hindsight: unconfiguredHindsight,
  tab: 'chat',
  peer: '',
  query: '',
  username: '',
  hasToken: false,
  tokenError: '',
  tokenBusy: false,
  ws: 'disconnected',
  tokenStore: 'keyring',
  initial: true,
  initError: '',
  peers: [],
  peersBusy: false,
  peersError: '',
  messages: [],
  work: blankWork(),
  workBusy: true,
  workError: '',
  editor: null,
  assign: null,
  tree: null,
  treeBusy: false,
  treeError: '',
  projectCollapsed: {},
  handoffs: [],
  texts: {},
  cards: {},
  sendErrors: {},
  sending: {},
  visibleCounts: {},
  ...initialKbState(),
  alert: null,
  dialog: null,
  toast: null,
  draftBusy: '',
  settingsBusy: false,
  accountSyncError: '',
  settingsError: '',
  settingsSaved: false,
  clientVersion: '',
  clientVersionPolicy: null,
  upgradeRequiredMessage: '',
  upgradeDismissedVersion: '',
  avatars: {}
})

export class DeskState {
  readonly s: State = initialState()
  readonly ui: UiStore
  readonly conversations: ConversationsStore
  readonly rooms: RoomsStore
  readonly chat: ChatStore
  readonly session: SessionStore
  readonly review: ReviewStore
  readonly orca: OrcaStore
  readonly kb: KbStore
  readonly settings: SettingsStore
  readonly hindsight: HindsightStore
  readonly mcp: McpStore

  constructor(
    private readonly api: PluginBridge,
    private readonly notify: () => void,
    /** True from the press to the release; the Orca store queues tree pushes meanwhile. */
    private readonly holding: () => boolean = () => false
  ) {
    this.conversations = new ConversationsStore(this)
    this.rooms = new RoomsStore(this)
    this.ui = new UiStore(this)
    this.chat = new ChatStore(this)
    this.session = new SessionStore(this)
    this.review = new ReviewStore(this)
    this.orca = new OrcaStore(this)
    this.kb = new KbStore(this)
    this.hindsight = new HindsightStore(this)
    this.settings = new SettingsStore(this)
    this.mcp = new McpStore(this)
  }

  /** True while a card is held; used to defer tree pushes until the release. */
  get isHolding(): boolean {
    return this.holding()
  }

  // ------------------------------------------------------------------
  // Plumbing

  update(mutate: (state: State) => void, render = true): void {
    mutate(this.s)
    if (render) this.notify()
  }

  request<T>(name: string, input?: unknown, timeoutMs?: number): Promise<T> {
    // The host rejects any request whose input is not plain JSON: an `undefined`
    // property (an omitted optional field) fails the whole call.
    return this.api.request(name, withoutUndefined(input), timeoutMs ? { timeoutMs } : undefined) as Promise<T>
  }

  get accountKey(): string {
    const { username, backend, serverUrl } = this.s
    return backend ? JSON.stringify([backend, serverUrl, username]) : username
  }

  key(peer: string, replyTo?: string): string {
    return JSON.stringify(replyTo ? [this.accountKey, peer, replyTo] : [this.accountKey, peer])
  }

  /** Fetches any colleague avatar not seen yet; plugin frames have no network, so the
   *  worker turns each into a data URL and the row redraws when it lands. */

  /** One thread's messages, oldest first, plus my private system lines. */

  // ------------------------------------------------------------------
  // Navigation

  // ------------------------------------------------------------------
  // Session and sync

  setup(): void {
    const on = (name: string, handler: (payload: never) => void) => this.api.on(name, handler)
    on('mcp.changed', (state: McpState) => this.mcp.changed(state))
    on('conversations.changed', (event: { hidden: Record<string, number> }) => this.conversations.changed(event))
    on('rooms.changed', (event: { owner: string }) => {
      if (event.owner === this.s.username) void this.rooms.refresh()
    })
    on('room.messages.changed', (event: { owner: string; roomId: string }) => {
      if (event.owner === this.s.username) this.rooms.changed(event.roomId)
    })
    on('room.presence.changed', (event: { owner: string; roomId: string; presence: RoomPresence }) => {
      if (event.owner === this.s.username && event.roomId === this.rooms.activeRoomId) this.rooms.setPresence(event.presence)
    })
    on('ws.status', (payload: { state: WsState }) => this.session.onStatus(payload.state))
    on('chat.invalidated', (payload: { owner: string }) => {
      if (payload.owner === this.s.username) void this.session.refreshMessages().catch(() => this.ui.toast(t('消息刷新失败'), 'error'))
    })
    on('chat.changed', (payload: { messages: ChatMessage[] }) => this.session.onMessages(payload.messages))
    on('work.changed', (payload: { owner: string }) => {
      if (payload.owner === this.s.username) void this.review.loadWork()
    })
    on('session.changed', () => {
      this.mcp.resetView()
      void this.session.load()
    })
    on('orca.handoff.changed', (handoff: OrcaHandoff) => this.orca.upsertHandoff(handoff))
    on('orca.tree.changed', (tree: OrcaTree) => this.orca.applyTree(tree))
    void this.session.load()
    // The panel asks for the hierarchy once when it opens; the refresh button passes refresh.
    void this.orca.loadTree()
  }

  /** Validates and stores the settings form, then reloads the session. */

  /** Marks the open thread read; reports presence so desktop notifications skip it. */

  // ------------------------------------------------------------------
  // Messages

  /** Types card text into one agent's terminal; `enter` is off unless explicitly asked. */

  // ------------------------------------------------------------------
  // Card editor

  /** The card as the editor fields read now, normalized the way the worker stores it. */

  // ------------------------------------------------------------------
  // 待审批

  /** Returns a draft to the person's own editor for revision, without sending it. */

  /** Saves the editor's current text as the draft's newest version, then approves that. */

  /** Returns a draft to the editor for revision, without sending it. */

  // ------------------------------------------------------------------
  // Orca hierarchy and handoffs

  /** The rendered hierarchy, or null before the first answer arrives. */

  /** Loads the tree once when the panel opens; `refresh` asks Orca to skip its cache. */

  /** Folds or unfolds one project; the explicit choice outlives a refresh. */

  /** Opens several projects at once: the unowned group held during a drag. */

  /** Newest state of one handoff, replacing what the panel already shows. */

  /** Hands a card to one bot; the same card can also be handed to a worker. */

  /** Starts an Orca-orchestrated worker on a workspace with the card as its spec. */

  // ------------------------------------------------------------------
  // Assignment

  /** The card an assign form carries: the attached one, or the prompt as a todo card. */

  // ------------------------------------------------------------------
  // Knowledge base

  /** `YYYY-MM-DD` lower bound for the current range, in the person's own time zone. */

  /** One real page of the open bank: filters and offset go to `list_memories`. */

  // ------------------------------------------------------------------
  // Dialogs

  /** Remembers a dialog select without a redraw, so the native control keeps its value. */

  /** Same for the dialog's auto-send switch. */

}
