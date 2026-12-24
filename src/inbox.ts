// Local Podpost chat history and durable outbox.
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { installer } from './mcp-installer'
import type { CardStatus, ChatMessage, Handled } from './protocol'
/** orca.storage key of the stored chat. */
const CHAT_KEY = 'chat'
const CHAT_LIMIT = 500

/** Private auto-return checkpoint, persisted with the outbox. */
export type OutboxMessage = ChatMessage & { handleOnDelivery?: string; deliveryLine?: string }

// Orca's per-value quota is smaller than a valid chat snapshot. Keep each
// account's history, marks and durable outbox in one atomically replaced file.
export class InboxCheckpoint {
  private readonly directory: string
  private readonly file: string

  constructor(private readonly home: string, device: string, scope: string) {
    this.directory = join(home, 'orca-inbox')
    this.file = join(this.directory, installer.sha(JSON.stringify([device, scope])) + '.json')
  }

  read(): unknown {
    if (!installer.directory(this.home, false, 0o022) || !installer.directory(this.directory, false)) return
    const bytes = installer.read(this.file, 0o077, true, Infinity)
    if (bytes === undefined) return
    const snapshot = JSON.parse(bytes.toString('utf8'))
    if (!Array.isArray(snapshot?.messages)) throw new Error('Podpost 私聊存档格式无效')
    return snapshot
  }

  write(snapshot: string): void {
    installer.directory(this.home, true, 0o022)
    installer.directory(this.directory, true)
    installer.atomic(this.file, snapshot)
  }
}

export class InboxStore {
  messages: ChatMessage[] = []
  unread = 0
  // Separate from the capped transcript so replaying an evicted card keeps its local state.
  private notified = new Set<string>()
  private marks: Record<string, Handled> = {}
  /** Serializes writes so an older write can never overwrite a newer state. */
  private writing: Promise<void> = Promise.resolve()

  constructor(private readonly storage: OrcaWorkerApi['storage'], private readonly checkpoint?: InboxCheckpoint) {}

  async load(): Promise<void> {
    const saved = this.checkpoint?.read()
    // Keep the legacy checkpoint available when rolling back to an older plugin.
    const raw = saved === undefined ? await this.storage.get(CHAT_KEY) : saved
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const stored = raw as { messages?: unknown; marks?: Record<string, Handled>; notified?: string[] }
    this.notified = new Set(stored.notified ?? [])
    this.marks = stored.marks ?? {}
    if (Array.isArray(stored.messages)) {
      this.messages = stored.messages as ChatMessage[]
      this.recount()
    }
  }

  async add(msg: ChatMessage): Promise<boolean> {
    if (this.messages.some(item => item.id === msg.id && item.from === msg.from && item.to === msg.to)) return false
    this.messages = [msg, ...this.messages]
    this.trim()
    this.recount()
    await this.persist()
    return true
  }

  async merge(items: ChatMessage[], owner: string) {
    let changed = false
    const known = new Map(this.messages.map(message => [message.id, message]))
    const fresh: ChatMessage[] = []
    for (const item of items) {
      const stored = known.get(item.id)
      if (!stored) {
        known.set(item.id, item)
        fresh.push(item)
        continue
      }
      if (stored.from !== item.from || stored.to !== item.to) continue
      const before = JSON.stringify(this.forOwner(owner, stored))
      stored.at = item.at
      stored.read ||= item.read
      if (item.peerRead) stored.peerRead = true
      if (item.attachments && stored.sendState !== 'sending' && stored.sendState !== 'failed') stored.attachments = item.attachments
      if ((item.remoteStatus?.at ?? 0) > (stored.remoteStatus?.at ?? 0)) stored.remoteStatus = item.remoteStatus
      if (item.origin && !stored.origin) stored.origin = item.origin
      if (item.claim) stored.claim = item.claim
      else delete stored.claim
      if (item.to === owner && item.card) this.setHandled(owner, item.id, !!item.handled, stored)
      changed ||= before !== JSON.stringify(this.forOwner(owner, stored))
    }
    if (fresh.length) {
      this.messages = [...this.messages, ...fresh].sort((a, b) => b.at - a.at)
      this.trim()
    }
    if (changed || fresh.length) { this.recount(); await this.persist() }
    return { added: fresh.length, changed: changed || fresh.length > 0 }
  }

  /** One stored message by id. */
  find(id: string): ChatMessage | undefined {
    return this.messages.find((msg) => msg.id === id)
  }

  private markKey(owner: string, msg: ChatMessage): string {
    return JSON.stringify([owner, msg.from, msg.to, msg.id])
  }

