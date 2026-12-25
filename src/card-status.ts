// Public Podpost progress projected from local handoffs.
import type { ChatDeps } from './chat'
import { putCriticalJson } from './bounded-storage'
import type { CardStatus, OrcaHandoff, PublicTarget } from './protocol'

const STATES = new Set<CardStatus['state']>(['received', 'working', 'stalled', 'done', 'returned', 'unfinished', 'failed', 'context', 'handled'])
const FINAL = new Set<CardStatus['state']>(['done', 'returned', 'unfinished', 'failed'])
export const CARD_STATUS_KEY = 'card-status:v2'
export const CARD_STATUS_BUDGET = 32 * 1024
const SENT_STATUS_LRU = 200
type Update = PublicTarget & { state: CardStatus['state'] }
export type Publication = { to: string; event: CardStatus; pending: boolean }

export function pruneCardStatuses(entries: Record<string, Publication>, sentLimit = SENT_STATUS_LRU): Record<string, Publication> {
  const pending: [string, Publication][] = []
  const sent: [string, Publication][] = []
  for (const pair of Object.entries(entries)) {
    if (pair[1]?.pending) pending.push(pair)
    else if (pair[1]?.event) sent.push(pair)
  }
  sent.sort((a, b) => (b[1].event.at ?? 0) - (a[1].event.at ?? 0))
  return Object.fromEntries([...pending, ...sent.slice(0, sentLimit)])
}

function shrinkCardStatuses(entries: Record<string, Publication>): Record<string, Publication> | null {
  const sent = Object.entries(entries).filter(([, value]) => !value.pending)
  if (sent.length > 0) {
    sent.sort((a, b) => (b[1].event.at ?? 0) - (a[1].event.at ?? 0))
    const keep = sent.slice(0, Math.floor(sent.length / 2))
    const pending = Object.entries(entries).filter(([, value]) => value.pending)
    return Object.fromEntries([...pending, ...keep])
  }
  const pending = Object.entries(entries).sort((a, b) => (b[1].event.at ?? 0) - (a[1].event.at ?? 0))
  if (pending.length <= 1) return null
  return Object.fromEntries(pending.slice(0, Math.floor(pending.length / 2)))
}

function label(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const name = value.trim()
  if (!/^[\p{L}\p{M}\p{N} ._-]{1,80}$/u.test(name)) return
  if (/^(?:term_|ctx_|dispatch_|run_|task_|structworker_|orca_session_id|[a-f\d]{8}-[a-f\d]{4}-)/i.test(name)) return
  return name
}

function publicTarget(target: PublicTarget): PublicTarget {
  const agent = label(target.agent)
  const workspaceName = label(target.workspaceName)
  const host = label(target.host)
  return { ...(agent && { agent }), ...(workspaceName && { workspaceName }), ...(host && { host }) }
}

export function handoffUpdate(h: OrcaHandoff, resultDelivered: boolean): Update {
  const target = h.target
  let state: CardStatus['state'] = 'working'
  if (h.mode === 'context') state = 'context'
  else if (h.state === 'failed') state = h.result ? 'unfinished' : 'failed'
  else if (h.state === 'done') state = h.autoSend && resultDelivered ? 'returned' : 'done'
  else if (h.state === 'stalled') state = 'stalled'
  return { state, ...publicTarget({
    agent: target.kind === 'bot' ? target.bot : target.agent,
    workspaceName: target.kind === 'bot' ? undefined : target.workspaceName,
    host: target.host?.kind === 'remote' ? target.host.environment : undefined
  }) }
}

function coarse(event: CardStatus): CardStatus {
  const { cardId, by, at, state } = event
  const general = state === 'done' || state === 'returned' ? 'done'
    : ['context', 'handled', 'failed', 'unfinished'].includes(state) ? 'handled' : 'received'
  return { cardId, by, at, state: general }
}

export function parseStatus(raw: unknown, from: unknown): CardStatus | null {
  if (!raw || typeof raw !== 'object') return null
  const event = raw as CardStatus
  if (!event.by || event.by !== from || typeof event.cardId !== 'string' || !event.cardId ||
      !Number.isSafeInteger(event.at) || event.at < 1 || !STATES.has(event.state)) return null
  return { cardId: event.cardId, by: event.by, at: event.at, state: event.state, ...publicTarget(event) }
}

export class CardStatusService {
  private entries: Record<string, Publication> = {}
  private writes: Promise<unknown> = Promise.resolve()
  private retry: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private readonly sending = new Set<string>()
  private readonly privacy = new Map<string, boolean>()

  constructor(private readonly deps: ChatDeps) {}

