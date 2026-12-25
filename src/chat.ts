// Chat: threads, sending via OutboxService, read receipts, history recall and offline catch-up.
import type { OrcaWorkerApi } from 'orca/worker'
import { Attachments } from './attachments'
import { validId, type AttachmentSpec } from './attachment-types'
import { CardStatusService, parseStatus } from './card-status'
import type { CardStatus, ChatMessage, SharedCard } from './protocol'
import { InboxStore } from './inbox'
import { ServerError, type LiteClient, type ServerMessage } from './lite-client'
import { OutboxService, type OutboxDeliveryErrorInfo, type OutboxEntry } from './outbox'
import { normalizeCard } from './work-store'
import { asTrimmedString, codedError } from './util'

/** orca.storage key of the newest incoming message a notification already covered. */
const NOTIFY_KEY = 'notify-watermark'

export type ChatDeps = {
  ready: () => Promise<void>
  storage: OrcaWorkerApi['storage']
  inbox: InboxStore
  me: () => string | null
  requireCredentials?: () => void
  client: () => LiteClient | null
  presence: () => { visible: boolean; thread: string }
  notify: (title: string, body?: string, thread?: string) => Promise<void>
  statusBar: () => Promise<void>
  activity?: (owner: string, key: string, at: number) => Promise<number | undefined>
  onUpgradeRequired?: (message: string) => void
  postChat: () => void
  log: (message: string) => void
  /** Test seams for outbox retry scheduling. */
  outboxBaseBackoffMs?: number
  outboxMaxAttempts?: number
}

export class ChatService {
  /** Newest incoming `at` a desktop notification already covered; persisted in orca.storage. */
  private watermark = 0
  /** True when no watermark was ever stored: the first run only sets a baseline, no catch-up. */
  private freshInstall = true
  private recallingLite?: Promise<{ added: number }>

  readonly statuses: CardStatusService
  readonly outbox: OutboxService

  constructor(private readonly deps: ChatDeps, private readonly attachments = new Attachments()) {
    this.statuses = new CardStatusService(deps)
    this.outbox = new OutboxService({
      storage: deps.storage,
      me: deps.me,
      deliver: (entry, onProgress) => this.deliverOutboxEntry(entry, onProgress),
      classifyError: (entry, error) => this.classifyDeliveryError(entry, error),
      onSent: (entry, result) => this.onOutboxSent(entry, result),
      onChanged: () => deps.postChat(),
      log: deps.log,
      ...(deps.outboxBaseBackoffMs !== undefined ? { baseBackoffMs: deps.outboxBaseBackoffMs } : {}),
      ...(deps.outboxMaxAttempts !== undefined ? { maxAttempts: deps.outboxMaxAttempts } : {})
    })
  }

  /** Loads the notification watermark, card status outbox, and durable message outbox. */
  async init(): Promise<void> {
    await Promise.all([this.statuses.init(), this.outbox.load()])
    const mark = await this.deps.storage.get(NOTIFY_KEY)
    this.watermark = typeof mark === 'number' && Number.isFinite(mark) ? mark : 0
    this.freshInstall = mark === null
  }

  dispose(): void {
    this.outbox.dispose()
    this.statuses.dispose()
  }

  /** One summary desktop notification for messages that landed while this plugin was not
   *  running, then the watermark moves past them so a restart never repeats the summary. */
  async catchUp(): Promise<void> {
    const me = this.deps.me()
    if (!me) return
    try {
      await this.recallHistory()
    } catch (error) {
      this.deps.log(`catch-up recall failed: ${String(error)}`)
    }
    const incoming = this.list().messages.filter(
      (item) => item.to === me && item.from !== me && item.type !== 'system'
    )
    const latest = incoming.reduce((max, item) => Math.max(max, item.at), 0)
    if (this.freshInstall) {
      // First run: there is no "while away" yet; history alone must not notify.
      this.freshInstall = false
      this.advanceWatermark(latest || Date.now())
      return
    }
    const fresh = incoming.filter((item) => !item.read && !item.handled && item.at > this.watermark).sort((a, b) => b.at - a.at)
    if (fresh.length === 1) {
      const item = fresh[0]
      await this.deps.notify(
        item.card?.kind === 'todo' ? `${item.from} 发来代办卡片` : `${item.from} 发来消息`,
        item.text ?? item.card?.title ?? ''
      )
    } else if (fresh.length > 1) {
      const senders = [...new Set(fresh.map((item) => item.from))]
      const preview = (item: ChatMessage) =>
        item.text ?? (item.card ? `[${item.card.kind === 'todo' ? '代办卡片' : '卡片'}] ${item.card.title}` : '')
      await this.deps.notify(
        `离线期间收到 ${fresh.length} 条新消息（来自 ${senders.join('、')}）`,
        fresh.slice(0, 3).map((item) => `${item.from}：${preview(item)}`).join('\n')
      )
    }
    this.advanceWatermark(latest)
  }

