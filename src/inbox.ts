// Local Podpost chat hot cache (Tier 2) and handled/notified metadata (Tier 1).
// Pending / failed outgoing messages live exclusively in OutboxService (`outbox:item:*`).
import type { OrcaWorkerApi } from 'orca/worker'
import {
  CACHE_KEY_BUDGET,
  compactCardForCache,
  putBestEffortCache,
  putCriticalJson,
  truncateUtf8
} from './bounded-storage'
import type { CardStatus, ChatMessage, Handled } from './protocol'

export const CHAT_CACHE_KEY = 'chat:cache:v2'
export const CHAT_META_KEY = 'chat:meta:v2'
export const CHAT_LIMIT = 500
export const CHAT_META_BUDGET = 32 * 1024
export const CHAT_MARKS_LIMIT = 500
export const CHAT_NOTIFIED_LIMIT = 500

export type ChatMetaSnapshot = {
  unread: number
  marks: Record<string, Handled>
  notified: string[]
}

export type ChatCacheSnapshot = {
  messages: ChatMessage[]
}

/** Private auto-return checkpoint, passed from OutboxService on delivery confirmation. */
export type OutboxMessage = ChatMessage & { handleOnDelivery?: string; deliveryLine?: string }

export function pruneMarks(marks: Record<string, Handled>, limit = CHAT_MARKS_LIMIT): Record<string, Handled> {
  const entries = Object.entries(marks)
  if (entries.length <= limit) return { ...marks }
  entries.sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0))
  return Object.fromEntries(entries.slice(0, limit))
}

export function pruneNotified(notified: string[], limit = CHAT_NOTIFIED_LIMIT): string[] {
  const unique = [...new Set(notified.filter(item => typeof item === 'string' && !!item))]
  return unique.length > limit ? unique.slice(-limit) : unique
}

export function pruneChatMeta(meta: ChatMetaSnapshot): ChatMetaSnapshot | null {
  const markEntries = Object.entries(meta.marks)
  if (meta.notified.length > 50) {
    return { ...meta, notified: meta.notified.slice(Math.ceil(meta.notified.length * 0.25)) }
  }
  if (markEntries.length > 50) {
    markEntries.sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0))
    const keep = Math.max(50, Math.floor(markEntries.length * 0.75))
    return { ...meta, marks: Object.fromEntries(markEntries.slice(0, keep)) }
  }
  if (meta.notified.length > 0) return { ...meta, notified: [] }
  if (markEntries.length > 0) {
    markEntries.sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0))
    return { ...meta, marks: Object.fromEntries(markEntries.slice(0, Math.floor(markEntries.length / 2))) }
  }
  return null
}

export function evictChatCache(cache: ChatCacheSnapshot): ChatCacheSnapshot | null {
  const { messages } = cache
  if (!messages.length) return null
  if (messages.length > 1) {
    // Messages are sorted newest-first; drop the oldest synced entry first.
    const dropCount = messages.length > 40 ? Math.max(1, Math.floor(messages.length * 0.1)) : 1
    return { messages: messages.slice(0, messages.length - dropCount) }
  }
  // Single remaining message still exceeds 160 KiB: compact card/text into a cache stub.
  const only = messages[0]!
  if (only.card && Buffer.byteLength(only.card.content, 'utf8') > 4096) {
    return { messages: [{ ...only, card: compactCardForCache(only.card, 4096) }] }
  }
  if (only.text && Buffer.byteLength(only.text, 'utf8') > 4096) {
    return { messages: [{ ...only, text: truncateUtf8(only.text, 4096, '… [本地缓存已截断]') }] }
  }
  return { messages: [] }
}

// ---------------------------------------------------------------------------
// Chat store: Tier 2 hot history cache + Tier 1 handled/notified metadata

export class InboxStore {
  messages: ChatMessage[] = []
  unread = 0
  private notified: string[] = []
  private marks: Record<string, Handled> = {}
  /** Serializes meta writes so an older write can never overwrite a newer state. */
  private writingMeta: Promise<unknown> = Promise.resolve()
  /** Serializes best-effort cache writes. */
  private writingCache: Promise<unknown> = Promise.resolve()

  constructor(private readonly orca: OrcaWorkerApi) {}

