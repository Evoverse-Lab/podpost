import { t } from './i18n'
// Edge auto-scroll for a pointer drag: while the pointer rests near the edge of the
// scrollable list under it, that list scrolls by itself, so a card can reach rows and
// chips that are out of view. The calculation is separate from the loop so it can be
// tested alone. Both axes are supported: the hierarchy scrolls vertically, the colleague
// chips row scrolls horizontally.
/** How close to an edge the pointer must be for the list to scroll, in px. */
export const SCROLL_HOT_ZONE = 48
/** The fastest step, taken right against the edge, in px per frame. */
export const SCROLL_MAX_STEP = 18

export type ScrollAxis = 'x' | 'y'
export type ScrollSide = 'top' | 'bottom' | 'left' | 'right'

/** Pixels per frame for a pointer `distance` from an edge: 0 at the hot zone's inner
 *  boundary, SCROLL_MAX_STEP at the edge and beyond, linear in between. */
export function edgeScrollStep(distance: number, hot = SCROLL_HOT_ZONE, max = SCROLL_MAX_STEP): number {
  if (!(distance < hot)) return 0
  if (distance <= 0) return max
  return Math.ceil(max * (1 - distance / hot))
}

/** The signed step for a pointer at `position` inside a box spanning `start`..`end`:
 *  negative scrolls back towards the start edge, positive towards the end edge, else 0. */
export function edgeScrollVelocity(
  position: number,
  start: number,
  end: number,
  hot = SCROLL_HOT_ZONE,
  max = SCROLL_MAX_STEP
): number {
  const toStart = position - start
  const toEnd = end - position
  if (toStart < hot) return -edgeScrollStep(toStart, hot, max)
  if (toEnd < hot) return edgeScrollStep(toEnd, hot, max)
  return 0
}

/** The nearest ancestor that scrolls on `axis` and has more content than fits: the list
 *  a drag should scroll. Null when the pointer is not over such a list. */
function scrollableAncestor(element: Element | null, axis: ScrollAxis = 'y'): HTMLElement | null {
  let node = element as HTMLElement | null
  while (node && node !== document.body && node !== document.documentElement) {
    const style = getComputedStyle(node)
    const overflow = axis === 'x' ? style.overflowX : style.overflowY
    const overflows = axis === 'x' ? node.scrollWidth > node.clientWidth + 1 : node.scrollHeight > node.clientHeight + 1
    if ((overflow === 'auto' || overflow === 'scroll') && overflows) return node
    node = node.parentElement
  }
  return null
}

/** Whether a list can still move in the direction a velocity points. */
function canScroll(container: HTMLElement, velocity: number, axis: ScrollAxis = 'y'): boolean {
  const position = axis === 'x' ? container.scrollLeft : container.scrollTop
  const max =
    axis === 'x' ? container.scrollWidth - container.clientWidth : container.scrollHeight - container.clientHeight
  if (velocity > 0) return position < max - 0.5
  if (velocity < 0) return position > 0.5
  return false
}

type Hint = { element: HTMLElement }

export type AutoScrollOptions = {
  /** Runs after every scrolled frame: the content moved, so the drop target under the
   *  still pointer may have changed. */
  onChange(): void
}

/**
 * Scrolls the list under the pointer while the pointer holds in one of its edge hot
 * zones. `track` is called on every pointer move; the loop keeps going on its own until
 * the pointer leaves the hot zone, the list reaches its end, or the drag ends.
 */
export class EdgeAutoScroller {
  private container: HTMLElement | null = null
  private axis: ScrollAxis = 'y'
  private pointer: { x: number; y: number } | null = null
  private velocity = 0
  private frame = 0
  private hints = new Map<ScrollSide, Hint>()

  constructor(private readonly options: AutoScrollOptions) {}

  /** Follows the pointer: picks the list under it and starts or stops the loop. */
  track(x: number, y: number): void {
    this.pointer = { x, y }
    const element = document.elementFromPoint(x, y)
    const horizontal = this.scrollOn(element, 'x', x, y)
    const vertical = this.scrollOn(element, 'y', x, y)
    // A hot chips row wins over the sheet behind it; a list at its end falls through.
    if (horizontal) this.use(horizontal.container, 'x', horizontal.velocity)
    else if (vertical) this.use(vertical.container, 'y', vertical.velocity)
    else this.use(null, 'y', 0)
    this.paintHints()
    if (this.velocity) this.start()
    else this.cancelFrame()
  }

  /** Stops the loop and removes the hints; called when the drag ends or is cancelled. */
  stop(): void {
    this.cancelFrame()
    this.container = null
    this.pointer = null
    this.velocity = 0
    this.removeHints()
  }