  async init(): Promise<void> {
    const raw = await this.deps.storage.get(CARD_STATUS_KEY)
    this.entries = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? pruneCardStatuses(raw as Record<string, Publication>)
      : {}
  }

  async details(owner: string): Promise<boolean> {
    if (!this.privacy.has(owner)) {
      const stored = await this.deps.storage.get(`card-status-details:${owner}`)
      if (!this.privacy.has(owner)) this.privacy.set(owner, stored !== false)
    }
    return this.privacy.get(owner)!
  }

  async setDetails(owner: string, enabled: boolean): Promise<void> {
    await this.deps.storage.set(`card-status-details:${owner}`, enabled)
    this.privacy.set(owner, enabled)
    if (!enabled) {
      await this.commit(entries => {
        for (const [key, entry] of Object.entries(entries)) {
          if (entry.event.by === owner && entry.pending) {
            entries[key] = { ...entry, event: coarse(entry.event) }
          }
        }
      })
    }
  }

  /** Serialized copy-on-write commit: memory updates only after Tier 1 budget-checked persist succeeds. */
  private commit(mutate: (entries: Record<string, Publication>) => void): Promise<void> {
    const task = this.writes.catch(() => {}).then(async () => {
      const next: Record<string, Publication> = { ...this.entries }
      mutate(next)
      const pruned = pruneCardStatuses(next)
      const saved = await putCriticalJson(this.deps.storage, CARD_STATUS_KEY, pruned, {
        maxBytes: CARD_STATUS_BUDGET,
        prune: shrinkCardStatuses
      })
      this.entries = saved
    })
    this.writes = task.catch(() => {})
    return task
  }

  async publish(owner: string, id: string | undefined, thread: string, update: Update): Promise<void> {
    if (!id || owner === thread) return
    await this.deps.ready()
    const key = JSON.stringify([owner, thread, id])
    const source = this.deps.inbox.messages.find(m => m.id === id && m.card && m.from === thread && m.to === owner)
    if (!source && !this.entries[key]) return
    const details = await this.details(owner)
    const previous = this.entries[key]?.event
    const at = Math.max(Date.now(), (previous?.at ?? 0) + 1)
    const full = { cardId: id, by: owner, at, state: update.state, ...publicTarget(update) }
    const event = details ? full : coarse(full)
    await this.commit(entries => {
      entries[key] = { to: thread, event, pending: true }
    })
    if (this.deps.me() !== owner || this.entries[key]?.event.at !== event.at) return
    void this.flush(key)
  }

  async manual(owner: string, id: string, handled: boolean): Promise<void> {
    const source = this.deps.inbox.messages.find(m => m.id === id && m.card && m.to === owner)
    if (source) await this.publish(owner, id, source.from, { state: handled ? 'handled' : 'received' })
  }

  async returned(owner: string, to: string, id: string): Promise<void> {
    const previous = this.entries[JSON.stringify([owner, to, id])]?.event
    if (previous) await this.publish(owner, id, to, { ...publicTarget(previous), state: previous.state === 'unfinished' ? 'unfinished' : 'returned' })
  }

  resume(): void {
    for (const key of Object.keys(this.entries)) {
      if (this.entries[key]?.pending) void this.flush(key)
    }
  }

  private async flush(key: string): Promise<void> {
    if (this.sending.has(key)) return
    this.sending.add(key)
    try {
      while (this.entries[key]?.pending) {
        const { event } = this.entries[key]
        if (event.by !== this.deps.me()) break
        const client = this.deps.client()
        if (!client) break
        if (event.by !== this.deps.me() || this.entries[key].event !== event) continue
        await client.postStatus(event)
        await this.commit(entries => {
          if (entries[key]?.event.at === event.at) entries[key] = { ...entries[key], pending: false }
        })
      }
    } catch (error) {
      this.deps.log(`Podpost card status: ${String(error)}`)
      if (!this.stopped && !this.retry) {
        this.retry = setTimeout(() => {
          this.retry = null
          this.resume()
        }, 30_000)
        this.retry.unref?.()
      }
    } finally {
      this.sending.delete(key)
    }
  }

  dispose(): void {
    this.stopped = true
    if (this.retry) clearTimeout(this.retry)
  }

  async receive(event: CardStatus, me: string): Promise<void> {
    const result = await this.deps.inbox.remoteStatus(me, event, FINAL.has(event.state))
    if (!result || this.deps.me() !== me) return
    this.deps.postChat()
    if (result.notify) {
      const state = event.state === 'failed' ? '处理失败' : event.state === 'unfinished' ? '未完成' : '已完成'
      await this.deps.notify(`${event.by}${event.agent ? ' 的 ' + event.agent : ''} ${state}《${result.title}》`, undefined, event.by)
    }
  }
}
