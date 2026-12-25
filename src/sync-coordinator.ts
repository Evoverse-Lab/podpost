// Coalesces SSE reconnect fan-out and event-error reconciliations with single-flight
// execution and a minimum interval throttle (>= 2s by default) to prevent reconnect storms.
export type SyncCoordinatorOptions = {
  run: (reason: string) => Promise<void>
  log: (message: string) => void
  /** Minimum interval between sync runs in ms (default 2000). */
  minIntervalMs?: number
  now?: () => number
}

export class SyncCoordinator {
  private running: Promise<void> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private pendingReason: string | null = null
  private lastStartAt = 0
  private disposed = false

  constructor(private readonly options: SyncCoordinatorOptions) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now()
  }

  private get minIntervalMs(): number {
    return this.options.minIntervalMs ?? 2_000
  }

  /** Requests a coalesced sync pass; overlapping or burst calls merge into at most one trailing run. */
  trigger(reason: string): void {
    if (this.disposed) return
    if (this.running) {
      this.pendingReason = reason
      return
    }
    const elapsed = this.now() - this.lastStartAt
    if (this.lastStartAt > 0 && elapsed < this.minIntervalMs) {
      this.pendingReason = reason
      if (!this.timer) {
        const wait = Math.max(10, this.minIntervalMs - elapsed)
        this.timer = setTimeout(() => {
          this.timer = null
          const next = this.pendingReason
          this.pendingReason = null
          if (next) this.execute(next)
        }, wait)
        this.timer.unref?.()
      }
      return
    }
    this.execute(reason)
  }

  private execute(reason: string): void {
    if (this.disposed || this.running) return
    this.lastStartAt = this.now()
    this.running = this.options.run(reason)
      .catch(error => this.options.log(`warn sync(${reason}) failed: ${String(error)}`))
      .finally(() => {
        this.running = null
        if (!this.disposed && this.pendingReason) {
          const next = this.pendingReason
          this.pendingReason = null
          this.trigger(next)
        }
      })
  }

  dispose(): void {
    this.disposed = true
    this.pendingReason = null
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