  private scrollOn(
    element: Element | null,
    axis: ScrollAxis,
    x: number,
    y: number
  ): { container: HTMLElement; velocity: number } | null {
    const container = scrollableAncestor(element, axis)
    if (!container) return null
    const velocity = this.velocityFor(container, axis, x, y)
    return canScroll(container, velocity, axis) ? { container, velocity } : null
  }

  private use(container: HTMLElement | null, axis: ScrollAxis, velocity: number): void {
    this.container = container
    this.axis = axis
    this.velocity = velocity
  }

  private velocityFor(container: HTMLElement, axis: ScrollAxis, x: number, y: number): number {
    const rect = container.getBoundingClientRect()
    const position = axis === 'x' ? x : y
    return axis === 'x'
      ? edgeScrollVelocity(position, rect.left, rect.right)
      : edgeScrollVelocity(position, rect.top, rect.bottom)
  }

  private start(): void {
    if (this.frame) return
    this.frame = requestAnimationFrame(() => this.scroll())
  }

  private scroll(): void {
    this.frame = 0
    const container = this.container
    if (!container || !this.pointer) return
    // The box can move under a drag (a navigation redraws the page): read it each frame.
    const velocity = this.velocityFor(container, this.axis, this.pointer.x, this.pointer.y)
    this.velocity = velocity
    if (!velocity) {
      this.paintHints()
      return
    }
    const property = this.axis === 'x' ? 'scrollLeft' : 'scrollTop'
    const before = container[property]
    container[property] = before + velocity
    const moved = container[property] !== before
    this.options.onChange()
    // At the start or end there is nothing left: stop instead of spinning on it.
    if (!moved) {
      this.cancelFrame()
      this.velocity = 0
      this.paintHints()
      return
    }
    this.frame = requestAnimationFrame(() => this.scroll())
  }

  private cancelFrame(): void {
    if (!this.frame) return
    cancelAnimationFrame(this.frame)
    this.frame = 0
  }

  /** Shows the gradient on the edge the list is moving towards, hides the others. */
  private paintHints(): void {
    const side = !this.velocity
      ? null
      : this.axis === 'x'
        ? this.velocity < 0
          ? 'left'
          : 'right'
        : this.velocity < 0
          ? 'top'
          : 'bottom'
    for (const candidate of ['top', 'bottom', 'left', 'right'] as ScrollSide[]) {
      if (candidate === side) this.placeHint(candidate)
      else this.showHint(candidate, false)
    }
  }

  private placeHint(side: ScrollSide): void {
    const container = this.container
    if (!container) return
    const hint = this.hint(side)
    const rect = container.getBoundingClientRect()
    if (side === 'top' || side === 'bottom') {
      const height = Math.min(SCROLL_HOT_ZONE, rect.height)
      hint.element.style.left = `${rect.left}px`
      hint.element.style.width = `${rect.width}px`
      hint.element.style.height = `${height}px`
      hint.element.style.top = `${side === 'top' ? rect.top : rect.bottom - height}px`
    } else {
      const width = Math.min(SCROLL_HOT_ZONE, rect.width)
      hint.element.style.left = `${side === 'left' ? rect.left : rect.right - width}px`
      hint.element.style.top = `${rect.top}px`
      hint.element.style.width = `${width}px`
      hint.element.style.height = `${rect.height}px`
    }
    hint.element.classList.add('on')
  }

  private showHint(side: ScrollSide, on: boolean): void {
    this.hints.get(side)?.element.classList.toggle('on', on)
  }

  private hint(side: ScrollSide): Hint {
    const existing = this.hints.get(side)
    if (existing?.element.isConnected) return existing
    const element = document.createElement('div')
    element.className = `scroll-hint ${side}`
    element.setAttribute('aria-hidden', 'true')
    const arrow = document.createElement('span')
    arrow.className = 'scroll-hint-arrow'
    if (side === 'top' || side === 'bottom') {
      arrow.textContent = side === 'top' ? '⌃' : '⌄'
      const label = document.createElement('span')
      label.textContent = side === 'top' ? t('继续向上拖动以滚动') : t('继续向下拖动以滚动')
      element.append(arrow, label)
    } else {
      arrow.textContent = side === 'left' ? '‹' : '›'
      element.append(arrow)
    }
    document.body.append(element)
    const hint = { element }
    this.hints.set(side, hint)
    return hint
  }

  private removeHints(): void {
    for (const hint of this.hints.values()) hint.element.remove()
    this.hints.clear()
  }
}