  private advanceWatermark(at: number): void {
    if (at <= this.watermark) return
    this.watermark = at
    void this.deps.storage.set(NOTIFY_KEY, at).catch((error) => this.deps.log(`watermark: ${String(error)}`))
  }

  /** Every stored message of my threads (active Outbox merged with hot history cache), plus unread count. */
  list() {
    const me = this.deps.me()
    if (!me) return { messages: [] as ChatMessage[], unread: 0 }
    const pending = this.outbox.listMessages(me)
    const pendingIds = new Set(pending.map(item => item.id))
    const history = this.deps.inbox.messages
      .filter(item => (item.from === me || item.to === me) && !pendingIds.has(item.id))
      .map(item => this.deps.inbox.forOwner(me, item))
    const messages = [...pending, ...history].sort((a, b) => b.at - a.at)
    return {
      messages,
      unread: messages.filter(item => item.to === me && !item.read && !item.handled && item.type !== 'system').length
    }
  }

  page(after?: string) {
    const { messages } = this.list()
    const index = after ? messages.findIndex(m => m.id === after) + 1 : 0
    const page: ChatMessage[] = []
    let size = 0
    for (const item of messages.slice(index, index + 50)) {
      const bytes = Buffer.byteLength(JSON.stringify(item))
      if (page.length && size + bytes > 700 * 1024) break
      page.push(item)
      size += bytes
    }
    const more = index + page.length < messages.length ? page.at(-1)?.id : undefined
    // No `next` key at all when the last page is reached: the host rejects undefined.
    return more ? { messages: page, next: more } : { messages: page }
  }

  async peers(): Promise<{ peers: string[] }> {
    await this.deps.ready()
    return { peers: await this.requireClient().listPeers(this.deps.me()) }
  }

  private liteMessage(item: ServerMessage, me: string): ChatMessage {
    const { claim, ...message } = item
    return {
      ...message,
      ...(claim && { claim }),
      threadId: item.from === me ? item.to : item.from,
      ...(item.from === me && { peerRead: item.read, read: true, sendState: 'sent' as const })
    }
  }

  async receive(event: string, data: unknown) {
    const me = this.deps.me()
    if (!me) return
    if (event === 'new_message') {
      const item = data as ServerMessage
      if (!item?.id || item.from !== me && item.to !== me) return
      const message = this.liteMessage(item, me)
      const { added, changed } = await this.deps.inbox.merge([message], me)
      if (changed) this.deps.postChat()
      if (!added || message.from === me || this.deps.me() !== me) return
      const cutoff = await this.activity(me, message.threadId, message.at)
      this.advanceWatermark(message.at)
      await this.deps.statusBar()
      if (message.read || message.handled || (cutoff !== undefined && message.at <= cutoff)) return
      if (this.deps.presence().visible && this.deps.presence().thread === message.threadId) return
      await this.deps.notify(message.card?.kind === 'todo' ? `${message.from} 发来待办卡片` : `${message.from} 发来消息`,
        message.text ?? message.card?.title ?? '', message.threadId)
    } else if (event === 'card_status') {
      const status = data as CardStatus & { message?: ServerMessage }
      const item = status?.message
      if (item?.id === status?.cardId && item?.to === me && item.card) {
        const result = await this.deps.inbox.merge([this.liteMessage(item, me)], me)
        if (result.changed) { this.deps.postChat(); await this.deps.statusBar() }
      } else {
        const parsed = parseStatus(status, status?.by)
        if (parsed) await this.statuses.receive(parsed, me)
      }
    } else if (event === 'read_receipt') {
      const value = data as { by?: string; upTo?: string; threadId?: string }
      const anchor = value?.by && value.threadId === value.by ? this.deps.inbox.find(value.upTo ?? '') : undefined
      if (anchor?.from === me && anchor.to === value.by && await this.deps.inbox.acknowledge(anchor, true)) this.deps.postChat()
    } else if (event === 'message_updated') {
      await this.recallHistory()
    }
  }

  private recallLite(client: LiteClient, me: string) {
    this.recallingLite ??= this.pullLite(client, me).finally(() => { this.recallingLite = undefined })
    return this.recallingLite
  }

