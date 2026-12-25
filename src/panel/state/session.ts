// The connection and unread side of the store: session load/save, tabs, presence, the
// mark-read receipt and the new-message alert.
import type { BackendCapabilities, ChatMessage, SessionState, WsState } from '../../protocol'
import { problem } from '../bridge'
import type { DeskState, Tab } from './core'

export class SessionStore {
  private visible = true
  private receipt = ''
  private loadEpoch = 0
  private sessionResolved = false
  private messagesEpoch = 0
  private lastIncoming = 0
  private lastPresence = ''

  constructor(private readonly core: DeskState) {}

  get isVisible() { return this.visible }
  supports(feature: keyof BackendCapabilities): boolean {
    const { backend, capabilities } = this.core.s
    if (this.loadEpoch > 0 && !this.sessionResolved) return false
    return backend !== null && capabilities?.[feature] !== false
  }

  get canArchive() { return this.supports('knowledge') && this.supports('archives') }

  setVisible(visible: boolean): void {
    this.visible = visible
    this.reportPresence()
    if (visible) { this.confirm(true); void this.core.rooms.refresh() }
  }

  choose(tab: Tab): void {
    if (this.core.s.backend === null) return
    if (tab === 'kb' && !this.supports('knowledge')) tab = 'chat'
    const { editor, assign } = this.core.s
    if (editor?.busy || assign?.busy) return
    if (editor?.dirty) {
      this.core.review.updateEditor({ leaving: true, nextTab: tab })
      return
    }
    if (editor?.room) this.core.rooms.keepCard(false)
    else if (editor) this.core.review.closeEditor()
    if (assign) this.core.orca.cancelAssign()
    this.core.conversations.botContact = null
    this.core.ui.menu = ''
    this.core.ui.reviewing = false
    this.core.settings.resetView()
    if (tab !== 'settings') this.core.hindsight.resetView()
    this.core.rooms.archives.dismiss()
    if (this.core.rooms.group) this.core.rooms.close(false)
    this.core.update((s) => {
      s.tab = tab
    })
    this.confirm(true)
    this.reportPresence()
    if (tab === 'kb' && !this.core.s.kbBanks.length && !this.core.s.kbBanksBusy && !this.core.s.kbBanksError) void this.core.kb.kbLoadBanks()
    if (tab === 'settings' && this.core.rooms.enabled) void this.core.rooms.settings()
    if (tab === 'settings') {
      void this.core.settings.statusDetails()
      if (!this.core.mcp.loading) void this.core.mcp.load()
    }
    if (tab === 'settings' && !this.core.settings.orca && !this.core.settings.orcaBusy) void this.core.settings.loadOrca()
    if (tab === 'settings' && !this.core.settings.agent && !this.core.settings.agentBusy) void this.core.settings.loadAgent()
  }

  dismissAlert(): void {
    this.core.update((s) => {
      s.alert = null
    })
  }

  dismissUpgrade(version: string): void {
    this.core.update((s) => {
      s.upgradeDismissedVersion = version
    })
  }

  private resetAccount(): void {
    this.core.rooms.reset()
    this.core.conversations.reset()
    this.core.ui.menu = ''
    this.core.ui.reviewing = false
    this.core.settings.resetAccount()
    this.core.s.toast = null
    this.core.s.query = ''
    this.core.kb.invalidateBanks()
    this.core.mcp.resetAccount()
    this.core.s.dialog = null
    this.core.chat.invalidate()
    this.core.review.invalidate()
    this.lastIncoming = 0
    this.receipt = ''
    this.lastPresence = ''
    this.messagesEpoch++
    this.core.update((s) => {
      s.settingsSaved = false
      s.peer = ''
      s.assign = null
      s.editor = null
      s.messages = []
      s.peers = []
      s.work = { tasks: [], drafts: [] }
      s.workBusy = true
      s.workError = ''
      s.peersError = ''
      s.peersBusy = false
      s.handoffs = []
      s.draftBusy = ''
      s.visibleCounts = {}
      s.alert = null
    }, false)
  }

