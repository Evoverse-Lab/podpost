// One-time idempotent account storage migration (v1 -> v2) with self-healing
// for legacy oversized keys (`chat`, `orca-handoffs`, `private-work`, `card-status-outbox`, `rooms-cache:*`).
// Never touches global auth keys (`username`, `session.backend`, `podpost_token`).
import type { OrcaWorkerApi } from 'orca/worker'
import {
  CACHE_KEY_BUDGET,
  putBestEffortCache,
  putCriticalJson,
  truncateUtf8
} from './bounded-storage'
import { CARD_STATUS_BUDGET, CARD_STATUS_KEY, pruneCardStatuses, type Publication } from './card-status'
import { handoffDeliveryId } from './idempotency'
import {
  CHAT_CACHE_KEY,
  CHAT_LIMIT,
  CHAT_META_BUDGET,
  CHAT_META_KEY,
  evictChatCache,
  pruneChatMeta,
  pruneMarks,
  pruneNotified,
  type OutboxMessage
} from './inbox'
import {
  OUTBOX_INDEX_BUDGET,
  OUTBOX_INDEX_KEY,
  OUTBOX_ITEM_BUDGET,
  outboxItemKey,
  type OutboxEntry
} from './outbox'
import type { ChatMessage, Handled, Work } from './protocol'
import { evictRoomCache, type RoomCache } from './rooms'
import {
  compactWork,
  MISSING_BUDGET,
  MISSING_KEY,
  pruneMissingNotices,
  pruneWorkForBudget,
  WORK_BUDGET,
  WORK_KEY
} from './work-store'

export const STORAGE_SCHEMA_VERSION_KEY = 'storage.schema-version'
export const STORAGE_SCHEMA_VERSION = 2

export const LEGACY_CHAT_KEY = 'chat'
export const LEGACY_HANDOFFS_KEY = 'orca-handoffs'
export const LEGACY_WORK_KEY = 'private-work'
export const LEGACY_CARD_STATUS_KEY = 'card-status-outbox'

export const HANDOFFS_ACTIVE_KEY = 'handoffs:active:v2'
export const HANDOFFS_RECENT_KEY = 'handoffs:recent:v2'
export const HANDOFFS_ACTIVE_BUDGET = 64 * 1024
export const HANDOFFS_RECENT_BUDGET = 32 * 1024
export const HANDOFFS_RECENT_LIMIT = 50

export type MigrationSummary = {
  migrated: boolean
  outboxExtracted: number
  duplicatesCollapsed: number
  handoffsActive: number
  handoffsRecent: number
  roomsTrimmed: number
}

function autoResultDedupKey(msg: ChatMessage): string | null {
  if (!msg.card || !msg.card.tags.includes('agent-result')) return null
  const reTag = msg.card.tags.find(tag => tag.startsWith('re:')) ?? ''
  return JSON.stringify([msg.from, msg.to, msg.card.title, reTag])
}

/** Compact summary for a completed/delivered handoff stored in Tier 2 `handoffs:recent:v2`. */
export function compactCompletedHandoff<T extends { handoff: { result?: string; error?: string }; report?: string }>(entry: T): T {
  const { report: _dropped, ...rest } = entry
  const handoff = { ...entry.handoff }
  if (typeof handoff.result === 'string' && Buffer.byteLength(handoff.result, 'utf8') > 512) {
    handoff.result = truncateUtf8(handoff.result, 512)
  }
  if (typeof handoff.error === 'string' && Buffer.byteLength(handoff.error, 'utf8') > 1024) {
    handoff.error = truncateUtf8(handoff.error, 1024)
  }
  return { ...rest, handoff } as T
}

function isLegacyHandoffOpen(entry: { handoff?: { mode?: string; state?: string; result?: string; roomId?: string }; delivered?: boolean }): boolean {
  const h = entry.handoff
  if (!h) return false
  if (h.roomId) return !entry.delivered
  return h.mode !== 'context' && (!['done', 'failed'].includes(h.state ?? '') || (!!h.result && !entry.delivered))
}

