import { assert, test } from 'orca/testing'
import { PODPOST_DEEP_SEA, PODPOST_FIN, PODPOST_INK, PODPOST_NIGHT_INK, PODPOST_SKY, podpostMark } from './brand'

test('brand palette provides contrasting marks and dots in both themes', () => {
  assert.deepEqual([PODPOST_DEEP_SEA, PODPOST_FIN, PODPOST_INK, PODPOST_SKY, PODPOST_NIGHT_INK],
    ['#123A4D', '#FFC94A', '#FFFFFF', '#7EC4D6', '#12232D'])
})

test('the 28px header mark renders only the filled fin, bubble and three dots', () => {
  type SvgNode = { tag: string; attrs: Record<string, string>; children: SvgNode[] }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    createElementNS(_namespace: string, tag: string) {
      const node: SvgNode = { tag, attrs: {}, children: [] }
      return Object.assign(node, {
        setAttribute(key: string, value: string) { node.attrs[key] = value },
        append(child: SvgNode) { node.children.push(child) }
      })
    }
  } })
  try {
    const mark = podpostMark() as unknown as SvgNode
    assert.equal(mark.attrs.viewBox, '0 0 28 28')
    assert.equal(mark.attrs.width, '28')
    assert.equal(mark.attrs.height, '28')
    assert.equal(mark.attrs['aria-hidden'], 'true')
    assert.deepEqual(mark.children.map(node => node.tag), ['path', 'path', 'circle', 'circle', 'circle'])
    assert.equal(mark.children[0]?.attrs.fill, '#FFC94A')
    assert.match(mark.children[1]?.attrs.fill ?? '', /--podpost-mark/)
    assert.ok(mark.children.slice(2).every(node => node.attrs.fill?.includes('--podpost-dot')))
  } finally {
    if (original) Object.defineProperty(globalThis, 'document', original)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})