  private async pullLite(client: LiteClient, me: string) {
    // A full snapshot also reconciles marks, receipts and statuses on older messages.
    let after: string | undefined
    let added = 0
    let changed = false
    do {
      const page = await client.messages(after)
      if (this.deps.me() !== me || this.deps.client() !== client) break
      const messages = page.messages.filter(item => item.from === me || item.to === me).map(item => this.liteMessage(item, me))
      for (const item of messages) if (item.from !== me && !this.deps.inbox.find(item.id)) await this.activity(me, item.threadId, item.at)
      const merged = await this.deps.inbox.merge(messages, me)
      added += merged.added
      changed ||= merged.changed
      if (page.next && page.next === after) throw codedError('unavailable', 'Lite 消息分页未推进')
      after = page.next
    } while (after)
    if (changed) { this.deps.postChat(); await this.deps.statusBar() }
    return { added }
  }

  async recallHistory(): Promise<{ added: number }> {
    await this.deps.ready()
    return this.recallLite(this.requireClient(), this.requireUsername())
  }

  incomingCard(owner: string, peer: string, id: string) {
    const source = this.deps.inbox.find(id)
    if (source?.card && peer !== owner && source.from === peer && source.to === owner) return this.deps.inbox.forOwner(owner, source)
  }

  /** Queues into Tier 1 durable OutboxService (WAL) before posting to Podpost so retries stay idempotent. */
  async sendMessage(
    input: { to: string; text: string; id?: string; files?: AttachmentSpec[] } | { to: string; card: SharedCard; id?: string },
    autoReply?: { owner: string; sourceId?: string; incomingCard?: boolean; deliveryLine: string }
  ): Promise<{ ok: true; notified: boolean; memoryId: string | null }> {
    await this.deps.ready()
    const to = asTrimmedString(input.to)
    const card = 'card' in input ? normalizeCard(input.card) : undefined
    const text = 'text' in input ? asTrimmedString(input.text) : ''
    const files = 'files' in input ? input.files : undefined
    if (files && (!Array.isArray(files) || !files.length || !('id' in input) || !validId(input.id))) throw new Error('附件消息无效')
    if (!to) throw codedError('invalid_params', '目标用户名不能为空')
    if (card && (!card.title || !card.content)) throw codedError('invalid_params', '请填写标题和正文')
    if (!card && !text && !files) throw codedError('invalid_params', '消息内容不能为空')
    this.deps.requireCredentials?.()
    const me = this.requireUsername()
    if (autoReply && autoReply.owner !== me) throw new Error('账号已切换')
    this.requireClient()
    const id = input.id ? input.id : crypto.randomUUID()
    if (
      this.outbox.has(id) ||
      this.outbox.wasSent(id) ||
      this.deps.inbox.messages.some(m => m.id === id && m.from === me && m.to === to)
    ) {
      return { ok: true, notified: false, memoryId: id }
    }
    const at = Date.now()
    let handleOnDelivery: string | undefined
    if (autoReply?.sourceId && to !== me) {
      const source = this.incomingCard(me, to, autoReply.sourceId)
      if (source ? !source.handled : autoReply.incomingCard && !this.deps.inbox.find(autoReply.sourceId)) {
        handleOnDelivery = autoReply.sourceId
      }
    }
    const attachmentIds = files?.map(f => f.id)
    if (files) {
      const stagedMsg: ChatMessage = {
        id,
        threadId: to,
        from: me,
        to,
        type: 'text',
        text: text || '[附件]',
        attachments: attachmentIds,
        at,
        read: true,
        sendState: 'sending'
      }
      await this.attachments.prepare(stagedMsg, files)
    }
    await this.outbox.enqueue({
      id,
      owner: me,
      to,
      type: card ? 'card' : 'text',
      ...(card ? { card } : { text: files ? text || '[附件]' : text }),
      ...(attachmentIds?.length ? { attachments: attachmentIds } : {}),
      at,
      ...(handleOnDelivery ? { handleOnDelivery } : {}),
      ...(autoReply ? { deliveryLine: autoReply.deliveryLine } : {})
    })
    return { ok: true, notified: false, memoryId: id }
  }

