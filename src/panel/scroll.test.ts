import { assert, test } from 'orca/testing'
import { roomScrollTop } from './scroll'

test('room redraw follows new messages near the bottom and anchors readers of older messages', () => {
  const older = { firstSeq: 2, top: 140, distance: 360, height: 800 }
  assert.equal(roomScrollTop(older, { firstSeq: 2, height: 950, anchorTop: 140 }), 140)
  assert.equal(roomScrollTop({ ...older, distance: 48 }, { firstSeq: 2, height: 950, anchorTop: 140 }), 950)
  assert.equal(roomScrollTop({ ...older, distance: 48 }, { firstSeq: 1, height: 950, anchorTop: 290 }), 290)
  assert.equal(roomScrollTop(older, { firstSeq: 1, height: 950 }), 290)
})
