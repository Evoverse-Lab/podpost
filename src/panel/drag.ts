import { t } from './i18n'
// Pointer-event drag and drop. HTML5 native DnD is deliberately unused: synthetic
// input (`orca computer drag`) cannot drive it, while pointer events can.
import { EdgeAutoScroller } from './autoscroll'
import type { DragCard, DropTarget } from './types'

/** Movement before a press becomes a drag. */
export const DRAG_THRESHOLD = 4
/** How long a cancelled drag still accepts the click that synthetic input sends next. */
const LINGER_MS = 3000
/** How long the pointer must rest on a back button before the drag goes back a page. */
export const NAV_HOLD_MS = 600
/** How long the pointer must rest on a folded group before it unfolds. */
export const EXPAND_HOLD_MS = 500

/** `peer:alice`, `bot:0`, `workspace:2`, `agent:1`, `chat:alice`, `new-agent`, `nav:back` →
 *  a drop target, or null. The indexes point into the hierarchy the panel just drew. */
export function parseDropTarget(value: string | undefined): DropTarget | null {
  if (!value) return null
  if (value === 'new-agent') return { kind: 'new-agent' }
  if (value === 'nav:back') return { kind: 'nav', nav: 'back' }
  const index = value.indexOf(':')
  if (index < 0) return null
  const kind = value.slice(0, index)
  const rest = value.slice(index + 1)
  if (!rest) return null
  if (kind === 'peer') return { kind: 'peer', peer: rest }
  if (kind === 'room') return { kind: 'room', roomId: rest }
  if (kind === 'chat') return { kind: 'chat', peer: rest }
  if ((kind === 'agent' || kind === 'bot' || kind === 'workspace') && /^\d+$/.test(rest)) {
    return { kind, index: Number(rest) }
  }
  return null
}

/** Whether the pointer moved far enough to start dragging. */
export function dragActivated(dx: number, dy: number, threshold = DRAG_THRESHOLD): boolean {
  return Math.hypot(dx, dy) >= threshold
}

/** How far a hold has come, 0..1, for the progress ring. */
export function holdProgress(elapsed: number, hold = NAV_HOLD_MS): number {
  if (elapsed <= 0) return 0
  return Math.min(1, elapsed / hold)
}

/** A hold on one key: the clock restarts when the key changes, and stays while it does not,
 *  so moving off a back button and back onto it starts over. */
export class HoldTimer {
  private key: unknown = null
  private since = 0

  /** Points the hold at `key`; a different key restarts the clock. */
  enter(key: unknown, now: number): void {
    if (this.key === key) return
    this.key = key
    this.since = now
  }

  /** 0 while no hold is running, 0..1 otherwise. */
  progress(now: number, hold = NAV_HOLD_MS): number {
    if (this.key === null) return 0
    return holdProgress(now - this.since, hold)
  }

  reached(now: number, hold = NAV_HOLD_MS): boolean {
    return this.key !== null && now - this.since >= hold
  }

  clear(): void {
    this.key = null
    this.since = 0
  }

  get holding(): boolean {
    return this.key !== null
  }
}

/** What a release over the target does. `navigated` means this drag already went back a
 *  page by holding on a back button, so releasing there must not go back twice. */
export type ReleaseAction = 'drop' | 'nav' | 'cancel'

export function releaseAction(target: DropTarget | null, navigated: boolean): ReleaseAction {
  if (!target) return 'cancel'
  if (target.kind === 'nav') return navigated ? 'cancel' : 'nav'
  return 'drop'
}

/** One press-to-release drag. Kept apart from the DOM plumbing so that "a navigation
 *  during a drag keeps the card and the drag alive" is a fact a test can assert. */
export class DragSession {
  active = false
  private navigated = false

  constructor(
    readonly pointerId: number,
    readonly startX: number,
    readonly startY: number,
    readonly payload: DragCard,
    readonly source: HTMLElement,
    readonly handle: HTMLElement
  ) {}

  /** Turns the press into a drag once the pointer passed the threshold. */
  arm(x: number, y: number): boolean {
    if (this.active) return false
    if (!dragActivated(x - this.startX, y - this.startY)) return false
    this.active = true
    return true
  }

  /** A page navigation ran while the pointer is still down; the card and the drag stay. */
  markNavigated(): void {
    this.navigated = true
  }

  get navigatedDuringDrag(): boolean {
    return this.navigated
  }
}

export type DragOptions = {
  /** The drop sheet drawn by the app; hidden while no drag is running. */
  sheet(): HTMLElement | null
  /** An element outside the redrawn view (the app root): pointer capture moves here after
   *  a navigation has replaced the card the press started on. */
  layer?(): HTMLElement | null
  onDrop(payload: DragCard, target: DropTarget): void
  /** A back button was held long enough, or released on: go back without ending the drag. */
  onNav?(zone: HTMLElement): void
  /** A folded group was held: unfold it without ending the drag. */
  onExpand?(zone: HTMLElement): void
  onCancel?(): void
}

