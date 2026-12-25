// A device keeps one last-write-wins register per touched conversation, including
// explicit unhide operations so a delayed hide cannot resurrect an old preference.
import type { OrcaWorkerApi } from 'orca/worker'
import { putCriticalJson } from './bounded-storage'
import { codedError } from './util'

const HIDDEN_BUDGET = 32 * 1024
const HIDDEN_LIMIT = 500

type Action = 'hide' | 'unhide'
type Operation = { action: Action | 'message'; at: number }
type Entry = Operation & { hidden: boolean }
// At equal times a hide survives a message, while an explicit unhide wins over a hide.
const precedence = { message: 0, hide: 1, unhide: 2 }
type Account = { owner: string; storageKey: string; entries?: Record<string, Entry>; latest: Map<string, number> }
type Hidden = { hidden: Record<string, number> }

function validKey(key: unknown): key is string {
  if (typeof key !== 'string' || key.length > 512) return false
  const sep = key.indexOf(':')
  return (key.startsWith('dm:') || key.startsWith('room:')) && !!key.slice(sep + 1).trim()
}

function entriesOf(raw: unknown, legacy = false): Record<string, Entry> {
  const entries: Record<string, Entry> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return entries
  for (const [key, value] of Object.entries(raw)) {
    if (!validKey(key) || !value || typeof value !== 'object' || !timestamp(value.at) ||
        !['hide', 'unhide', 'message'].includes(value.action)) continue
    const hidden = value.action === 'hide'
    if (legacy || value.hidden === hidden) entries[key] = { action: value.action, at: value.at, hidden }
  }
  return entries
}

function pruneHiddenEntries(entries: Record<string, Entry>, limit = HIDDEN_LIMIT): Record<string, Entry> {
  const list = Object.entries(entries)
  if (list.length <= limit) return entries
  // Prefer keeping active hides, then newest tombstones.
  const active = list.filter(([, entry]) => entry.hidden).sort((a, b) => b[1].at - a[1].at)
  const tombstones = list.filter(([, entry]) => !entry.hidden).sort((a, b) => b[1].at - a[1].at)
  return Object.fromEntries([...active, ...tombstones].slice(0, limit))
}

function shrinkHiddenEntries(entries: Record<string, Entry>): Record<string, Entry> | null {
  const tombstones = Object.entries(entries).filter(([, entry]) => !entry.hidden)
  if (tombstones.length > 0) {
    tombstones.sort((a, b) => b[1].at - a[1].at)
    const active = Object.entries(entries).filter(([, entry]) => entry.hidden)
    return Object.fromEntries([...active, ...tombstones.slice(0, Math.floor(tombstones.length / 2))])
  }
  const all = Object.entries(entries).sort((a, b) => b[1].at - a[1].at)
  if (all.length <= 1) return null
  return Object.fromEntries(all.slice(0, Math.floor(all.length / 2)))
}

function newer(entry: Operation, before?: Entry) {
  return !before || entry.at > before.at || (entry.at === before.at && precedence[entry.action] > precedence[before.action])
}

function timestamp(at: unknown): at is number {
  return typeof at === 'number' && at >= 0 && at < Number.MAX_SAFE_INTEGER
}

export class HiddenConversations {
  private account: Account | null = null
  private tail: Promise<unknown> = Promise.resolve()

  constructor(private readonly storage: Pick<OrcaWorkerApi['storage'], 'get' | 'set'>, private readonly deps: {
    changed(value: Hidden): void
    persist?(owner: string): void
    read(owner: string, key: string, at: number, local: boolean): Promise<void>
  }) {}

  private snapshot(): Hidden {
    const hidden: Record<string, number> = {}
    for (const [key, entry] of Object.entries(this.account?.entries ?? {})) {
      if (entry.action === 'hide') hidden[key] = entry.at
    }
    return { hidden }
  }

  private run<T>(work: () => Promise<T>) {
    const task = this.tail.then(work)
    this.tail = task.catch(() => {})
    return task
  }

  private async load(account: Account) {
    if (!account.entries) {
      account.entries = pruneHiddenEntries(entriesOf(await this.storage.get(account.storageKey), true))
    }
    return account.entries
  }

  private save(key: string, entries: Record<string, Entry>): Promise<Record<string, Entry>> {
    return putCriticalJson(this.storage, key, pruneHiddenEntries(entries), {
      maxBytes: HIDDEN_BUDGET,
      prune: shrinkHiddenEntries
    })
  }

  select(owner: string | null) {
    if (owner && this.account?.owner === owner) return Promise.resolve()
    const account = owner ? { owner, storageKey: 'hidden-conversations:' + encodeURIComponent(owner), latest: new Map<string, number>() } : null
    this.account = account
    if (!account) {
      this.deps.changed({ hidden: {} })
      return Promise.resolve()
    }
    return this.run(async () => {
      await this.load(account)
      if (account === this.account) this.deps.changed(this.snapshot())
    })
  }

