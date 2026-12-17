// Public Podpost progress projected from local handoffs.
import type { ChatDeps } from './chat'
import type { CardStatus, OrcaHandoff, PublicTarget } from './protocol'

const STATES = new Set<CardStatus['state']>(['received', 'working', 'stalled', 'done', 'returned', 'unfinished', 'failed', 'context', 'handled'])
const FINAL = new Set<CardStatus['state']>(['done', 'returned', 'unfinished', 'failed'])
const STORE = 'card-status-outbox'
type Update = PublicTarget & { state: CardStatus['state'] }
type Publication = { to: string; event: CardStatus; pending: boolean }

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
  private writes: Promise<void> = Promise.resolve()
  private retry: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private readonly sending = new Set<string>()
  private readonly privacy = new Map<string, boolean>()

  constructor(private readonly deps: ChatDeps) {}

  async init(): Promise<void> {
    this.entries = (await this.deps.storage.get(STORE) as Record<string, Publication> | null) ?? {}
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
      for (const entry of Object.values(this.entries)) {
        if (entry.event.by === owner && entry.pending) entry.event = coarse(entry.event)
      }
      await this.save()
    }
  }

  private save(): Promise<void> {
    const next = this.writes.catch(() => {}).then(() => this.deps.storage.set(STORE, this.entries))
    this.writes = next
    return next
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
    this.entries[key] = { to: thread, event, pending: true }
    await this.save()
    if (this.deps.me() !== owner || this.entries[key].event !== event) return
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
    for (const key of Object.keys(this.entries)) void this.flush(key)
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
        if (this.entries[key].event === event) this.entries[key].pending = false
        await this.save()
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
