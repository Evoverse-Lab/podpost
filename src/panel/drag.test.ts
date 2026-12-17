// The drop-target grammar, the drag threshold and the hold-to-go-back rules: the parts of
// pointer dragging that can be reasoned about without a DOM.
import { assert, test } from 'orca/testing'
import {
  DRAG_THRESHOLD,
  DragController,
  DragSession,
  EXPAND_HOLD_MS,
  HoldTimer,
  NAV_HOLD_MS,
  dragActivated,
  holdProgress,
  parseDropTarget,
  releaseAction
} from './drag'
import { resolveDrop } from './handoff'
import type { DragCard } from './types'

test('drop targets parse from the data-drop attribute', () => {
  assert.deepEqual(parseDropTarget('peer:alice'), { kind: 'peer', peer: 'alice' })
  assert.deepEqual(parseDropTarget('peer:张三'), { kind: 'peer', peer: '张三' })
  assert.deepEqual(parseDropTarget('agent:0'), { kind: 'agent', index: 0 })
  assert.deepEqual(parseDropTarget('agent:12'), { kind: 'agent', index: 12 })
  assert.deepEqual(parseDropTarget('bot:0'), { kind: 'bot', index: 0 })
  assert.deepEqual(parseDropTarget('bot:7'), { kind: 'bot', index: 7 })
  assert.deepEqual(parseDropTarget('workspace:3'), { kind: 'workspace', index: 3 })
  assert.deepEqual(parseDropTarget('chat:alice'), { kind: 'chat', peer: 'alice' })
  assert.deepEqual(parseDropTarget('new-agent'), { kind: 'new-agent' })
})

test('anything that is not a known target is ignored', () => {
  assert.equal(parseDropTarget(undefined), null)
  assert.equal(parseDropTarget(''), null)
  assert.equal(parseDropTarget('peer:'), null)
  assert.equal(parseDropTarget('agent:x'), null)
  assert.equal(parseDropTarget('agent:-1'), null)
  assert.equal(parseDropTarget('agent:'), null)
  assert.equal(parseDropTarget('bot:'), null)
  assert.equal(parseDropTarget('bot:-1'), null)
  assert.equal(parseDropTarget('workspace:x'), null)
  assert.equal(parseDropTarget('drop:alice'), null)
  assert.equal(parseDropTarget('new'), null)
  assert.equal(parseDropTarget('chat:'), null)
})

test('a press becomes a drag only after the threshold', () => {
  assert.equal(DRAG_THRESHOLD, 4)
  assert.equal(dragActivated(0, 0), false)
  assert.equal(dragActivated(3, 0), false)
  assert.equal(dragActivated(0, 4), true)
  assert.equal(dragActivated(3, 3), true)
  assert.equal(dragActivated(-5, 0), true)
  assert.equal(dragActivated(1, 1, 1), true)
})

test('a back button parses as a navigation target, never as a card destination', () => {
  assert.deepEqual(parseDropTarget('nav:back'), { kind: 'nav', nav: 'back' })
  assert.equal(parseDropTarget('nav:forward'), null)
  assert.equal(parseDropTarget('nav:'), null)
  assert.equal(parseDropTarget('nav'), null)
  // Nothing about a back button receives a card.
  assert.equal(resolveDrop(null, { kind: 'nav', nav: 'back' }), null)
})

test('a hold fires at 600ms and a different key restarts the clock', () => {
  const hold = new HoldTimer()
  assert.equal(NAV_HOLD_MS, 600)
  assert.equal(hold.progress(1000), 0)
  hold.enter('back', 1000)
  assert.equal(hold.progress(1300), 0.5)
  assert.equal(hold.reached(1599), false)
  assert.equal(hold.reached(1600), true)
  // Staying on the same key keeps the clock: the hold is not restarted by every frame.
  hold.enter('back', 1400)
  assert.equal(hold.reached(1600), true)
  // Moving to another key starts over.
  hold.enter('other', 2000)
  assert.equal(hold.progress(2000), 0)
  assert.equal(hold.reached(2599), false)
  assert.equal(hold.reached(2600), true)
  hold.clear()
  assert.equal(hold.holding, false)
  assert.equal(hold.progress(9000), 0)
  assert.equal(hold.reached(9000), false)
})

test('hold progress rises from 0 to 1 and clamps', () => {
  assert.equal(holdProgress(-1), 0)
  assert.equal(holdProgress(0), 0)
  assert.equal(holdProgress(300), 0.5)
  assert.equal(holdProgress(600), 1)
  assert.equal(holdProgress(5000), 1)
})

const payload: DragCard = { card: { kind: 'todo', title: '整理上下文', content: '', tags: [] }, threadId: 'alice' }