  async load(): Promise<void> {
    const [rawMeta, rawCache] = await Promise.all([
      this.orca.storage.get(CHAT_META_KEY).catch(() => null),
      this.orca.storage.get(CHAT_CACHE_KEY).catch(() => null)
    ])
    if (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
      const stored = rawMeta as { marks?: Record<string, Handled>; notified?: string[] }
      this.marks = stored.marks && typeof stored.marks === 'object' ? pruneMarks(stored.marks) : {}
      this.notified = Array.isArray(stored.notified) ? pruneNotified(stored.notified) : []
    } else {
      this.marks = {}
      this.notified = []
    }
    if (rawCache && typeof rawCache === 'object' && !Array.isArray(rawCache)) {
      const stored = rawCache as { messages?: unknown }
      if (Array.isArray(stored.messages)) {
        this.messages = (stored.messages as ChatMessage[])
          .filter(m => m && typeof m.id === 'string' && m.sendState !== 'sending' && m.sendState !== 'failed')
          .slice(0, CHAT_LIMIT)
      } else {
        this.messages = []
      }
    } else {
      this.messages = []
    }
    this.recount()
  }

  /** Appends a local system line or already-sent message to the Tier 2 hot cache. */
  async add(msg: ChatMessage): Promise<boolean> {
    if (this.messages.some(item => item.id === msg.id && item.from === msg.from && item.to === msg.to)) return false
    this.messages = [msg, ...this.messages]
    this.trim()
    this.recount()
    await this.persistCache()
    return true
  }