  /** Re-queues writes interrupted by a restart and kicks the bounded Outbox scheduler. */
  async resume(): Promise<void> {
    const me = this.deps.me()
    if (!me) return
    if (/^[a-z0-9_-]{3,32}$/.test(me)) {
      for (const message of await this.attachments.pending(me)) {
        if (this.deps.me() !== me) return
        const saved = this.deps.inbox.find(message.id)
        if (saved?.sendState === 'sent' || this.outbox.wasSent(message.id)) {
          await this.attachments.clear(message)
        } else if (!this.outbox.has(message.id)) {
          await this.outbox.enqueue({
            id: message.id,
            owner: message.from,
            to: message.to,
            type: message.card ? 'card' : 'text',
            ...(message.card ? { card: message.card } : { text: message.text }),
            ...(message.attachments?.length ? { attachments: message.attachments } : {}),
            at: message.at
          }).catch(error => this.deps.log(`attachment outbox restore ${message.id} failed: ${String(error)}`))
        }
      }
    }
    this.outbox.kick()
  }

  async stage(input: { owner: string; id: string; part: number; data: string }) {
    await this.deps.ready()
    if (this.requireUsername() !== input.owner) throw new Error('账号已切换')
    return this.attachments.stage(input.owner, input)
  }

  async readAttachment(input: { messageId: string; id: string; part?: number }) {
    await this.deps.ready()
    const owner = this.requireUsername()
    const message = this.list().messages.find(m => m.id === input.messageId && m.attachments?.includes(input.id))
    if (!message) throw new Error('附件不可用')
    const answer = await this.attachments.read(this.requireClient(), message, input.id, input.part)
    if (owner !== this.deps.me()) throw new Error('账号已切换')
    return answer
  }

  /** Retries one failed write with the same id: the server keeps it idempotent. */
  async retry(id: string): Promise<{ ok: true }> {
    await this.deps.ready()
    const me = this.requireUsername()
    const target = asTrimmedString(id)
    const entry = this.outbox.find(target)
    if (!entry || entry.owner !== me) throw codedError('invalid_params', '这条消息不能重试')
    if (entry.state !== 'failed') throw codedError('invalid_params', '这条消息不需要重试')
    await this.outbox.retry(me, target)
    return { ok: true }
  }

  /** Explicitly discards one failed outgoing message from the durable outbox. */
  async discard(id: string): Promise<{ ok: true }> {
    await this.deps.ready()
    const me = this.requireUsername()
    const target = asTrimmedString(id)
    const entry = this.outbox.find(target)
    if (!entry || entry.owner !== me) throw codedError('invalid_params', '找不到这条待发消息')
    await this.outbox.discard(me, target)
    if (entry.attachments?.length) {
      await this.attachments.clear({ from: entry.owner, to: entry.to, id: entry.id, attachments: entry.attachments }).catch(() => {})
    }
    return { ok: true }
  }

  /** Outgoing messages whose write still failed; the settings page surfaces the count. */
  get failed(): number {
    return this.outbox.failedCount(this.deps.me())
  }

  private classifyDeliveryError(entry: OutboxEntry, error: unknown): OutboxDeliveryErrorInfo {
    if (error instanceof ServerError) {
      if (error.status === 426 || error.code === 'upgrade_required') {
        this.deps.onUpgradeRequired?.(error.message)
        return { retryable: false, message: error.message }
      }
      if (error.status === 429 || error.code === 'rate_limited') {
        return { retryable: true, message: error.message, retryAfterMs: error.retryAfterMs }
      }
      if (error.status !== undefined && error.status >= 400 && error.status < 500) {
        return { retryable: false, message: error.message }
      }
      if (error.code === 'network' || (error.status !== undefined && error.status >= 500)) {
        return {
          retryable: true,
          message: entry.attachments ? '附件或消息未能保存，请重试' : 'Podpost 消息未能保存，请重试'
        }
      }
    }
    return {
      retryable: true,
      message: entry.attachments ? '附件或消息未能保存，请重试' : 'Podpost 消息未能保存，请重试'
    }
  }

  private async deliverOutboxEntry(entry: OutboxEntry, onProgress: (percent: number) => void) {
    const client = this.deps.client()
    if (!client || this.deps.me() !== entry.owner) {
      throw new ServerError('当前未连接到 Podpost 服务器', undefined, 'network')
    }
    const current = () => this.deps.me() === entry.owner && this.deps.client() === client
    const localFiles = entry.attachments
    const ids = localFiles?.length
      ? await this.attachments.upload({ from: entry.owner, to: entry.to, id: entry.id, attachments: localFiles }, client, current, onProgress)
      : []
    if (!current()) throw new ServerError('账号已切换', 409, 'conflict')
    await client.sendMessage({
      id: entry.id,
      to: entry.to,
      ...(entry.card ? { card: entry.card } : { text: entry.text }),
      ...(ids.length ? { files: ids.map(id => ({ id })) } : {})
    })
    return { attachments: ids.length ? ids : undefined }
  }

