// Unified durable outbox with per-item keys, WAL write-ahead semantics,
// single-flight concurrency cap, deterministic idempotency, and bounded exponential backoff.
import type { OrcaWorkerApi } from 'orca/worker'
import { putCriticalJson, type StorageLike } from './bounded-storage'
import type { ChatMessage, SharedCard } from './protocol'

export const OUTBOX_INDEX_KEY = 'outbox:index:v2'
export const OUTBOX_ITEM_PREFIX = 'outbox:item:'
export const OUTBOX_INDEX_BUDGET = 32 * 1024
export const OUTBOX_ITEM_BUDGET = 96 * 1024
export const OUTBOX_MAX_ATTEMPTS = 5
export const OUTBOX_MAX_CONCURRENT = 3
export const OUTBOX_SENT_LRU_LIMIT = 500
const DEFAULT_BASE_BACKOFF_MS = 2_000
const DEFAULT_MAX_BACKOFF_MS = 32_000

export type OutboxState = 'queued' | 'sending' | 'retry_wait' | 'failed'

export type OutboxEntry = {
  id: string
  owner: string
  to: string
  threadId: string
  type: 'text' | 'card'
  text?: string
  card?: SharedCard
  attachments?: string[]
  at: number
  state: OutboxState
  attempts: number
  nextRetryAt?: number
  lastError?: string
  terminalError?: boolean
  handleOnDelivery?: string
  deliveryLine?: string
}

export type OutboxEnqueueInput = {
  id: string
  owner: string
  to: string
  type: 'text' | 'card'
  text?: string
  card?: SharedCard
  attachments?: string[]
  at?: number
  handleOnDelivery?: string
  deliveryLine?: string
}

export type OutboxDeliverResult = {
  /** Committed server attachment IDs, when local attachments were uploaded. */
  attachments?: string[]
}

export type OutboxDeliveryErrorInfo = {
  retryable: boolean
  message: string
  retryAfterMs?: number
}

export type OutboxDeps = {
  storage: StorageLike & Pick<OrcaWorkerApi['storage'], 'delete'>
  me: () => string | null
  deliver: (entry: OutboxEntry, onProgress: (percent: number) => void) => Promise<OutboxDeliverResult | void>
  classifyError: (entry: OutboxEntry, error: unknown) => OutboxDeliveryErrorInfo
  onSent: (entry: OutboxEntry, result: OutboxDeliverResult | void) => Promise<void>
  onChanged: () => void
  log: (message: string) => void
  maxAttempts?: number
  maxConcurrent?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
  jitter?: () => number
  now?: () => number
}

export function outboxItemKey(id: string): string {
  return OUTBOX_ITEM_PREFIX + id
}