  async reloadToken(): Promise<void> {
    const { s } = this.core
    if (s.hasToken !== null || s.tokenBusy) return
    const epoch = this.loadEpoch
    this.core.update(state => { state.tokenBusy = true })
    try {
      const session = await this.core.request<SessionState>('session.reloadToken')
      // A session event or account change may have overtaken the request.
      await this.load(epoch === this.loadEpoch ? session : undefined)
    } catch (error) {
      if (epoch === this.loadEpoch) this.core.update(state => { state.tokenError = problem(error) })
    } finally {
      this.core.update(state => { state.tokenBusy = false })
    }
  }

  async load(snapshot?: SessionState, options?: { refreshKnowledge?: boolean; showMessages?: boolean }): Promise<void> {
    const epoch = ++this.loadEpoch
    this.core.update((s) => {
      s.initError = ''
      s.initial = true
    })
    try {
      const session = snapshot ?? await this.core.request<SessionState>('session.get')
      if (epoch !== this.loadEpoch) return
      const { s } = this.core
      const recovered = s.hasToken !== true && session.hasToken === true
      const reconnected = s.ws !== 'connected' && session.ws === 'connected'
      const lostCredentials = s.hasToken === true && session.hasToken !== true
      const finishedSetup = s.backend === null && !!session.backend && session.hasToken === true
      const username = session.username ?? ''
      const changedAccount = s.username !== username || s.backend !== session.backend || s.serverUrl !== session.serverUrl
      const hadKnowledge = this.supports('knowledge')
      const hadArchives = this.canArchive
      const changedHindsight = s.hindsight.configured !== session.hindsight.configured ||
        s.hindsight.url !== session.hindsight.url || s.hindsight.hasApiKey !== session.hindsight.hasApiKey
      const hindsightRecovered = !s.hindsight.connected && session.hindsight.connected
      this.sessionResolved = true
      const prompt = session.username && session.hasToken === false &&
        (session.username !== s.username || s.hasToken !== false)
      if (changedAccount) this.resetAccount()
      else if (lostCredentials) this.core.chat.invalidateRefresh()
      this.core.update((s) => {
        s.username = username
        s.backend = session.backend
        s.serverUrl = session.serverUrl
        s.capabilities = session.capabilities
        s.hindsight = session.hindsight
        s.accountSyncError = session.syncError ?? ''
        s.hasToken = session.hasToken
        if (lostCredentials) s.peersBusy = false
        s.tokenError = session.tokenError ?? ''
        s.ws = session.ws
        s.tokenStore = session.tokenStore ?? 'keyring'
        s.clientVersion = session.clientVersion ?? s.clientVersion
        s.clientVersionPolicy = session.clientVersionPolicy ?? null
        s.upgradeRequiredMessage = session.upgradeRequiredMessage ?? ''
        if (!changedAccount) {
          if (options?.refreshKnowledge || changedHindsight || (hadKnowledge && !this.supports('knowledge'))) this.core.kb.invalidateBanks()
          if (options?.refreshKnowledge || changedHindsight || (hadArchives && !this.canArchive)) this.core.rooms.archives.clear()
          if (!s.hasToken || !s.username || !this.supports('rooms')) this.core.rooms.reset()
        }
        if (options?.showMessages) {
          this.core.rooms.close(false)
          s.peer = ''
        }
        if (options?.showMessages || finishedSetup || (s.tab === 'kb' && !this.supports('knowledge'))) s.tab = 'chat'
      }, false)
      if (changedAccount) this.core.settings.resetConnection()
      if (changedAccount || changedHindsight) this.core.hindsight.resetDraft()
      this.core.update(() => {})
      if (session.backend === null) return
      void this.core.conversations.load()
      if (session.hasToken && username && this.supports('rooms')) void this.core.rooms.initialize()
      if ((hindsightRecovered || changedHindsight || changedAccount || options?.refreshKnowledge) &&
        s.tab === 'kb' && this.supports('knowledge')) this.core.kb.refreshUnavailable()
      if (recovered && s.tab === 'contacts' && (s.treeError || !s.tree) && !s.treeBusy) void this.core.orca.loadTree(true)
      if (session.hasToken && (changedAccount || recovered)) void this.core.chat.refresh()
      else if (session.hasToken && reconnected) this.core.chat.recoverRefresh()
      if (prompt) this.choose('settings')
      await this.refreshMessages(false)
      if (epoch !== this.loadEpoch) return
      if (this.core.s.tab === 'settings') {
        void this.core.settings.statusDetails()
        if (!this.core.mcp.state && !this.core.mcp.loading) void this.core.mcp.load()
      }
      this.confirm()
      void this.core.review.loadWork()
      void this.core.orca.loadHandoffs()
    } catch (error) {
      if (epoch === this.loadEpoch) this.core.update((s) => { s.initError = problem(error) })
    } finally {
      if (epoch === this.loadEpoch) this.core.update((s) => { s.initial = false })
    }
  }