  private async onOutboxSent(entry: OutboxEntry, result: { attachments?: string[] } | void): Promise<void> {
    const client = this.deps.client()
    if (entry.handleOnDelivery && client && this.deps.me() === entry.owner && this.incomingCard(entry.owner, entry.to, entry.handleOnDelivery)) {
      await client.setHandled(entry.handleOnDelivery, true).catch(() => this.deps.log('Lite 回信已送达，服务端处理标记暂未同步'))
    }
    const sentMessage: ChatMessage = {
      id: entry.id,
      threadId: entry.threadId,
      from: entry.owner,
      to: entry.to,
      type: entry.type,
      ...(entry.type === 'card' ? { card: entry.card } : { text: entry.text }),
      ...(result?.attachments?.length ? { attachments: result.attachments } : {}),
      at: entry.at,
      read: true,
      sendState: 'sent'
    }
    await this.deps.inbox.merge([sentMessage], entry.owner)
    if (await this.deps.inbox.confirmAutoReply({
      id: entry.id,
      from: entry.owner,
      to: entry.to,
      threadId: entry.threadId,
      handleOnDelivery: entry.handleOnDelivery,
      deliveryLine: entry.deliveryLine
    }) && this.deps.me() === entry.owner) {
      await this.deps.statusBar()
    }
    if (entry.attachments?.length) {
      await this.attachments.clear({ from: entry.owner, to: entry.to, id: entry.id, attachments: entry.attachments })
        .catch(() => this.deps.log('attachment cleanup deferred'))
    }
  }

  async markHandled(owner: string, id: string, handled: boolean, allowEvicted = false): Promise<boolean> {
    const lite = this.deps.client()
    const message = this.deps.inbox.find(id)
    if (lite && message?.to === owner && message.from !== owner && message.card) await lite.setHandled(id, handled)
    if (!handled) await this.outbox.clearHandleOnDelivery(owner, id)
    if (owner !== this.deps.me() || !await this.deps.inbox.markHandled(owner, id, handled, allowEvicted)) return false
    this.deps.postChat()
    await this.deps.statusBar()
    return true
  }

  async clearLocalUnread(owner: string, peer: string, through: number) {
    const anchor = this.deps.inbox.messages.filter(m => m.from === peer && m.to === owner && m.type !== 'system' && !m.read && m.at <= through)
      .sort((a, b) => b.at - a.at)[0]
    if (anchor && await this.deps.inbox.acknowledge(anchor, false) && owner === this.deps.me()) {
      this.deps.postChat()
      await this.deps.statusBar()
    }
  }

  private async activity(owner: string, peer: string, at: number) {
    const cutoff = await this.deps.activity?.(owner, 'dm:' + peer, at)
    if (cutoff !== undefined) await this.clearLocalUnread(owner, peer, cutoff)
    return cutoff
  }

  async markThreadRead(input: { threadId: string; upTo?: string }): Promise<{ ok: true }> {
    await this.deps.ready()
    const me = this.requireUsername()
    const anchor = this.deps.inbox.messages.filter(item => item.to === me && item.from !== me && item.type !== 'system' && item.from === input.threadId && (!input.upTo || input.upTo === item.id)).sort((left, right) => right.at - left.at)[0]
    if (!anchor) return { ok: true }
    await this.requireClient().markRead(anchor.id)
    const changed = await this.deps.inbox.acknowledge(anchor, false)
    if (changed > 0) {
      this.deps.postChat()
      await this.deps.statusBar()
    }
    return { ok: true }
  }

  /** A status line in one thread, visible to me only. */
  async systemLine(threadId: string, text: string): Promise<void> {
    const me = this.deps.me()
    if (!me) return
    await this.deps.inbox.add({
      id: crypto.randomUUID(),
      threadId,
      from: 'system',
      to: me,
      type: 'system',
      systemText: text,
      at: Date.now(),
      read: true
    })
    this.deps.postChat()
  }

  private requireClient() {
    this.deps.requireCredentials?.()
    const client = this.deps.client()
    if (!client) throw codedError('unauthorized', '请先登录 Podpost')
    return client
  }

  private requireUsername(): string {
    const me = this.deps.me()
    if (!me) throw codedError('conflict', '请先在设置中填写用户名')
    return me
  }
}
