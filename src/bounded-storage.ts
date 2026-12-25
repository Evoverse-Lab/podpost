// Unified bounded storage primitives for Orca's 256 KiB per-key storage contract.
// Separates Tier 1 critical runtime state (strict budget + fail-before-mutate) from
// Tier 2 server-authoritative hot caches (<= 160 KiB LRU eviction + best-effort degrade).
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import type { SharedCard } from './protocol'

/** Host hard limit per storage key in Orca (256 KiB). */
export const ORCA_KEY_LIMIT_BYTES = 256 * 1024
/** Safe upper bound for Tier 1 critical keys, leaving headroom below 256 KiB. */
export const CRITICAL_KEY_BUDGET = 192 * 1024
/** Target hard budget for Tier 2 disposable hot caches. */
export const CACHE_KEY_BUDGET = 160 * 1024

export type StorageLike = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: JsonValue) => Promise<void>
  delete?: (key: string) => Promise<void>
  keys?: () => Promise<string[]>
}

export class StorageBudgetError extends Error {
  readonly code = 'storage_budget_exceeded'
  constructor(
    readonly key: string,
    readonly bytes: number,
    readonly maxBytes: number
  ) {
    super(`Storage key "${key}" exceeds budget (${bytes} B > ${maxBytes} B)`)
    this.name = 'StorageBudgetError'
  }
}

/** Exact UTF-8 serialized JSON byte length. */
export function utf8JsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/** Truncates a UTF-8 string cleanly on code-point boundaries to fit `maxBytes`. */
export function truncateUtf8(text: string, maxBytes: number, suffix = '…'): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const limit = Math.max(0, maxBytes - suffixBytes)
  let bytes = 0
  let out = ''
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (bytes + size > limit) break
    out += ch
    bytes += size
  }
  return out + (suffixBytes <= maxBytes ? suffix : '')
}

/** Compacts an oversized card for Tier 2 hot-cache persistence only (never alters server copy). */
export function compactCardForCache<T extends SharedCard>(card: T, maxContentBytes = 4096): T {
  const notice = '\n\n[本地缓存已截断，重新同步可查看完整内容]'
  const content = Buffer.byteLength(card.content, 'utf8') > maxContentBytes
    ? truncateUtf8(card.content, maxContentBytes, notice)
    : card.content
  const title = truncateUtf8(card.title, 512)
  const tags = card.tags.slice(0, 32).map(tag => truncateUtf8(tag, 128))
  return { ...card, title, content, tags }
}

/** Tier 1 write: enforces exact UTF-8 byte budget, runs domain `prune` if needed,
 *  and throws `StorageBudgetError` BEFORE touching storage or caller state if still over budget. */
export async function putCriticalJson<T>(
  storage: StorageLike,
  key: string,
  value: T,
  options: {
    maxBytes?: number
    prune?: (current: T) => T | null
  } = {}
): Promise<T> {
  const maxBytes = options.maxBytes ?? CRITICAL_KEY_BUDGET
  let candidate = value
  let bytes = utf8JsonBytes(candidate)
  let guard = 0
  while (bytes > maxBytes && options.prune && guard++ < 512) {
    const next = options.prune(candidate)
    if (next === null || next === undefined) break
    const nextBytes = utf8JsonBytes(next)
    if (nextBytes >= bytes) break
    candidate = next
    bytes = nextBytes
  }
  if (bytes > maxBytes) {
    throw new StorageBudgetError(key, bytes, maxBytes)
  }
  await storage.set(key, candidate as unknown as JsonValue)
  return candidate
}

export type CacheWriteResult<T> = {
  persisted: boolean
  value: T
  bytes: number
  error?: unknown
}

/** Tier 2 write: evicts oldest synced entries until `<= maxBytes` (default 160 KiB).
 *  Any underlying storage error is logged and downgraded to memory-only — NEVER throws. */
export async function putBestEffortCache<T>(
  storage: StorageLike,
  key: string,
  value: T,
  options: {
    maxBytes?: number
    evict?: (current: T) => T | null
    log?: (message: string) => void
  } = {}
): Promise<CacheWriteResult<T>> {
  const maxBytes = options.maxBytes ?? CACHE_KEY_BUDGET
  let candidate = value
  let bytes = utf8JsonBytes(candidate)
  let guard = 0
  while (bytes > maxBytes && options.evict && guard++ < 1024) {
    const next = options.evict(candidate)
    if (next === null || next === undefined) break
    const nextBytes = utf8JsonBytes(next)
    if (nextBytes >= bytes) break
    candidate = next
    bytes = nextBytes
  }
  if (bytes > maxBytes) {
    options.log?.(`warn cache "${key}" exceeded ${maxBytes} B after eviction (${bytes} B); skipping disk write`)
    return { persisted: false, value: candidate, bytes }
  }
  try {
    await storage.set(key, candidate as unknown as JsonValue)
    return { persisted: true, value: candidate, bytes }
  } catch (error) {
    options.log?.(`warn best-effort cache write "${key}" failed (${bytes} B): ${String(error)}`)
    return { persisted: false, value: candidate, bytes, error }
  }
}
