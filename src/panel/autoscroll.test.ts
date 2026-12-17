// Edge auto-scroll: the distance-to-speed rule the drag loop follows.
import { assert, test } from 'orca/testing'
import {
  SCROLL_HOT_ZONE,
  SCROLL_MAX_STEP,
  edgeScrollStep,
  edgeScrollVelocity
} from './autoscroll'

test('the scroll step is fastest at the edge and zero at the hot zone boundary', () => {
  assert.equal(SCROLL_HOT_ZONE, 48)
  assert.equal(SCROLL_MAX_STEP, 18)
  assert.equal(edgeScrollStep(0), 18)
  assert.equal(edgeScrollStep(-4), 18)
  assert.equal(edgeScrollStep(24), 9)
  assert.equal(edgeScrollStep(47), 1)
  assert.equal(edgeScrollStep(48), 0)
  assert.equal(edgeScrollStep(120), 0)
})

test('the step grows linearly as the pointer nears the edge', () => {
  let previous = 0
  for (let distance = SCROLL_HOT_ZONE - 1; distance >= 0; distance--) {
    const step = edgeScrollStep(distance)
    assert.ok(step >= previous, `step at ${distance} (${step}) should not fall below ${previous}`)
    previous = step
  }
  assert.equal(previous, SCROLL_MAX_STEP)
  assert.equal(edgeScrollStep(12), 14)
  assert.equal(edgeScrollStep(36), 5)
})

test('custom hot zone and speed still meet at both ends', () => {
  assert.equal(edgeScrollStep(0, 30, 10), 10)
  assert.equal(edgeScrollStep(15, 30, 10), 5)
  assert.equal(edgeScrollStep(30, 30, 10), 0)
})

test('a pointer near the top edge scrolls up, near the bottom scrolls down, else not at all', () => {
  // A 400px box from y=100 to y=500.
  assert.equal(edgeScrollVelocity(100, 100, 500), -18)
  assert.equal(edgeScrollVelocity(124, 100, 500), -9)
  assert.equal(edgeScrollVelocity(148, 100, 500), 0)
  assert.equal(edgeScrollVelocity(300, 100, 500), 0)
  assert.equal(edgeScrollVelocity(476, 100, 500), 9)
  assert.equal(edgeScrollVelocity(499, 100, 500), 18)
  assert.equal(edgeScrollVelocity(500, 100, 500), 18)
  assert.equal(edgeScrollVelocity(540, 100, 500), 18)
  assert.equal(edgeScrollVelocity(80, 100, 500), -18)
})

test('a box shorter than two hot zones prefers the top edge', () => {
  assert.equal(edgeScrollVelocity(10, 0, 60), -15)
})

test('the same edge rule drives a horizontal row', () => {
  // A 400px chip row from x=100 to x=500: left edge scrolls left, right edge right.
  assert.equal(edgeScrollVelocity(100, 100, 500), -18)
  assert.equal(edgeScrollVelocity(124, 100, 500), -9)
  assert.equal(edgeScrollVelocity(300, 100, 500), 0)
  assert.equal(edgeScrollVelocity(476, 100, 500), 9)
  assert.equal(edgeScrollVelocity(499, 100, 500), 18)
  assert.equal(edgeScrollVelocity(520, 100, 500), 18)
})
