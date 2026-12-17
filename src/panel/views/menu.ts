import { h, icon } from '../dom'
import type { AppContext } from '../types'

type Action = { label: string; run: () => void; disabled?: boolean; id?: string; detail?: HTMLElement }

export function actionMenu(ctx: AppContext, key: string, label: string, actions: Action[], mark: string | HTMLElement = 'dots') {
  const { store } = ctx, open = store.ui.menu === key
  const toggle = () => {
    store.ui.menu = open ? '' : key
    ctx.render()
    if (!open) document.querySelector<HTMLButtonElement>('.action-menu button:not(:disabled)')?.focus({ preventScroll: true })
  }
  const trigger = h('button', { class: typeof mark !== 'string' ? 'filter-chip menu-pill' : mark === 'plus' ? 'create-btn' : 'more-btn',
    data: { focus: 'menu:' + key }, attrs: { 'aria-label': label, title: label, 'aria-haspopup': 'menu', 'aria-expanded': String(open) },
    on: { click: toggle } }, typeof mark === 'string' ? icon(mark, mark === 'plus' ? 18 : 16) : mark)
  const wrap = h('span', { class: 'menu-anchor', data: { menu: key } }, trigger)
  if (!open) return wrap
  const menu = h('span', { class: 'action-menu', attrs: { role: 'menu', 'aria-label': label } })
  for (const action of actions) menu.append(h('button', {
    attrs: { role: 'menuitem', disabled: action.disabled }, data: { focus: key + ':' + (action.id ?? action.label) },
    on: { click: () => { store.ui.menu = ''; action.run(); ctx.render() } } }, action.label, action.detail))
  menu.onkeydown = event => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
    if (!items.length) return
    event.preventDefault()
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
      (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[next]?.focus()
  }
  wrap.append(menu)
  return wrap
}

export function positionMenu(root: HTMLElement) {
  const menu = root.querySelector<HTMLElement>('.action-menu')
  const anchor = menu?.parentElement?.getBoundingClientRect()
  if (!menu || !anchor) return
  const gap = 4, edge = 6
  menu.style.left = Math.max(edge, Math.min(innerWidth - menu.offsetWidth - edge, anchor.right - menu.offsetWidth)) + 'px'
  const below = anchor.bottom + gap
  menu.style.top = Math.max(edge, below + menu.offsetHeight <= innerHeight - edge ? below : anchor.top - gap - menu.offsetHeight) + 'px'
}
