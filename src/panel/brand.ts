// The panel wordmark is drawn on a 28-unit grid with filled shapes.
const SVG_NS = 'http://www.w3.org/2000/svg'
const BUBBLE_PATH = 'M8 10H20a6 6 0 0 1 6 6v2a6 6 0 0 1-6 6H11l-5.5 2.6c-.45.2-.9-.2-.8-.7l.6-2.6A6 6 0 0 1 2 18v-2a6 6 0 0 1 6-6Z'
const FIN_PATH = 'M9 9c2-1.43 3.4-4.3 3.65-7.04.04-.48.63-.63.93-.25A34 34 0 0 1 18.5 9Z'

export const PODPOST_DEEP_SEA = '#123A4D'
export const PODPOST_FIN = '#FFC94A'
export const PODPOST_INK = '#FFFFFF'
export const PODPOST_SKY = '#7EC4D6'
export const PODPOST_NIGHT_INK = '#12232D'

export function podpostMark(): SVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 28 28')
  svg.setAttribute('width', '28')
  svg.setAttribute('height', '28')
  svg.setAttribute('class', 'podpost-mark')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')

  for (const [path, fill] of [[FIN_PATH, PODPOST_FIN], [BUBBLE_PATH, 'var(--podpost-mark, ' + PODPOST_DEEP_SEA + ')']] as const) {
    const shape = document.createElementNS(SVG_NS, 'path')
    shape.setAttribute('d', path)
    shape.setAttribute('fill', fill)
    svg.append(shape)
  }
  for (const x of [8.5, 14, 19.5]) {
    const dot = document.createElementNS(SVG_NS, 'circle')
    dot.setAttribute('cx', String(x))
    dot.setAttribute('cy', '17')
    dot.setAttribute('r', '1.45')
    dot.setAttribute('fill', 'var(--podpost-dot, ' + PODPOST_INK + ')')
    svg.append(dot)
  }
  return svg
}