  forOwner(owner: string, msg: ChatMessage): ChatMessage {
    const handled = this.marks[this.markKey(owner, msg)] ?? this.marks[JSON.stringify([owner, msg.id])]
    return handled ? { ...msg, handled } : msg
  }

  async markHandled(owner: string, id: string, handled: boolean, allowEvicted = false): Promise<boolean> {
    const msg = this.messages.find(item => item.id === id && item.card && (item.from === owner || item.to === owner))
    if (!msg && !allowEvicted) return false
    if (!handled) {
      for (const reply of this.messages as OutboxMessage[]) {
        if (reply.from === owner && reply.handleOnDelivery === id) delete reply.handleOnDelivery
      }
    }
    this.setHandled(owner, id, handled, msg)
    this.recount()
    await this.persist()
    return true
  }

  private setHandled(owner: string, id: string, handled: boolean, msg?: ChatMessage) {
    const fallback = JSON.stringify([owner, id])
    const key = msg ? this.markKey(owner, msg) : fallback
    if (handled) this.marks[key] ??= { at: Date.now() }
    else {
      delete this.marks[key]
      delete this.marks[fallback]
    }
  }

  async confirmAutoReply(reply: OutboxMessage): Promise<boolean> {
    const { handleOnDelivery: sourceId, deliveryLine } = reply
    if (!sourceId && !deliveryLine) return false
    delete reply.handleOnDelivery
    delete reply.deliveryLine
    if (sourceId) {
      const source = this.messages.find(item => item.id === sourceId && item.card && item.from === reply.to && item.to === reply.from)
      this.setHandled(reply.from, sourceId, true, source)
    }
    if (deliveryLine) {
      const id = 'auto-return:' + reply.id
      if (!this.messages.some(item => item.id === id && item.to === reply.from)) {
        this.messages = [{ id, threadId: reply.threadId, from: 'system', to: reply.from,
          type: 'system', systemText: deliveryLine, at: Date.now(), read: true }, ...this.messages]
        this.trim()
      }
    }
    this.recount()
    await this.persist()
    return true
  }

  async remoteStatus(owner: string, event: CardStatus, final: boolean) {
    const msg = this.messages.find(m => m.id === event.cardId && m.from === owner && m.to === event.by && m.card)
    if (!msg?.card || (msg.remoteStatus?.at ?? 0) >= event.at) return
    msg.remoteStatus = event
    const key = this.markKey(owner, msg)
    const notify = final && !this.notified.has(key)
    if (notify) this.notified.add(key)
    await this.persist()
    return { notify, title: msg.card.title }
  }

  /** Marks one outgoing message's persist state; true when it changed. */
  async sendState(id: string, state: ChatMessage['sendState'], error?: string): Promise<boolean> {
    const message = this.find(id)
    if (!message) return false
    if (message.sendState === state && (state !== 'failed' || message.sendError === error)) return false
    message.sendState = state
    delete message.selfCopyPending
    if (state === 'sent') {
      delete message.recipientStored
      this.trim()
    }
    if (state === 'failed') message.sendError = error || '落库失败'
    else delete message.sendError
    await this.persist()
    return true
  }

  /** Marks a thread read; returns how many messages changed. */
  async acknowledge(anchor: ChatMessage, outgoing: boolean): Promise<number> {
    let changed = 0
    const field = outgoing ? 'peerRead' : 'read'
    const index = this.messages.indexOf(anchor)
    for (const msg of this.messages) {
      if (msg.type !== 'system' && msg.from === anchor.from && msg.to === anchor.to && !msg[field] &&
          (msg.at < anchor.at || (msg.at === anchor.at && this.messages.indexOf(msg) >= index))) {
        msg[field] = true
        changed += 1
      }
    }
    if (changed > 0) {
      this.recount()
      await this.persist()
    }
    return changed
  }

  /** The transcript cap must not evict an unfinished write or a message awaiting retry. */
  private trim(): void {
    if (this.messages.length > CHAT_LIMIT) {
      this.messages = this.messages.filter((m, index) =>
        index < CHAT_LIMIT || m.sendState === 'sending' || m.sendState === 'failed')
    }
  }

  private recount(): void {
    this.unread = this.messages.filter((m) => !m.read && !this.forOwner(m.to, m).handled).length
  }

  private persist(): Promise<void> {
    // Snapshots the fields at write time, so queued writes always store the latest state; a
    // failed write does not poison the chain for the next one.
    this.writing = this.writing
      .catch(() => {})
      .then(() => {
        const snapshot = { messages: this.messages, unread: this.unread, marks: this.marks, notified: [...this.notified] }
        if (this.checkpoint) return this.checkpoint.write(JSON.stringify(snapshot))
        return this.storage.set(CHAT_KEY, snapshot)
      })
    return this.writing
  }
}