  async refreshMessages(notify = true) {
    const epoch = ++this.messagesEpoch
    const owner = this.core.accountKey
    const messages = new Map<string, ChatMessage>()
    const cursors = new Set<string>()
    let after: string | undefined
    do {
      const page: {messages: ChatMessage[]; next?: string} = await this.core.request('chat.page', { after })
      if (epoch !== this.messagesEpoch || owner !== this.core.accountKey) return
      for (const message of page.messages) messages.set(message.id, message)
      if (page.next && (cursors.has(page.next) || !page.messages.length)) break
      if (page.next) cursors.add(page.next)
      after = page.next
    } while (after)
    const values = [...messages.values()]
    this.core.update(s => { s.messages = values })
    this.core.review.confirmReplies()
    this.trackIncoming(values, notify)
    this.confirm()
  }

  async reconnect(): Promise<void> {
    await this.core.request('session.reconnect', undefined, 30_000)
    await this.load()
  }

  confirm(force = false): void {
    this.core.rooms.confirm()
    const s = this.core.s
    if (!this.visible || s.tab !== 'chat' || !s.peer || s.assign || s.editor?.origin === 'chat') return
    const message = s.messages
      .filter((item) => item.type !== 'system' && item.from === s.peer && item.to === s.username)
      .sort((left, right) => right.at - left.at)[0]
    if (!message) return
    const key = this.core.key(s.peer) + message.id
    if (!force && this.receipt === key) return
    this.receipt = key
    void this.core.request('chat.markRead', { threadId: s.peer, upTo: message.id }).catch(() => {
      if (this.receipt === key) this.receipt = ''
    })
  }

  private trackIncoming(messages: ChatMessage[], alert: boolean): void {
    const me = this.core.s.username
    const newest = messages
      .filter((item) => item.to === me && item.from !== me && item.type !== 'system')
      .sort((left, right) => right.at - left.at)[0]
    if (!newest) return
    if (alert && !newest.handled && newest.at > this.lastIncoming && newest.threadId !== this.core.s.peer) {
      this.core.update((s) => { s.alert = { from: newest.threadId, id: newest.id } })
    }
    if (newest.at > this.lastIncoming) this.lastIncoming = newest.at
  }

  reportPresence(force = false): void {
    const s = this.core.s
    if (s.backend === null) return
    const current = this.core.rooms.activeRoomId ? 'room:' + this.core.rooms.activeRoomId : s.peer
    const thread = s.tab === 'chat' && !s.assign && !s.editor?.origin.startsWith('chat') ? current : ''
    const key = `${this.visible}:${thread}`
    if (!force && key === this.lastPresence) return
    this.lastPresence = key
    void this.core.request('presence.update', { visible: this.visible, thread }).catch(() => {
      this.lastPresence = ''
    })
  }

  /** ws.status: a reconnect re-sends the presence and read receipt. */
  onStatus(state: WsState): void {
    const reconnected = this.core.s.ws !== 'connected' && state === 'connected'
    this.core.update((s) => {
      s.ws = state
    })
    if (state !== 'connected') this.core.rooms.setPresence(undefined)
    if (state === 'connected') {
      if (reconnected && this.core.s.hasToken) this.core.chat.recoverRefresh()
      this.core.review.confirmReplies()
      void this.core.rooms.refresh()
      if (this.core.rooms.active) void this.core.rooms.sync()
      this.reportPresence(true)
      this.confirm(true)
    }
  }

  /** chat.changed: replace the messages, raise the alert and mark the open thread read. */
  onMessages(messages: ChatMessage[]): void {
    this.messagesEpoch++
    this.core.update((s) => {
      s.messages = messages
      if (s.alert && messages.some(item => item.id === s.alert?.id && item.handled)) s.alert = null
    })
    this.core.review.confirmReplies()
    this.trackIncoming(messages, true)
    this.confirm()
  }
}