test('only a handle press arms the controller and a button click keeps its default', () => {
  const surface = new EventTarget()
  const handle = Object.assign(new EventTarget(), { setPointerCapture() {}, hasPointerCapture: () => false })
  const classList = { remove() {} }
  const card = Object.assign(new EventTarget(), {
    classList,
    querySelector: (selector: string) => selector === '[data-drag-handle]' ? handle : null
  })
  // Node's EventTarget has no parent. Bubble the event to the card unless the child stopped it.
  function emit(child: EventTarget, type: string) {
    const event = Object.assign(new Event(type, { cancelable: true, bubbles: true }), {
      button: 0, pointerId: 1, clientX: 0, clientY: 0
    })
    child.dispatchEvent(event)
    if (!event.cancelBubble) card.dispatchEvent(event)
    return event
  }
  const globals = globalThis as { window?: EventTarget; document?: EventTarget }
  globals.window = surface
  globals.document = Object.assign(new EventTarget(), { body: { classList }, querySelector: () => null })
  try {
    const drag = new DragController({ sheet: () => null, onDrop: () => assert.fail('unexpected drop') })
    drag.bindCard(card as unknown as HTMLElement, payload)
    const body = new EventTarget()
    const button = new EventTarget()
    let clicks = 0
    button.addEventListener('click', () => clicks++)
    assert.equal(emit(body, 'pointerdown').defaultPrevented, false)
    surface.dispatchEvent(Object.assign(new Event('pointermove'), { pointerId: 1, clientX: 16, clientY: 0 }))
    assert.equal(drag.holding, false)
    assert.equal(emit(button, 'pointerdown').defaultPrevented, false)
    assert.equal(drag.holding, false)
    assert.equal(emit(button, 'click').defaultPrevented, false)
    assert.equal(clicks, 1)

    assert.equal(emit(handle, 'pointerdown').defaultPrevented, true)
    assert.equal(drag.holding, true)
    surface.dispatchEvent(Object.assign(new Event('pointermove'), { pointerId: 1, clientX: 3, clientY: 0 }))
    assert.equal(drag.dragging, false)
    surface.dispatchEvent(Object.assign(new Event('pointerup'), { pointerId: 1 }))
    assert.equal(drag.holding, false)
    let ancestorClicks = 0
    card.addEventListener('click', () => ancestorClicks++)
    emit(handle, 'click')
    assert.equal(ancestorClicks, 0)
    assert.equal(clicks, 1)
  } finally {
    delete globals.window
    delete globals.document
  }
})

test('a navigation during a drag keeps the card and the drag active', () => {
  const source = {} as HTMLElement
  const session = new DragSession(7, 100, 100, payload, source, {} as HTMLElement)
  assert.equal(session.active, false)
  assert.equal(session.navigatedDuringDrag, false)
  assert.equal(session.arm(102, 102), false)
  assert.equal(session.arm(110, 100), true)
  assert.equal(session.active, true)
  session.markNavigated()
  assert.equal(session.active, true)
  assert.equal(session.navigatedDuringDrag, true)
  assert.equal(session.payload, payload)
  assert.equal(session.pointerId, 7)
  // A second activation of the same press is not a new drag.
  assert.equal(session.arm(300, 300), false)
})

test('releasing on a back button navigates instead of dropping, and never navigates twice', () => {
  assert.equal(releaseAction({ kind: 'nav', nav: 'back' }, false), 'nav')
  assert.equal(releaseAction({ kind: 'nav', nav: 'back' }, true), 'cancel')
  assert.equal(releaseAction({ kind: 'peer', peer: 'alice' }, false), 'drop')
  assert.equal(releaseAction({ kind: 'peer', peer: 'alice' }, true), 'drop')
  assert.equal(releaseAction(null, false), 'cancel')
  assert.equal(releaseAction(null, true), 'cancel')
})

test('a folded group opens after a 500ms hold', () => {
  assert.equal(EXPAND_HOLD_MS, 500)
  const hold = new HoldTimer()
  hold.enter('group', 1000)
  assert.equal(hold.progress(1250, EXPAND_HOLD_MS), 0.5)
  assert.equal(hold.reached(1499, EXPAND_HOLD_MS), false)
  assert.equal(hold.reached(1500, EXPAND_HOLD_MS), true)
  // The same clock can hold the back button longer than a group.
  assert.equal(hold.reached(1599, NAV_HOLD_MS), false)
  assert.equal(hold.reached(1600, NAV_HOLD_MS), true)
  assert.equal(hold.progress(1400, NAV_HOLD_MS), 2 / 3)
})

test('releasing on a folded group is a cancel, never a drop', () => {
  // A folded group header is not a drop target, so the release has nothing to send.
  assert.equal(releaseAction(null, false), 'cancel')
})