export class OutboxService {
  private readonly entries = new Map<string, OutboxEntry>()
  private readonly uploadPercents = new Map<string, number>()
  private readonly inFlight = new Set<string>()
  private readonly sentIds = new Set<string>()
  private writing: Promise<unknown> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(private readonly deps: OutboxDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private get maxAttempts(): number {
    return this.deps.maxAttempts ?? OUTBOX_MAX_ATTEMPTS
  }

  private get maxConcurrent(): number {
    return this.deps.maxConcurrent ?? OUTBOX_MAX_CONCURRENT
  }

  private backoffMs(attempt: number, retryAfterMs?: number): number {
    const base = this.deps.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS
    const cap = this.deps.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
    const exp = Math.min(base * 2 ** Math.max(0, attempt - 1), cap)
    const rand = this.deps.jitter ? this.deps.jitter() : Math.random()
    const jittered = Math.round(exp * (1 + Math.max(0, Math.min(1, rand)) * 0.25))
    return Math.max(jittered, retryAfterMs ?? 0)
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writing.catch(() => {}).then(work)
    this.writing = next.catch(() => {})
    return next
  }

  private rememberSent(id: string): void {
    this.sentIds.delete(id)
    this.sentIds.add(id)
    while (this.sentIds.size > OUTBOX_SENT_LRU_LIMIT) {
      const oldest = this.sentIds.values().next().value
      if (!oldest) break
      this.sentIds.delete(oldest)
    }
  }

  wasSent(id: string): boolean {
    return this.sentIds.has(id)
  }

  has(id: string): boolean {
    return this.entries.has(id)
  }

  find(id: string): OutboxEntry | undefined {
    return this.entries.get(id)
  }

  /** Converts active outbox entries for `owner` into ChatMessage views for the panel. */
  listMessages(owner: string): ChatMessage[] {
    const out: ChatMessage[] = []
    for (const entry of this.entries.values()) {
      if (entry.owner !== owner) continue
      const uploadPercent = this.uploadPercents.get(entry.id)
      const message: ChatMessage = {
        id: entry.id,
        threadId: entry.threadId,
        from: entry.owner,
        to: entry.to,
        type: entry.type,
        ...(entry.type === 'card' ? { card: entry.card } : { text: entry.text }),
        ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
        at: entry.at,
        read: true,
        sendState: entry.state === 'failed' ? 'failed' : 'sending',
        ...(entry.state === 'failed' && entry.lastError ? { sendError: entry.lastError } : {}),
        ...(uploadPercent !== undefined ? { uploadPercent } : {})
      }
      out.push(message)
    }
    return out.sort((a, b) => b.at - a.at)
  }

  failedCount(owner?: string | null): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (owner && entry.owner !== owner) continue
      if (entry.state === 'failed') count += 1
    }
    return count
  }

  async load(): Promise<void> {
    await this.serialize(async () => {
      this.entries.clear()
      this.uploadPercents.clear()
      const rawIndex = await this.deps.storage.get(OUTBOX_INDEX_KEY)
      const ids = Array.isArray(rawIndex) ? [...new Set(rawIndex.filter((v): v is string => typeof v === 'string' && !!v))] : []
      const surviving: string[] = []
      let dirtyIndex = false
      for (const id of ids) {
        const raw = await this.deps.storage.get(outboxItemKey(id))
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          dirtyIndex = true
          continue
        }
        const entry = { ...(raw as OutboxEntry) }
        if (!entry.id || !entry.owner || !entry.to) {
          dirtyIndex = true
          continue
        }
        // Any item left in 'sending' from a prior crash returns to 'queued' on startup.
        if (entry.state === 'sending') entry.state = 'queued'
        this.entries.set(entry.id, entry)
        surviving.push(entry.id)
      }
      if (dirtyIndex) {
        await putCriticalJson(this.deps.storage, OUTBOX_INDEX_KEY, surviving, { maxBytes: OUTBOX_INDEX_BUDGET }).catch(
          error => this.deps.log(`outbox index repair failed: ${String(error)}`)
        )
      }
    })
  }

  /** Idempotent WAL enqueue: writes item + index to Tier 1 storage BEFORE mutating memory.
   *  If persistence fails, memory stays completely clean (zero ghost 'sending' entries). */
  async enqueue(input: OutboxEnqueueInput): Promise<{ entry?: OutboxEntry; duplicate: boolean }> {
    const result = await this.serialize(async () => {
      const existing = this.entries.get(input.id)
      if (existing) return { entry: existing, duplicate: true }
      if (this.sentIds.has(input.id)) return { duplicate: true }

      const entry: OutboxEntry = {
        id: input.id,
        owner: input.owner,
        to: input.to,
        threadId: input.to,
        type: input.type,
        ...(input.type === 'card' ? { card: input.card } : { text: input.text }),
        ...(input.attachments?.length ? { attachments: [...input.attachments] } : {}),
        at: input.at ?? this.now(),
        state: 'queued',
        attempts: 0,
        ...(input.handleOnDelivery ? { handleOnDelivery: input.handleOnDelivery } : {}),
        ...(input.deliveryLine ? { deliveryLine: input.deliveryLine } : {})
      }

      const nextIndex = [...this.entries.keys(), entry.id]
      await putCriticalJson(this.deps.storage, outboxItemKey(entry.id), entry, { maxBytes: OUTBOX_ITEM_BUDGET })
      try {
        await putCriticalJson(this.deps.storage, OUTBOX_INDEX_KEY, nextIndex, { maxBytes: OUTBOX_INDEX_BUDGET })
      } catch (error) {
        // Roll back the orphaned item key so storage stays consistent with memory.
        await this.deps.storage.delete(outboxItemKey(entry.id)).catch(() => {})
        throw error
      }
      this.entries.set(entry.id, entry)
      return { entry, duplicate: false }
    })

    if (!result.duplicate) {
      this.deps.onChanged()
      this.kick()
    }
    return result
  }

  /** Manual user retry for a terminal 'failed' item. Preserves the same idempotent id. */
  async retry(owner: string, id: string): Promise<boolean> {
    const changed = await this.serialize(async () => {
      const existing = this.entries.get(id)
      if (!existing || existing.owner !== owner || existing.state !== 'failed') return false
      const next: OutboxEntry = { ...existing, state: 'queued', attempts: 0 }
      delete next.nextRetryAt
      delete next.lastError
      delete next.terminalError
      await putCriticalJson(this.deps.storage, outboxItemKey(id), next, { maxBytes: OUTBOX_ITEM_BUDGET })
      this.entries.set(id, next)
      return true
    })
    if (changed) {
      this.deps.onChanged()
      this.kick()
    }
    return changed
  }

  /** Explicitly discards a pending or failed outbox item. */
  async discard(owner: string, id: string): Promise<boolean> {
    const removed = await this.serialize(async () => {
      const existing = this.entries.get(id)
      if (!existing || existing.owner !== owner) return false
      const nextIndex = [...this.entries.keys()].filter(item => item !== id)
      await putCriticalJson(this.deps.storage, OUTBOX_INDEX_KEY, nextIndex, { maxBytes: OUTBOX_INDEX_BUDGET })
      await this.deps.storage.delete(outboxItemKey(id)).catch(() => {})
      this.entries.delete(id)
      this.uploadPercents.delete(id)
      return true
    })
    if (removed) this.deps.onChanged()
    return removed
  }

  /** Clears `handleOnDelivery` on any pending reply if the user manually un-marks the source card. */
  async clearHandleOnDelivery(owner: string, sourceId: string): Promise<void> {
    await this.serialize(async () => {
      for (const [id, entry] of this.entries) {
        if (entry.owner !== owner || entry.handleOnDelivery !== sourceId) continue
        const next: OutboxEntry = { ...entry }
        delete next.handleOnDelivery
        await putCriticalJson(this.deps.storage, outboxItemKey(id), next, { maxBytes: OUTBOX_ITEM_BUDGET })
        this.entries.set(id, next)
      }
    })
  }

  /** Schedules eligible outbox items up to `maxConcurrent`, honoring backoff `nextRetryAt`. */
  kick(): void {
    if (this.disposed) return
    const owner = this.deps.me()
    if (!owner) return
    const now = this.now()
    let earliestWait: number | null = null

    for (const entry of this.entries.values()) {
      if (entry.owner !== owner) continue
      if (this.inFlight.has(entry.id)) continue
      if (entry.state === 'failed') continue
      if (entry.state === 'retry_wait') {
        const due = entry.nextRetryAt ?? 0
        if (due > now) {
          earliestWait = earliestWait === null ? due : Math.min(earliestWait, due)
          continue
        }
      }
      if (this.inFlight.size >= this.maxConcurrent) {
        earliestWait = earliestWait === null ? now + 200 : Math.min(earliestWait, now + 200)
        break
      }
      void this.runOne(entry.id)
    }

    this.scheduleTimer(earliestWait)
  }

  private scheduleTimer(targetAt: number | null): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.disposed || targetAt === null) return
    const delay = Math.max(10, targetAt - this.now())
    this.timer = setTimeout(() => {
      this.timer = null
      this.kick()
    }, delay)
    this.timer.unref?.()
  }

  private async updateEntry(id: string, mutate: (current: OutboxEntry) => OutboxEntry | null): Promise<OutboxEntry | null> {
    return this.serialize(async () => {
      const current = this.entries.get(id)
      if (!current) return null
      const next = mutate({ ...current })
      if (!next) return null
      await putCriticalJson(this.deps.storage, outboxItemKey(id), next, { maxBytes: OUTBOX_ITEM_BUDGET })
      this.entries.set(id, next)
      return next
    })
  }

  private async finalizeSent(id: string): Promise<OutboxEntry | null> {
    return this.serialize(async () => {
      const existing = this.entries.get(id)
      if (!existing) return null
      this.rememberSent(id)
      const nextIndex = [...this.entries.keys()].filter(item => item !== id)
      await putCriticalJson(this.deps.storage, OUTBOX_INDEX_KEY, nextIndex, { maxBytes: OUTBOX_INDEX_BUDGET }).catch(
        error => this.deps.log(`outbox index remove ${id} failed: ${String(error)}`)
      )
      await this.deps.storage.delete(outboxItemKey(id)).catch(() => {})
      this.entries.delete(id)
      this.uploadPercents.delete(id)
      return existing
    })
  }

  private async runOne(id: string): Promise<void> {
    if (this.inFlight.has(id) || this.disposed) return
    const snapshot = this.entries.get(id)
    if (!snapshot || snapshot.state === 'failed') return
    if (this.deps.me() !== snapshot.owner) return
    this.inFlight.add(id)
    try {
      const active = await this.updateEntry(id, current => {
        if (current.state === 'failed') return null
        return { ...current, state: 'sending' }
      }).catch(error => {
        this.deps.log(`outbox state update ${id} failed: ${String(error)}`)
        return snapshot
      })
      if (!active || this.deps.me() !== active.owner) return

      const result = await this.deps.deliver(active, percent => {
        if (this.uploadPercents.get(id) !== percent) {
          this.uploadPercents.set(id, percent)
          this.deps.onChanged()
        }
      })

      if (this.deps.me() !== active.owner) return
      const committed = await this.finalizeSent(id)
      if (committed) {
        await this.deps.onSent(committed, result).catch(error => {
          this.deps.log(`outbox post-send ${id} failed: ${String(error)}`)
        })
        this.deps.onChanged()
      }
    } catch (error) {
      if (this.deps.me() !== snapshot.owner) return
      const info = this.deps.classifyError(snapshot, error)
      this.deps.log(`Podpost outbox send ${id} failed (retryable=${info.retryable}): ${info.message}`)
      await this.updateEntry(id, current => {
        const attempts = current.attempts + 1
        if (info.retryable && attempts < this.maxAttempts) {
          return {
            ...current,
            state: 'retry_wait',
            attempts,
            nextRetryAt: this.now() + this.backoffMs(attempts, info.retryAfterMs),
            lastError: info.message
          }
        }
        return {
          ...current,
          state: 'failed',
          attempts,
          nextRetryAt: undefined,
          lastError: info.message,
          terminalError: !info.retryable
        }
      }).catch(persistError => {
        this.deps.log(`outbox failure checkpoint ${id} failed: ${String(persistError)}`)
        const current = this.entries.get(id)
        if (current) {
          current.state = 'failed'
          current.attempts += 1
          current.lastError = info.message
        }
      })
      this.deps.onChanged()
    } finally {
      this.inFlight.delete(id)
      this.kick()
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
