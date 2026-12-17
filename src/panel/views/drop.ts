import { t } from '../i18n'
// The bottom drop sheet shown while a card is dragged: colleagues first, then the
// Orca hierarchy (bot → project → workspace → agent) as drop targets.
import { h } from '../dom'
import { avatar, peerView } from '../pieces'
import { buildTree, type TreeModel } from '../tree'
import type { AppContext } from '../types'
import { newAgentTarget, treeView } from './tree'

const emptyModel = (): TreeModel => ({ rows: [], bots: [], workspaces: [], agents: [], projects: [], chats: [] })

/** A chip row scrolls sideways with a trackpad, or with a plain wheel, and fades the
 *  edge that still has chips beyond it. */
function horizontalChips(chips: HTMLElement): void {
  const update = (): void => {
    const max = chips.scrollWidth - chips.clientWidth
    chips.classList.toggle('can-left', chips.scrollLeft > 1)
    chips.classList.toggle('can-right', chips.scrollLeft < max - 1)
  }
  chips.addEventListener('scroll', update, { passive: true })
  // A hidden sheet reports no size; the observer also updates when it is shown.
  new ResizeObserver(update).observe(chips)
  chips.addEventListener(
    'wheel',
    (event) => {
      if (chips.scrollWidth <= chips.clientWidth) return
      // A trackpad sends deltaX for a sideways pan; a plain wheel only sends deltaY.
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
      if (!delta) return
      event.preventDefault()
      chips.scrollLeft += delta
      update()
    },
    { passive: false }
  )
  update()
}

export function dropSheet(ctx: AppContext, open: boolean): HTMLElement {
  const { store } = ctx
  const s = store.s
  const peers = peerView(store, '').names
  const sheet = h('div', { class: 'drop-sheet', attrs: { hidden: true } })
  // A redraw during a drag must build the sheet open: a hidden scroller reports no
  // height, so the tree's scroll position and anchor could not be restored yet.
  sheet.hidden = !open
  sheet.dataset.sheet = 'drop'
  sheet.append(
    h(
      'div',
      { class: 'drop-head' },
      h('strong', { text: t('拖动卡片到目标') }),
      h('span', { class: 'drop-hint nowrap', attrs: { 'data-drop-hint': '' } })
    )
  )
  const chips = h('div', { class: 'drop-chips' })
  if (peers.length) {
    for (const peer of peers) {
      chips.append(
        h(
          'button',
          {
            class: 'drop-target',
            attrs: { 'data-drop': `peer:${peer}`, 'data-drop-label': t("→ 发给 {0}", peer), title: t("发给 {0}", peer) }
          },
          avatar(peer, 'sm', s.avatars[peer] ?? undefined),
          h('span', { class: 'nowrap', text: peer })
        )
      )
    }
  } else {
    chips.append(h('span', { class: 'tiny muted', text: t('还没有同事可发送') }))
  }
  horizontalChips(chips)
  sheet.append(h('div', { class: 'drop-group' }, h('span', { text: t('发给同事') }), chips))

  const rooms = store.rooms.list.filter(room => !room.dissolvedAt)
  if (rooms.length) {
    const targets = h('div', { class: 'drop-chips' })
    for (const room of rooms) targets.append(h('button', { class: 'drop-target', text: room.name,
      data: { drop: 'room:' + room.id, dropLabel: t('转发给 ') + room.name } }))
    horizontalChips(targets)
    sheet.append(h('div', { class: 'drop-group' }, t('发给群或卡片线程'), targets))
  }

  const section = h('div', { class: 'drop-group' }, h('span', { text: t('交给 Orca') }))
  const model = s.tree ? buildTree(s.tree, s.projectCollapsed) : emptyModel()
  section.append(
    h(
      'div',
      { class: 'drop-agents', attrs: { 'data-scroll': 'drop' } },
      treeView(ctx, {
        mode: 'drop',
        model,
        refreshing: s.treeBusy,
        onToggle: (key) => store.orca.toggleProject(key),
        onRefresh: () => void store.orca.loadTree(true)
      })
    )
  )
  section.append(h('div', { class: 'drop-new-row' }, newAgentTarget('drop')))
  sheet.append(section)
  return sheet
}