  /** Merges server-authoritative messages into the Tier 2 hot cache and syncs server handled marks. */
  async merge(items: ChatMessage[], owner: string) {
    let changed = false
    let marksChanged = false
    const nextMarks: Record<string, Handled> = { ...this.marks }
    const known = new Map(this.messages.map(message => [message.id, message]))
    const fresh: ChatMessage[] = []
    for (const item of items) {
      const stored = known.get(item.id)
      if (!stored) {
        known.set(item.id, item)
        fresh.push(item)
        if (item.to === owner && item.card && item.handled) {
          marksChanged = this.applyHandled(nextMarks, owner, item.id, true, item) || marksChanged
        }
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
      if (item.sendState === 'sent') {
        stored.sendState = 'sent'
        delete stored.sendError
      }
      if (item.to === owner && item.card) {
        marksChanged = this.applyHandled(nextMarks, owner, item.id, !!item.handled, stored) || marksChanged
      }
      changed ||= before !== JSON.stringify(this.forOwnerWith(owner, stored, nextMarks))
    }
    if (marksChanged) {
      await this.commitMeta(nextMarks, this.notified).catch(error => {
        this.orca.log(`warn chat meta merge persist failed: ${String(error)}`)
      })
    }
    if (fresh.length) {
      this.messages = [...this.messages, ...fresh].sort((a, b) => b.at - a.at)
      this.trim()
    }
    if (changed || fresh.length || marksChanged) {
      this.recount()
      await this.persistCache()
    }
    return { added: fresh.length, changed: changed || fresh.length > 0 || marksChanged }
  }

  /** One stored message by id. */
  find(id: string): ChatMessage | undefined {
    return this.messages.find(msg => msg.id === id)
  }

  private markKey(owner: string, msg: ChatMessage): string {
    return JSON.stringify([owner, msg.from, msg.to, msg.id])
  }

  private forOwnerWith(owner: string, msg: ChatMessage, marks: Record<string, Handled>): ChatMessage {
    const handled = marks[this.markKey(owner, msg)] ?? marks[JSON.stringify([owner, msg.id])]
    return handled ? { ...msg, handled } : msg
  }

  forOwner(owner: string, msg: ChatMessage): ChatMessage {
    return this.forOwnerWith(owner, msg, this.marks)
  }

  private applyHandled(marks: Record<string, Handled>, owner: string, id: string, handled: boolean, msg?: ChatMessage): boolean {
    const fallback = JSON.stringify([owner, id])
    const key = msg ? this.markKey(owner, msg) : fallback
    if (handled) {
      if (marks[key] || marks[fallback]) return false
      marks[key] = { at: Date.now() }
      return true
    }
    const existed = key in marks || fallback in marks
    delete marks[key]
    delete marks[fallback]
    return existed
  }

  /** Transactional Tier 1 metadata update: persists before updating memory. */
  async markHandled(owner: string, id: string, handled: boolean, allowEvicted = false): Promise<boolean> {
    const msg = this.messages.find(item => item.id === id && item.card && (item.from === owner || item.to === owner))
    if (!msg && !allowEvicted) return false
    const nextMarks = { ...this.marks }
    this.applyHandled(nextMarks, owner, id, handled, msg)
    await this.commitMeta(nextMarks, this.notified)
    this.recount()
    return true
  }

  async confirmAutoReply(reply: { id: string; from: string; to: string; threadId: string; handleOnDelivery?: string; deliveryLine?: string }): Promise<boolean> {
    const { handleOnDelivery: sourceId, deliveryLine } = reply
    if (!sourceId && !deliveryLine) return false
    if (sourceId) {
      const source = this.messages.find(item => item.id === sourceId && item.card && item.from === reply.to && item.to === reply.from)
      const nextMarks = { ...this.marks }
      this.applyHandled(nextMarks, reply.from, sourceId, true, source)
      await this.commitMeta(nextMarks, this.notified).catch(error => {
        this.orca.log(`warn auto-reply handled mark persist failed: ${String(error)}`)
      })
    }
    if (deliveryLine) {
      const id = 'auto-return:' + reply.id
      if (!this.messages.some(item => item.id === id && item.to === reply.from)) {
        this.messages = [{
          id, threadId: reply.threadId, from: 'system', to: reply.from,
          type: 'system', systemText: deliveryLine, at: Date.now(), read: true
        }, ...this.messages]
        this.trim()
      }
    }
    this.recount()
    await this.persistCache()
    return true
  }

  async remoteStatus(owner: string, event: CardStatus, final: boolean) {
    const msg = this.messages.find(m => m.id === event.cardId && m.from === owner && m.to === event.by && m.card)
    if (!msg?.card || (msg.remoteStatus?.at ?? 0) >= event.at) return
    const key = this.markKey(owner, msg)
    const notify = final && !this.notified.includes(key)
    if (notify) {
      const nextNotified = pruneNotified([...this.notified, key])
      await this.commitMeta(this.marks, nextNotified).catch(error => {
        this.orca.log(`warn remoteStatus notified persist failed: ${String(error)}`)
      })
    }
    msg.remoteStatus = event
    await this.persistCache()
    return { notify, title: msg.card.title }
  }

  /** Marks a thread read in Tier 2 hot cache; returns how many messages changed. */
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
      await this.persistCache()
    }
    return changed
  }

  private trim(): void {
    if (this.messages.length > CHAT_LIMIT) {
      this.messages = this.messages.slice(0, CHAT_LIMIT)
    }
  }

  private recount(): void {
    this.unread = this.messages.filter(m => !m.read && !this.forOwner(m.to, m).handled).length
  }

  /** Copy-on-write Tier 1 persistence for `chat:meta:v2`. Memory updates only after disk succeeds. */
  private commitMeta(nextMarks: Record<string, Handled>, nextNotified: string[]): Promise<void> {
    const task = this.writingMeta.catch(() => {}).then(async () => {
      const candidate: ChatMetaSnapshot = {
        unread: this.unread,
        marks: pruneMarks(nextMarks),
        notified: pruneNotified(nextNotified)
      }
      const saved = await putCriticalJson(this.orca.storage, CHAT_META_KEY, candidate, {
        maxBytes: CHAT_META_BUDGET,
        prune: pruneChatMeta
      })
      this.marks = saved.marks
      this.notified = saved.notified
    })
    this.writingMeta = task.catch(() => {})
    return task
  }

  /** Tier 2 best-effort persistence for `chat:cache:v2` (<= 160 KiB, never throws). */
  private persistCache(): Promise<void> {
    const task = this.writingCache.catch(() => {}).then(async () => {
      const snapshot: ChatCacheSnapshot = { messages: this.messages.slice(0, CHAT_LIMIT) }
      await putBestEffortCache(this.orca.storage, CHAT_CACHE_KEY, snapshot, {
        maxBytes: CACHE_KEY_BUDGET,
        evict: evictChatCache,
        log: msg => this.orca.log(msg)
      })
    })
    this.writingCache = task.catch(() => {})
    return task
  }
}