  list() {
    return this.run(async () => {
      if (this.account) await this.load(this.account)
      return this.snapshot()
    })
  }

  private async apply(account: Account, entries: Record<string, Entry>, update: Operation & { key: string }, local: boolean) {
    const { key, action, at } = update
    const before = entries[key]
    if (!newer(update, before)) return
    if (action === 'hide' && (account.latest.get(key) ?? 0) > at && !local) return
    if (account !== this.account) return
    const next = { ...entries, [key]: { action, at, hidden: action === 'hide' } }
    account.entries = await this.save(account.storageKey, next)
    if (account !== this.account) return
    try {
      if (action === 'hide') await this.deps.read(account.owner, key, at, local)
    } finally {
      if (account === this.account) {
        this.deps.changed(this.snapshot())
        if (local || action === 'message') this.deps.persist?.(account.owner)
      }
    }
  }

  exportSnapshot(owner = this.account?.owner) {
    const account = this.account
    return this.run(async () => account && account === this.account && account.owner === owner
      ? { ...await this.load(account) } : {})
  }

  mergeSnapshot(snapshot: unknown, owner = this.account?.owner) {
    const account = this.account
    return this.run(async () => {
      if (!account || account !== this.account || account.owner !== owner) return
      const current = await this.load(account)
      const next = { ...current }
      const changed: [string, Entry][] = []
      let restored = false
      for (const [key, incoming] of Object.entries(entriesOf(snapshot))) {
        const latest = account.latest.get(key) ?? 0
        const entry: Entry = incoming.hidden && latest > incoming.at ? { action: 'message', at: latest, hidden: false } : incoming
        if (!newer(entry, current[key])) continue
        next[key] = entry
        changed.push([key, entry])
        if (entry !== incoming) restored = true
      }
      if (!changed.length || account !== this.account) return
      account.entries = await this.save(account.storageKey, next)
      if (account !== this.account) return
      this.deps.changed(this.snapshot())
      if (restored) this.deps.persist?.(account.owner)
      for (const [key, entry] of changed) {
        if (entry.hidden && account === this.account) await this.deps.read(account.owner, key, entry.at, false)
      }
    })
  }

  change(action: Action, key: string) {
    if (!validKey(key)) throw codedError('invalid_params', '会话键须为 dm:<用户名> 或 room:<房间 ID>')
    const account = this.account
    return this.run(async () => {
      if (account && this.account === account) {
        const entries = await this.load(account)
        const at = Math.max(Date.now(), (entries[key]?.at ?? 0) + 1)
        await this.apply(account, entries, { action, key, at }, true)
      }
      if (account !== this.account) throw codedError('conflict', '账号已切换')
      return this.snapshot()
    })
  }

  // Return the prior read cutoff, including when a newer message restores the conversation.
  activity(owner: string, key: string, at: number) {
    const account = this.account
    if (account?.owner !== owner || !timestamp(at)) return
    return this.run(async () => {
      const entries = await this.load(account)
      if (this.account !== account) return
      account.latest.set(key, Math.max(at, account.latest.get(key) ?? 0))
      const entry = entries[key]
      if (entry?.action !== 'hide') return
      if (at > entry.at) await this.apply(account, entries, { key, action: 'message', at }, false)
      return entry.at
    })
  }
}

/** Merge the account's server snapshot with its pending local preferences. */
export class LiteHiddenPreferenceSync {
  private task?: Promise<void>
  private dirty = false

  constructor(private readonly owner: string, private readonly hidden: HiddenConversations,
    private readonly client: Pick<import('./lite-client').LiteClient, 'hidden' | 'mergeHidden'>,
    private readonly current: () => boolean) {}

  publish(): Promise<void> {
    this.dirty = true
    this.task ??= this.sync().finally(() => { this.task = undefined })
    return this.task
  }

  private async sync() {
    while (this.dirty && this.current()) {
      this.dirty = false
      const remote = (await this.client.hidden()).entries
      if (!this.current()) return
      await this.hidden.mergeSnapshot(remote, this.owner)
      const local = await this.hidden.exportSnapshot(this.owner)
      for (const [key, entry] of Object.entries(local)) {
        if (!this.current()) return
        if (!newer(entry, remote[key])) continue
        try {
          const merged = await this.client.mergeHidden({ entries: { [key]: entry } })
          if (this.current()) await this.hidden.mergeSnapshot(merged.entries, this.owner)
        } catch (error) {
          if (![403, 404].includes((error as { status?: number }).status ?? 0)) throw error
        }
      }
    }
  }
}
