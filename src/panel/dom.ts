// Small, dependency-free DOM helpers shared by every view.
import { hueOf, initialOf } from './format'

type Child = Node | string | number | null | undefined | false

export type Props = {
  class?: string
  text?: string
  /** Only for strings this module built itself (icons, sanitized Markdown). */
  html?: string
  attrs?: Record<string, string | number | boolean | undefined>
  data?: Record<string, string | number | undefined>
  style?: Record<string, string>
  on?: Partial<Record<keyof HTMLElementEventMap, (event: Event) => void>>
}

export function attributeValue(name: string, value: string | number | boolean | undefined): string | undefined {
  if (typeof value === 'boolean' && name.startsWith('aria-')) return String(value)
  if (value === undefined || value === false) return undefined
  return value === true ? '' : String(value)
}

/** Creates one element; attributes are set as given, children appended in order. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Props | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (props) {
    if (props.class) node.className = props.class
    if (props.text !== undefined) node.textContent = props.text
    if (props.html !== undefined) node.innerHTML = props.html
    for (const [name, value] of Object.entries(props.attrs ?? {})) {
      const attribute = attributeValue(name, value)
      if (attribute !== undefined) node.setAttribute(name, attribute)
    }
    for (const [name, value] of Object.entries(props.data ?? {})) {
      if (value === undefined) continue
      node.dataset[name] = String(value)
    }
    for (const [key, listener] of Object.entries(props.on ?? {})) {
      if (listener) node.addEventListener(key, listener)
    }
    for (const [name, value] of Object.entries(props.style ?? {})) node.style.setProperty(name, value)
  }
  append(node, children)
  return node
}

export function append(parent: Element, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    parent.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
}

export function clear(element: Element): void {
  element.replaceChildren()
}

/** Escapes text before it is turned into the little HTML the panel renders. */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const INLINE_RULES: { pattern: RegExp; render: (match: RegExpExecArray) => string }[] = [
  { pattern: /`([^`\n]+)`/g, render: (m) => `<code>${m[1]}</code>` },
  { pattern: /\*\*([^*\n]+)\*\*/g, render: (m) => `<strong>${m[1]}</strong>` },
  { pattern: /(^|[\s(])\*([^*\n]+)\*/g, render: (m) => `${m[1]}<em>${m[2]}</em>` },
  {
    pattern: /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g,
    render: (m) => `<a href="#" data-url="${m[2]}">${m[1]}</a>`
  }
]

function inline(text: string): string {
  let output = text
  for (const rule of INLINE_RULES) {
    output = output.replace(rule.pattern, (...args) => {
      const match = args.slice(0, -2) as unknown as RegExpExecArray
      return rule.render(match)
    })
  }
  return output
}

/** A deliberately small Markdown subset (headings, lists, quotes, rules, bold, code,
 *  links). The input is escaped first, so the result is safe to set as innerHTML. */
export function markdownHtml(source: string): string {
  const lines = escapeHtml(source.replace(/\r\n?/g, '\n')).split('\n')
  const out: string[] = []
  let list: 'ul' | 'ol' | null = null
  const closeList = () => {
    if (list) out.push(`</${list}>`)
    list = null
  }
  for (const raw of lines) {
    const line = raw.trimEnd()
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    const bullet = /^[-*]\s+(.*)$/.exec(line)
    const ordered = /^\d+[.)]\s+(.*)$/.exec(line)
    if (heading) {
      closeList()
      const level = Math.min(heading[1]!.length + 2, 6)
      out.push(`<h${level}>${inline(heading[2]!)}</h${level}>`)
      continue
    }
    if (bullet || ordered) {
      const kind = bullet ? 'ul' : 'ol'
      if (list !== kind) {
        closeList()
        list = kind
        out.push(`<${kind}>`)
      }
      out.push(`<li>${inline((bullet ?? ordered)![1]!)}</li>`)
      continue
    }
    closeList()
    if (!line.trim()) {
      out.push('<p class="gap"></p>')
      continue
    }
    if (/^(---+|\*\*\*+)$/.test(line.trim())) {
      out.push('<hr>')
      continue
    }
    if (line.startsWith('&gt; ')) {
      out.push(`<blockquote>${inline(line.slice(5))}</blockquote>`)
      continue
    }
    out.push(`<p>${inline(line)}</p>`)
  }
  closeList()
  return out.join('')
}

const ICONS: Record<string, string> = {
  users: '<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2zM16 5a3 3 0 0 1 0 6m1 3a5 5 0 0 1 4 5"/>',
  back: '<path d="M15 18l-6-6 6-6"/>',
  forward: '<path d="M9 18l6-6-6-6"/>',
  send: '<path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/>',
  card: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 9h10M7 13h6"/>',
  todo: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M8 10l2 2 4-4"/><path d="M8 16h8"/>',
  bot: '<rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 3v4M8 13h.01M16 13h.01"/>',
  bell: '<path d="M18 9a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  book: '<path d="M4 5a2 2 0 0 1 2-2h13v18H6a2 2 0 0 0-2 2z"/><path d="M4 19a2 2 0 0 1 2-2h13"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  check: '<path d="M20 6L9 17l-5-5"/>',
  close: '<path d="M18 6L6 18M6 6l12 12"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  grip: '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
  doc: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/>',
  dots: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  play: '<path d="M8 5v14l11-7z"/>',
  upload: '<path d="M12 16V4"/><path d="M7 9l5-5 5 5"/><path d="M4 20h16"/>',
}

/** One inline SVG icon, drawn in `currentColor`. */
export function icon(name: keyof typeof ICONS | string, size = 16): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.innerHTML = ICONS[name] ?? ICONS.dots!
  return svg
}

export function avatarFallback(name: string, size: number): HTMLElement {
  return h('span', {
    class: 'avatar avatar-fallback',
    attrs: { 'aria-hidden': 'true' },
    style: {
      width: `${size}px`,
      height: `${size}px`,
      background: `hsl(${hueOf(name)} 28% 87%)`,
      color: `hsl(${hueOf(name)} 27% 29%)`,
      fontSize: `${Math.round(size * 0.4)}px`
    }
  }, initialOf(name))
}

/** True while a text field in the frame has an unfinished IME composition. */
export function isComposing(event: Event): boolean {
  return 'isComposing' in event && (event as InputEvent).isComposing
}
