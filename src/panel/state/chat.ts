import { t } from '../i18n'
// Messages and threads: the colleague list, one thread's messages, the composer and
// sending. Owns no DOM; every change goes through the store's update.
import type { ChatMessage, PublicTarget, SharedCard } from '../../protocol'
import { PanelAttachments } from './attachments'
import { problem } from '../bridge'
import type { DeskState } from './core'

export class ChatStore {
  private peerEpoch = 0
  private peersRequest?: Promise<void>
  private historyRequest?: Promise<void>
  private peersLoaded = false
  private historyFailed = false
  private retries = new Set<string>()
  private draftIds = new Map<string, { payload: string; id: string }>()

  readonly attachments: PanelAttachments
  constructor(private readonly core: DeskState) { this.attachments = new PanelAttachments(core) }

  /** The owner changed: a load already in flight must not land on the new owner's chat. */
  invalidate(): void {
    this.invalidateRefresh()
    this.attachments.clear()
  }

  invalidateRefresh(): void {
    this.peerEpoch++
    this.peersRequest = this.historyRequest = undefined
    this.peersLoaded = this.historyFailed = false
  }

  private refreshGuard() {
    const { peerEpoch } = this
    const account = this.core.accountKey
    return () => peerEpoch === this.peerEpoch && account === this.core.accountKey && this.core.s.hasToken === true
  }

  publicMessages(): ChatMessage[] {
    const me = this.core.s.username
    return this.core.s.messages.filter((item) => item.type !== 'system' && (item.from === me || item.to === me))
  }

  thread(peer: string): ChatMessage[] {
    const me = this.core.s.username
    return this.core.s.messages
      .filter((item) =>
        item.threadId === peer &&
        (item.type === 'system' ? item.to === me : item.from === me || item.to === me)
      )
      .sort((left, right) => left.at - right.at)
  }

  text(peer: string): string {
    return this.core.s.texts[this.core.key(peer)] ?? ''
  }

  type(peer: string, text: string): void {
    this.core.update((s) => {
      s.texts = { ...s.texts, [this.core.key(peer)]: text }
    }, false)
  }

  private textSubmissionId(key: string, text: string): string {
    const existing = this.draftIds.get(key)
    if (existing && existing.payload === text) return existing.id
    const id = crypto.randomUUID()
    this.draftIds.set(key, { payload: text, id })
    return id
  }

  async send(to: string): Promise<void> {
    const key = this.core.key(to)
    const raw = this.text(to)
    const selection = this.attachments.selection(to)
    if (this.attachments.preparing(to) || (!raw.trim() && !selection) || this.core.s.sending[key] || this.core.s.ws !== 'connected') return
    this.core.update((s) => {
      s.sending = { ...s.sending, [key]: true }
      s.sendErrors = { ...s.sendErrors, [key]: '' }
    })
    try {
      if (selection) await this.attachments.send(this.core.s.username, to, raw.trim(), selection)
      else {
        const trimmed = raw.trim()
        const id = this.textSubmissionId(key, trimmed)
        await this.core.request('message.send', { to, text: trimmed, id }, 60000)
        this.draftIds.delete(key)
      }
      if (this.core.s.texts[key] === raw) this.core.update((s) => { s.texts = { ...s.texts, [key]: '' } })
    } catch (error) {
      this.core.update((s) => { s.sendErrors = { ...s.sendErrors, [key]: problem(error) } })
    } finally {
      this.attachments.staging.delete(key)
      this.core.update((s) => { s.sending = { ...s.sending, [key]: false } })
    }
  }

  sendCard(to: string, card: SharedCard, id?: string) {
    return this.core.request<{ memoryId: string | null }>('card.send', { to, card, ...(id ? { id } : {}) }, 60000)
  }

  /** Retries storing one failed outgoing message; the same id keeps it idempotent. */
  retrying(id: string) { return this.retries.has(this.core.key(id)) }

  async retryMessage(id: string): Promise<void> {
    const key = this.core.key(id)
    if (this.retries.has(key)) return
    this.retries.add(key)
    this.core.update(() => {})
    try {
      await this.core.request('chat.retry', { id })
    } catch (error) {
      if (key === this.core.key(id)) this.core.ui.toast(problem(error), 'error')
    } finally {
      this.retries.delete(key)
      this.core.update(() => {})
    }
  }

  async sendToTerminal(terminalId: string, text: string, enter: boolean, cardId?: string, target?: PublicTarget): Promise<void> {
    const result = await this.core.request<{ accepted: boolean }>('terminal.send', { terminalId, text, enter, cardId, target })
    if (!result.accepted) throw new Error(t('终端未接收卡片'))
  }

  refresh(): Promise<void> {
    if (!this.core.s.hasToken) return Promise.resolve()
    const peers = this.loadPeers()
    void this.recallHistory()
    return peers
  }

  /** A reconnect gets one chance to recover a failed fetch, even if one is still running. */
  recoverRefresh(): void {
    const current = this.refreshGuard()
    const connected = () => current() && this.core.s.ws === 'connected'
    void Promise.resolve(this.peersRequest).then(() => {
      if (connected() && !this.peersLoaded) void this.loadPeers()
    })
    void Promise.resolve(this.historyRequest).then(() => {
      if (connected() && this.historyFailed) void this.recallHistory()
    })
  }

  private loadPeers(): Promise<void> {
    if (this.peersRequest) return this.peersRequest
    const current = this.refreshGuard()
    this.peersRequest = this.core.request<{ peers: string[] }>('peers.list').then(({ peers }) => {
      if (!current()) return
      this.peersLoaded = true
      this.core.update(s => { s.peers = peers })
    }).catch(error => {
      if (!current()) return
      this.peersLoaded = false
      this.core.update(s => { s.peersError = problem(error) })
    }).finally(() => {
      if (!current()) return
      this.peersRequest = undefined
      this.core.update(s => { s.peersBusy = false })
    })
    this.core.update((s) => {
      s.peersBusy = true
      s.peersError = ''
    })
    return this.peersRequest
  }

  private recallHistory(): Promise<void> {
    if (this.historyRequest) return this.historyRequest
    const current = this.refreshGuard()
    this.historyRequest = this.core.request('chat.recall', undefined, 60_000).then(() => {
      if (current()) this.historyFailed = false
    }).catch(error => {
      if (!current()) return
      this.historyFailed = true
      this.core.ui.toast(t('消息刷新失败') + ' · ' + problem(error), 'error')
    }).finally(() => {
      if (current()) this.historyRequest = undefined
    })
    return this.historyRequest
  }

  open(peer: string): void {
    this.core.rooms.close(false)
    this.core.update((s) => {
      s.peer = peer
      s.tab = 'chat'
      if (s.alert?.from === peer) s.alert = null
    })
    this.core.session.confirm(true)
    this.core.session.reportPresence()
  }

  back(): void {
    this.core.rooms.archives.dismiss()
    this.core.update((s) => {
      s.peer = ''
    })
    this.core.session.reportPresence()
  }
}