type Hit = { element: HTMLElement; target: DropTarget }
/** What is under the pointer: a drop target, or a folded header that opens on a hold. */
type Probe = { hit: Hit | null; expand: HTMLElement | null }

export class DragController {
  private session: DragSession | null = null
  private lingering: { payload: DragCard; at: number } | null = null
  private ghost: HTMLElement | null = null
  private ghostTarget: HTMLElement | null = null
  private ghostIconSlot: HTMLElement | null = null
  private ghostLabel: HTMLElement | null = null
  /** Last pointer position, so a scroll under the pointer can re-run the hit test. */
  private last: { x: number; y: number } | null = null
  private hit: HTMLElement | null = null
  private readonly edge: EdgeAutoScroller
  private readonly hold = new HoldTimer()
  private holdZone: HTMLElement | null = null
  private holdKind: 'nav' | 'expand' = 'nav'
  private holdMs = NAV_HOLD_MS
  private holdIndicator: HTMLElement | null = null
  private holdFrame = 0
  /** Set after a navigation or an expansion: the page under the pointer may show the same
   *  header, and sitting still there must not fire it again. */
  private holdSuppressed = false

  constructor(private readonly options: DragOptions) {
    this.edge = new EdgeAutoScroller({ onChange: () => this.refreshUnderPointer() })
    window.addEventListener('pointermove', (event) => this.onMove(event), true)
    window.addEventListener('pointerup', (event) => this.onUp(event), true)
    window.addEventListener('pointercancel', (event) => this.onCancel(event), true)
    // A wheel scroll inside the drop sheet moves rows under a still pointer. It is never
    // prevented: the wheel keeps scrolling the list the pointer is over.
    window.addEventListener(
      'wheel',
      () => {
        if (!this.dragging || !this.last) return
        this.edge.track(this.last.x, this.last.y)
        this.refreshUnderPointer()
      },
      { capture: true, passive: true }
    )
    window.addEventListener(
      'scroll',
      () => {
        if (!this.dragging) return
        this.refreshUnderPointer()
      },
      true
    )
    window.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return
      if (!this.session && !this.lingering) return
      event.preventDefault()
      this.abort(false)
      this.options.onCancel?.()
    })
    // Losing focus can swallow the pointerup, which would leave a ghost on screen.
    window.addEventListener('blur', () => {
      if (!this.session && !this.lingering) return
      this.abort(false)
      this.options.onCancel?.()
    })
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'hidden' || (!this.session && !this.lingering)) return
      this.abort(false)
      this.options.onCancel?.()
    })
  }

  /** True while a card is being dragged; the app defers redraws so targets stay stable. */
  get dragging(): boolean {
    return this.session?.active === true
  }

  /** True from the first press to the release: redraws must wait, or the pressed card
   *  is replaced and the drag dies before it starts. */
  get holding(): boolean {
    return this.session !== null
  }

  bindCard(source: HTMLElement, payload: DragCard): void {
    const handle = source.querySelector<HTMLElement>('[data-drag-handle]')
    if (!handle) return
    handle.addEventListener('pointerdown', (event) => this.begin(event, payload, source, handle))
    handle.addEventListener('click', (event) => event.stopPropagation())
  }

  private begin(event: PointerEvent, payload: DragCard, source: HTMLElement, handle: HTMLElement): void {
    if (event.button !== 0) return
    // A second press while dragging is the synthetic drop helper, not a new drag.
    if (this.session?.active) return
    event.preventDefault()
    event.stopPropagation()
    this.session = new DragSession(event.pointerId, event.clientX, event.clientY, payload, source, handle)
    try {
      handle.setPointerCapture(event.pointerId)
    } catch {
      // A pointer the frame already released cannot be captured; window listeners still work.
    }
  }

  /** A navigation or an expansion redrew the panel while the drag continues: the ghost
   *  lives on body and survives, so only the capture anchor and targets need refreshing. */
  afterRedraw(): void {
    const sheet = this.options.sheet()
    if (sheet) sheet.hidden = false
    this.holdSuppressed = true
    if (this.hit) this.hit.classList.remove('drop-over')
    this.hit = null
    const layer = this.options.layer?.()
    if (layer && this.session) {
      try {
        layer.setPointerCapture(this.session.pointerId)
      } catch {
        // Capture is a convenience; the window listeners drive the drag without it.
      }
    }
    if (this.last) this.edge.track(this.last.x, this.last.y)
  }

  private onMove(event: PointerEvent): void {
    const session = this.session
    if (!session || session.pointerId !== event.pointerId) return
    if (!session.active) {
      if (!session.arm(event.clientX, event.clientY)) return
      this.activate(session)
    }
    this.last = { x: event.clientX, y: event.clientY }
    this.moveGhost(event.clientX, event.clientY)
    this.highlight(this.probeAt(event.clientX, event.clientY))
    this.edge.track(event.clientX, event.clientY)
  }

  private activate(session: DragSession): void {
    document.body.classList.add('dragging-card')
    const ghost = session.source.cloneNode(true) as HTMLElement
    ghost.classList.add('drag-ghost')
    ghost.removeAttribute('data-drop')
    ghost.style.width = `${Math.min(210, Math.max(160, session.source.getBoundingClientRect().width))}px`
    // The ghost names the target under the pointer, and carries its agent icon.
    const target = document.createElement('div')
    target.className = 'drag-ghost-target'
    target.hidden = true
    const iconSlot = document.createElement('span')
    iconSlot.className = 'drag-ghost-icon'
    const label = document.createElement('span')
    label.className = 'drag-ghost-label nowrap'
    target.append(iconSlot, label)
    ghost.append(target)
    document.body.append(ghost)
    this.ghost = ghost
    this.ghostTarget = target
    this.ghostIconSlot = iconSlot
    this.ghostLabel = label
    session.source.classList.add('is-drag-source')
    const sheet = this.options.sheet()
    if (sheet) sheet.hidden = false
    this.moveGhost(session.startX, session.startY)
  }

  /** Keeps the ghost beside the pointer and inside the panel, flipping left/up near an
   *  edge, so it never sits on top of the target it is being dropped on. */
  private moveGhost(x: number, y: number): void {
    if (!this.ghost) return
    const width = this.ghost.offsetWidth
    const height = this.ghost.offsetHeight
    const gap = 16
    let left = x + gap
    if (left + width > window.innerWidth - 4) left = Math.max(4, x - gap - width)
    // The target label sits above the ghost, so leave room for it at the top.
    let top = y + gap + 28
    if (top + height > window.innerHeight - 4) top = Math.max(34, y - gap - height)
    this.ghost.style.transform = `translate3d(${left}px, ${top}px, 0)`
  }

  /** The drop target under a point, or the folded header that opens on a hold. */
  private probeAt(x: number, y: number): Probe {
    const element = document.elementFromPoint(x, y) as HTMLElement | null
    const zone = element?.closest?.('[data-drop]') as HTMLElement | null
    const target = parseDropTarget(zone?.dataset.drop)
    const hit = zone && target ? { element: zone, target } : null
    // A drop zone wins over the folded header around it; a folded header is not a target.
    const expand = hit ? null : (element?.closest?.('[data-expand]') as HTMLElement | null)
    return { hit, expand }
  }

  private refreshUnderPointer(): void {
    if (!this.dragging || !this.last) return
    this.highlight(this.probeAt(this.last.x, this.last.y))
  }

  private highlight(probe: Probe): void {
    const hit = probe.hit
    // Exactly one row carries the highlight; it moves with the pointer and with scroll.
    if (this.hit && this.hit !== hit?.element) this.hit.classList.remove('drop-over')
    const changed = this.hit !== (hit?.element ?? null)
    this.hit = hit?.element ?? null
    if (hit) hit.element.classList.add('drop-over')
    const hint = document.querySelector<HTMLElement>('[data-drop-hint]')
    if (hint) {
      hint.textContent = hit
        ? hit.target.kind === 'nav'
          ? t('停留片刻返回上一页')
          : hit.element.dataset.dropLabel ?? t('松手完成')
        : probe.expand
          ? probe.expand.dataset.expandLabel ?? t('停留片刻展开')
          : t('拖到同事、聊天窗口、Agent 或虚线区域')
    }
    if (changed && this.ghostTarget && this.ghostLabel && this.ghostIconSlot) {
      if (hit) {
        this.ghostLabel.textContent = hit.element.dataset.dropLabel ?? ''
        const icon = hit.element.querySelector('.agent-icon')
        this.ghostIconSlot.replaceChildren(icon ? icon.cloneNode(true) : '')
        this.ghostIconSlot.hidden = !icon
        this.ghostTarget.hidden = false
      } else {
        this.ghostTarget.hidden = true
      }
    }
    this.updateHold(probe)
  }

  /** Holds on a back button (navigate) or a folded header (unfold) while the pointer rests. */
  private updateHold(probe: Probe): void {
    const navZone = probe.hit?.target.kind === 'nav' ? probe.hit.element : null
    const zone = navZone ?? probe.expand
    if (!zone || !this.dragging) {
      this.endHold()
      if (!zone) this.holdSuppressed = false
      return
    }
    if (this.holdSuppressed || (navZone && this.session?.navigatedDuringDrag)) {
      this.endHold()
      return
    }
    const kind = navZone ? 'nav' : 'expand'
    if (this.holdZone === zone && this.holdKind === kind) return
    this.endHold()
    this.holdZone = zone
    this.holdKind = kind
    this.holdMs = kind === 'nav' ? NAV_HOLD_MS : EXPAND_HOLD_MS
    this.hold.enter(zone, performance.now())
    const indicator = document.createElement('span')
    indicator.className = kind === 'nav' ? 'nav-hold-ring' : 'expand-hold'
    zone.append(indicator)
    this.holdIndicator = indicator
    if (kind === 'expand') zone.classList.add('hold-over')
    this.holdFrame = requestAnimationFrame(() => this.holdStep())
  }

  private holdStep(): void {
    this.holdFrame = 0
    const zone = this.holdZone
    if (!zone || !this.hold.holding) return
    const now = performance.now()
    this.holdIndicator?.style.setProperty('--hold', this.hold.progress(now, this.holdMs).toFixed(3))
    if (!this.hold.reached(now, this.holdMs)) {
      this.holdFrame = requestAnimationFrame(() => this.holdStep())
      return
    }
    // Held long enough: navigate or unfold now, and keep the card in hand.
    const kind = this.holdKind
    this.endHold()
    this.holdSuppressed = true
    if (kind === 'nav') {
      if (this.session) this.session.markNavigated()
      if (this.hit === zone) this.hit = null
      this.options.onNav?.(zone)
    } else {
      this.options.onExpand?.(zone)
    }
    this.afterRedraw()
  }

  private endHold(): void {
    this.hold.clear()
    if (this.holdFrame) cancelAnimationFrame(this.holdFrame)
    this.holdFrame = 0
    this.holdIndicator?.remove()
    this.holdIndicator = null
    this.holdZone?.classList.remove('hold-over')
    this.holdZone = null
  }

  private onUp(event: PointerEvent): void {
    const session = this.session
    if (session) {
      if (session.pointerId !== event.pointerId) return
      if (!session.active) {
        // A plain press, not a drag: release the deferred redraw.
        this.clear()
        this.options.onCancel?.()
        return
      }
      // Use the release point, not the last move: synthetic input drops by click.
      const hit = this.probeAt(event.clientX, event.clientY).hit
      const action = releaseAction(hit?.target ?? null, session.navigatedDuringDrag)
      const payload = session.payload
      this.clear()
      if (action === 'drop' && hit) this.options.onDrop(payload, hit.target)
      else if (action === 'nav' && hit) this.options.onNav?.(hit.element)
      // Releasing on a back button is not a drop: the card is not sent.
      else this.options.onCancel?.()
      return
    }
    // A drag the platform cancelled still accepts the follow-up click that synthetic
    // input sends: `orca computer drag` never delivers pointerup itself.
    if (this.lingering && Date.now() - this.lingering.at <= LINGER_MS) {
      const hit = this.probeAt(event.clientX, event.clientY).hit
      const action = releaseAction(hit?.target ?? null, false)
      const payload = this.lingering.payload
      this.lingering = null
      if (action === 'drop' && hit) this.options.onDrop(payload, hit.target)
      else if (action === 'nav' && hit) this.options.onNav?.(hit.element)
    } else {
      this.lingering = null
    }
  }

  private onCancel(event: PointerEvent): void {
    if (!this.session || (event.pointerId !== this.session.pointerId && event.type === 'pointercancel')) return
    const keep = this.session.active
    this.abort(keep)
    this.options.onCancel?.()
  }

  private abort(keepLinger: boolean): void {
    const session = this.session
    if (!session) return
    if (keepLinger && session.active) this.lingering = { payload: session.payload, at: Date.now() }
    this.clear()
  }

  private clear(): void {
    const session = this.session
    this.edge.stop()
    this.endHold()
    this.holdSuppressed = false
    if (session) {
      session.source.classList.remove('is-drag-source')
      const layer = this.options.layer?.()
      for (const node of [session.handle, layer]) {
        try {
          if (node?.hasPointerCapture(session.pointerId)) node.releasePointerCapture(session.pointerId)
        } catch {
          // The pointer may already be gone.
        }
      }
    }
    this.session = null
    this.ghost?.remove()
    this.ghost = null
    this.ghostTarget = null
    this.ghostIconSlot = null
    this.ghostLabel = null
    this.last = null
    if (this.hit) this.hit.classList.remove('drop-over')
    this.hit = null
    document.body.classList.remove('dragging-card')
    const sheet = this.options.sheet()
    if (sheet) sheet.hidden = true
    const hint = document.querySelector<HTMLElement>('[data-drop-hint]')
    if (hint) hint.textContent = ''
  }
}
