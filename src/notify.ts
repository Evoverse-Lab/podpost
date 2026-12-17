// Desktop notifications and the unread badge: failures never break the message flow.
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { NativeNotifier, spawnNative, type NativeSpawn } from './native-notify'

/** contributes.statusBarItems id of the unread badge. */
const STATUS_ITEM = 'inbox'
/** orca.storage key of the settings page's 系统通知 switch. */
const ENABLED_KEY = 'system-notifications'
/** One thread: at most one desktop notification per window; the rest only move the badge. */
const THREAD_WINDOW_MS = 5_000
/** Everything: at most this many notifications per window. */
const GLOBAL_WINDOW_MS = 60_000
const GLOBAL_LIMIT = 20

/** The slice of orca.storage the switch needs; the host's full API satisfies it. */
export type NotifyStore = {
  get(key: string): Promise<JsonValue>
  set(key: string, value: JsonValue): Promise<unknown>
}

export type NotifyDeps = {
  host: OrcaWorkerApi['host']
  storage: NotifyStore
  unread: () => number
  log: (message: string) => void
  /** Test seams: the system command runner, the platform and the clock. */
  spawn?: NativeSpawn
  platform?: NodeJS.Platform
  now?: () => number
}

export class NotifyService {
  private readonly native: NativeNotifier
  private readonly now: () => number
  /** Settings page switch; on unless the person turned it off. */
  private systemEnabled = true
  /** threadId -> when its last notification went out. */
  private readonly threadSent = new Map<string, number>()
  private globalSent: number[] = []
  /** One log per process: a missing notify-send must not flood the log. */
  private nativeFailureLogged = false

  constructor(private readonly deps: NotifyDeps) {
    this.native = new NativeNotifier(deps.spawn ?? spawnNative, deps.platform ?? process.platform)
    this.now = deps.now ?? Date.now
  }

  /** Reads the switch before any message can notify; an unreadable store keeps it on. */
  async init(): Promise<void> {
    try {
      this.systemEnabled = (await this.deps.storage.get(ENABLED_KEY)) !== false
    } catch {
      this.systemEnabled = true
    }
  }

  get enabled(): boolean {
    return this.systemEnabled
  }

  /** Persists the settings page switch; the badge keeps working either way. */
  async setEnabled(value: boolean): Promise<void> {
    this.systemEnabled = value
    await this.deps.storage.set(ENABLED_KEY, value)
  }

  /**
   * Orca first; when it reports `delivered: false` or throws, this platform's own command;
   * a native failure only reaches the log once per process. `thread` keeps one busy
   * conversation from buzzing the person on every line.
   */
  async notify(title: string, body?: string, thread?: string): Promise<void> {
    if (!this.systemEnabled || !this.allow(thread)) {
      await this.statusBar()
      return
    }
    try {
      const shown = (await this.deps.host.call('notifications.show', { title, ...(body ? { body } : {}) })) as
        | { delivered?: boolean }
        | null
      if (shown?.delivered !== false) return
    } catch (error) {
      this.deps.log(`notification failed: ${String(error)}`)
    }
    await this.fallback(title, body ?? '')
  }

  /** True when this notification may go out now; it also consumes the rate budget. */
  private allow(thread?: string): boolean {
    const now = this.now()
    this.globalSent = this.globalSent.filter((at) => now - at < GLOBAL_WINDOW_MS)
    if (this.globalSent.length >= GLOBAL_LIMIT) return false
    if (thread) {
      const last = this.threadSent.get(thread)
      if (last !== undefined && now - last < THREAD_WINDOW_MS) return false
      this.threadSent.set(thread, now)
      if (this.threadSent.size > 64) this.prune(now)
    }
    this.globalSent.push(now)
    return true
  }

  private prune(now: number): void {
    for (const [thread, at] of this.threadSent) {
      if (now - at >= THREAD_WINDOW_MS) this.threadSent.delete(thread)
    }
  }

  private async fallback(title: string, body: string): Promise<void> {
    try {
      await this.native.show(title, body)
    } catch (error) {
      if (this.nativeFailureLogged) return
      this.nativeFailureLogged = true
      this.deps.log(`native notification failed: ${String(error)}`)
    }
  }

  async statusBar(): Promise<void> {
    const unread = this.deps.unread()
    try {
      await this.deps.host.call('statusBar.update', {
        id: STATUS_ITEM,
        text: String(unread),
        icon: 'bell',
        tone: unread > 0 ? 'accent' : 'neutral',
        tooltip: `Podpost unread notifications: ${unread}`
      })
    } catch (error) {
      this.deps.log(`statusBar.update failed: ${String(error)}`)
    }
  }
}
