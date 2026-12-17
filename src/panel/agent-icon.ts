import { h, icon } from './dom'
import { agentBrandIcon } from './icons'

const SVG_NS = 'http://www.w3.org/2000/svg'

function iconCanvas(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '18')
  svg.setAttribute('height', '18')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  return svg
}

function brandSvg(pathData: string): SVGSVGElement {
  const svg = iconCanvas()
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('fill', 'currentColor')
  path.setAttribute('fill-rule', 'evenodd')
  path.setAttribute('d', pathData)
  svg.append(path)
  return svg
}

/** One agent's brand mark, coloured by the brand itself. */
export function agentIcon(type: string): HTMLElement {
  const brand = agentBrandIcon(type)
  const wrap = h('span', { class: 'agent-icon', data: { agent: type } })
  wrap.setAttribute('title', brand.label)
  wrap.setAttribute('aria-label', brand.label)
  wrap.style.setProperty('--agent-color', brand.color)
  if (brand.svg) wrap.append(brandSvg(brand.svg))
  else wrap.append(h('span', { class: 'agent-initial', text: Array.from(brand.label)[0]!.toLocaleUpperCase() }))
  return wrap
}

export function botAvatar(agent?: string): HTMLElement {
  const mark = agent?.trim() ? agentIcon(agent) : h('span', { class: 'agent-icon' }, icon('bot', 16))
  mark.classList.add('bot-avatar')
  mark.setAttribute('aria-hidden', 'true')
  return mark
}