export async function migrateAccountStorage(
  storage: OrcaWorkerApi['storage'],
  log: (message: string) => void
): Promise<MigrationSummary> {
  const summary: MigrationSummary = {
    migrated: false,
    outboxExtracted: 0,
    duplicatesCollapsed: 0,
    handoffsActive: 0,
    handoffsRecent: 0,
    roomsTrimmed: 0
  }

  const version = await storage.get(STORAGE_SCHEMA_VERSION_KEY).catch(() => null)
  if (version === STORAGE_SCHEMA_VERSION) return summary

  // 1. Migrate legacy `chat` -> `outbox:item:*` + `outbox:index:v2` + `chat:meta:v2` + `chat:cache:v2`
  try {
    const rawChat = await storage.get(LEGACY_CHAT_KEY)
    if (rawChat && typeof rawChat === 'object' && !Array.isArray(rawChat)) {
      const legacy = rawChat as { messages?: unknown; unread?: unknown; marks?: Record<string, Handled>; notified?: string[] }
      const allMessages = Array.isArray(legacy.messages) ? (legacy.messages as OutboxMessage[]) : []
      const pending: OutboxMessage[] = []
      const synced: ChatMessage[] = []

      for (const msg of allMessages) {
        if (!msg || typeof msg.id !== 'string' || !msg.from || !msg.to) continue
        if ((msg.sendState === 'sending' || msg.sendState === 'failed') && msg.type !== 'system') {
          pending.push(msg)
        } else {
          const { handleOnDelivery: _h, deliveryLine: _d, ...clean } = msg
          synced.push(clean)
        }
      }

      // Deduplicate identical legacy unsent `agent-result` cards (from pre-fix burst loops).
      const seenAuto = new Set<string>()
      const existingIndexRaw = await storage.get(OUTBOX_INDEX_KEY).catch(() => null)
      const outboxIds = new Set<string>(
        Array.isArray(existingIndexRaw) ? existingIndexRaw.filter((v): v is string => typeof v === 'string' && !!v) : []
      )
      // Sort oldest-first so we preserve the earliest attempt.
      pending.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
      for (const msg of pending) {
        const dedup = autoResultDedupKey(msg)
        if (dedup) {
          if (seenAuto.has(dedup)) {
            summary.duplicatesCollapsed += 1
            continue
          }
          seenAuto.add(dedup)
        }
        if (outboxIds.has(msg.id)) continue
        const entry: OutboxEntry = {
          id: msg.id,
          owner: msg.from,
          to: msg.to,
          threadId: msg.threadId || msg.to,
          type: msg.type === 'card' ? 'card' : 'text',
          ...(msg.type === 'card' ? { card: msg.card } : { text: msg.text }),
          ...(msg.attachments?.length ? { attachments: [...msg.attachments] } : {}),
          at: typeof msg.at === 'number' ? msg.at : Date.now(),
          state: msg.sendState === 'failed' ? 'failed' : 'queued',
          attempts: 0,
          ...(msg.sendError ? { lastError: msg.sendError } : {}),
          ...(msg.handleOnDelivery ? { handleOnDelivery: msg.handleOnDelivery } : {}),
          ...(msg.deliveryLine ? { deliveryLine: msg.deliveryLine } : {})
        }
        try {
          await putCriticalJson(storage, outboxItemKey(entry.id), entry, { maxBytes: OUTBOX_ITEM_BUDGET })
          outboxIds.add(entry.id)
          summary.outboxExtracted += 1
        } catch (error) {
          log(`warn migration skipped oversized outbox item ${entry.id}: ${String(error)}`)
        }
      }
      if (outboxIds.size > 0) {
        await putCriticalJson(storage, OUTBOX_INDEX_KEY, [...outboxIds], { maxBytes: OUTBOX_INDEX_BUDGET })
      }

      const existingMeta = await storage.get(CHAT_META_KEY).catch(() => null)
      if (!existingMeta) {
        const marks = legacy.marks && typeof legacy.marks === 'object' ? pruneMarks(legacy.marks) : {}
        const notified = Array.isArray(legacy.notified) ? pruneNotified(legacy.notified) : []
        await putCriticalJson(storage, CHAT_META_KEY, {
          unread: typeof legacy.unread === 'number' ? legacy.unread : 0,
          marks,
          notified
        }, { maxBytes: CHAT_META_BUDGET, prune: pruneChatMeta })
      }

      const existingCache = await storage.get(CHAT_CACHE_KEY).catch(() => null)
      if (!existingCache) {
        synced.sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
        await putBestEffortCache(storage, CHAT_CACHE_KEY, { messages: synced.slice(0, CHAT_LIMIT) }, {
          maxBytes: CACHE_KEY_BUDGET,
          evict: evictChatCache,
          log
        })
      }

      await storage.delete(LEGACY_CHAT_KEY)
      summary.migrated = true
    }
  } catch (error) {
    log(`warn migration of legacy chat failed: ${String(error)}`)
  }

  // 2. Migrate legacy `orca-handoffs` -> `handoffs:active:v2` + `handoffs:recent:v2`
  try {
    const rawHandoffs = await storage.get(LEGACY_HANDOFFS_KEY)
    if (Array.isArray(rawHandoffs)) {
      const valid = rawHandoffs.filter(item => item && typeof item === 'object' && !Array.isArray(item) && (item as { handoff?: { id?: string } }).handoff?.id)
      const active: Record<string, unknown>[] = []
      const recent: Record<string, unknown>[] = []
      for (const raw of valid) {
        const entry = { ...(raw as Record<string, unknown>) }
        const h = entry.handoff as { id: string; result?: string; error?: string; updatedAt?: number; at?: number }
        if (isLegacyHandoffOpen(entry as Parameters<typeof isLegacyHandoffOpen>[0])) {
          if (!entry.deliveryId) entry.deliveryId = handoffDeliveryId(h.id)
          // Avoid storing duplicated report alongside result.
          if (h.result && entry.report) delete entry.report
          active.push(entry)
        } else {
          recent.push(compactCompletedHandoff(entry as { handoff: { result?: string; error?: string }; report?: string }))
        }
      }
      recent.sort((a, b) => {
        const ha = a.handoff as { updatedAt?: number; at?: number }
        const hb = b.handoff as { updatedAt?: number; at?: number }
        return (hb.updatedAt ?? hb.at ?? 0) - (ha.updatedAt ?? ha.at ?? 0)
      })
      const trimmedRecent = recent.slice(0, HANDOFFS_RECENT_LIMIT)
      if (!(await storage.get(HANDOFFS_ACTIVE_KEY).catch(() => null))) {
        await putCriticalJson(storage, HANDOFFS_ACTIVE_KEY, active, {
          maxBytes: HANDOFFS_ACTIVE_BUDGET,
          prune: list => {
            if (list.length <= 1) return null
            return list.slice(1)
          }
        })
      }
      if (!(await storage.get(HANDOFFS_RECENT_KEY).catch(() => null))) {
        await putBestEffortCache(storage, HANDOFFS_RECENT_KEY, trimmedRecent, {
          maxBytes: HANDOFFS_RECENT_BUDGET,
          evict: list => (list.length > 0 ? list.slice(0, list.length - 1) : null),
          log
        })
      }
      summary.handoffsActive = active.length
      summary.handoffsRecent = trimmedRecent.length
      await storage.delete(LEGACY_HANDOFFS_KEY)
      summary.migrated = true
    }
  } catch (error) {
    log(`warn migration of legacy orca-handoffs failed: ${String(error)}`)
  }

  // 3. Migrate legacy `private-work` -> `work:v2`
  try {
    const rawWork = await storage.get(LEGACY_WORK_KEY)
    if (rawWork && typeof rawWork === 'object' && !Array.isArray(rawWork)) {
      const legacy = rawWork as Partial<Work>
      const work: Work = {
        tasks: Array.isArray(legacy.tasks) ? legacy.tasks : [],
        drafts: Array.isArray(legacy.drafts) ? legacy.drafts : []
      }
      if (!(await storage.get(WORK_KEY).catch(() => null))) {
        await putCriticalJson(storage, WORK_KEY, compactWork(work), {
          maxBytes: WORK_BUDGET,
          prune: pruneWorkForBudget
        })
      }
      await storage.delete(LEGACY_WORK_KEY)
      summary.migrated = true
    }
  } catch (error) {
    log(`warn migration of legacy private-work failed: ${String(error)}`)
  }

  // 4. Migrate legacy `card-status-outbox` -> `card-status:v2`
  try {
    const rawStatus = await storage.get(LEGACY_CARD_STATUS_KEY)
    if (rawStatus && typeof rawStatus === 'object' && !Array.isArray(rawStatus)) {
      if (!(await storage.get(CARD_STATUS_KEY).catch(() => null))) {
        const pruned = pruneCardStatuses(rawStatus as Record<string, Publication>)
        await putCriticalJson(storage, CARD_STATUS_KEY, pruned, {
          maxBytes: CARD_STATUS_BUDGET,
          prune: current => {
            const entries = Object.entries(current)
            if (entries.length <= 1) return null
            const sent = entries.filter(([, value]) => !value.pending).sort((a, b) => (b[1].event.at ?? 0) - (a[1].event.at ?? 0))
            if (sent.length) {
              const pending = entries.filter(([, value]) => value.pending)
              return Object.fromEntries([...pending, ...sent.slice(0, Math.floor(sent.length / 2))])
            }
            return Object.fromEntries(entries.slice(0, Math.floor(entries.length / 2)))
          }
        })
      }
      await storage.delete(LEGACY_CARD_STATUS_KEY)
      summary.migrated = true
    }
  } catch (error) {
    log(`warn migration of legacy card-status-outbox failed: ${String(error)}`)
  }

  // 5. Prune `result-missing` in place
  try {
    const rawMissing = await storage.get(MISSING_KEY)
    if (rawMissing && typeof rawMissing === 'object' && !Array.isArray(rawMissing)) {
      const pruned = pruneMissingNotices(rawMissing as Record<string, number>)
      await putCriticalJson(storage, MISSING_KEY, pruned, { maxBytes: MISSING_BUDGET })
    }
  } catch (error) {
    log(`warn pruning result-missing failed: ${String(error)}`)
  }

  // 6. Audit & trim existing `rooms-cache:*` entries (<= 160 KiB) and drop corrupt caches
  try {
    const keys = await storage.keys()
    for (const key of keys) {
      if (!key.startsWith('rooms-cache:')) continue
      let raw: unknown
      try {
        raw = await storage.get(key)
      } catch {
        await storage.delete(key).catch(() => {})
        summary.roomsTrimmed += 1
        continue
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !(raw as RoomCache).room?.id || !Array.isArray((raw as RoomCache).messages)) {
        await storage.delete(key).catch(() => {})
        summary.roomsTrimmed += 1
        continue
      }
      const bytes = Buffer.byteLength(JSON.stringify(raw), 'utf8')
      if (bytes > CACHE_KEY_BUDGET) {
        await putBestEffortCache(storage, key, raw as RoomCache, {
          maxBytes: CACHE_KEY_BUDGET,
          evict: evictRoomCache,
          log
        })
        summary.roomsTrimmed += 1
        summary.migrated = true
      }
    }
  } catch (error) {
    log(`warn rooms-cache audit failed: ${String(error)}`)
  }

  await storage.set(STORAGE_SCHEMA_VERSION_KEY, STORAGE_SCHEMA_VERSION).catch(error => {
    log(`warn schema version write failed: ${String(error)}`)
  })
  return summary
}
