import { handledAction, t } from './i18n'
// Reusable visual pieces: avatars, cards, dialogs and toasts.
import type { CardClaim, SharedCard } from '../protocol'
import { claimActive } from '../agent-ui'
import { avatarFallback, h, icon, markdownHtml } from './dom'
import { agentPicker } from './views/agent-picker'
import { selectedMode } from './handoff'
export { agentIcon } from './agent-icon'
import { orderPeers, threadSummary } from './format'
import type { DeskState } from './state'
import type { AppContext } from './types'

/** A short, stable workspace tag for the row's right edge (core-engineering → CE). */
export function workspaceCode(name: string): string {
  const word = (text: string): string => Array.from(text).find((char) => /[\p{L}\p{N}]/u.test(char)) ?? ''
  const words = name.trim().split(/[-_\s/]+/).filter(Boolean)
  if (words.length >= 2) {
    const code = `${word(words[0]!)}${word(words[1]!)}`.toUpperCase()
    if (code) return code
  }
  const chars = Array.from(name).filter((char) => /[\p{L}\p{N}]/u.test(char)).slice(0, 2).join('')
  return chars.toUpperCase() || 'WS'
}

/** A seeded DiceBear avatar, fetched through the worker as a data URL; until it lands
 *  (or when the fetch fails) a drawn initial keeps the row complete. */
export function avatar(name: string, size: 'lg' | 'sm' | 'xs' = 'lg', url?: string): HTMLElement {
  const pixels = size === 'sm' ? 26 : size === 'xs' ? 22 : 35
  const wrap = h('span', { class: `avatar${size === 'lg' ? '' : ` ${size}`}` })
  if (!url) {
    wrap.append(avatarFallback(name, pixels))
    return wrap
  }
  const image = h('img', { attrs: { src: url, alt: '', draggable: 'false', loading: 'eager' } })
  image.addEventListener('error', () => wrap.replaceChildren(avatarFallback(name, pixels)))
  wrap.append(image)
  return wrap
}

export function callout(tone: 'plain' | 'warn' | 'danger' | 'accent', title: string | null, ...children: (Node | string | false | null | undefined)[]): HTMLElement {
  return h(
    'div',
    { class: `callout${tone === 'plain' ? '' : ` ${tone}`}` },
    title ? h('div', { class: 'title' }, icon(tone === 'danger' ? 'warning' : 'info', 13), title) : null,
    ...children
  )
}

export function emptyState(text: string, detail?: string): HTMLElement {
  return h(
    'div',
    { class: 'empty' },
    h('span', { class: 'icon-wrap' }, icon('layers', 26)),
    h('span', { text }),
    detail ? h('span', { class: 'tiny', text: detail }) : null
  )
}

export function skeletonRows(count: number): HTMLElement {
  const box = h('div', { class: 'loading' })
  for (let index = 0; index < count; index += 1) {
    box.append(h('div', { class: 'skeleton row' }), h('div', { class: `skeleton ${index % 2 ? 'w80' : 'w60'}` }))
  }
  return box
}

/** Rendered Markdown for a card or a knowledge-base document. */
export function markdownBlock(source: string): HTMLElement {
  return h('div', { class: 'md', html: markdownHtml(source) })
}

/** Peer names and their thread summary, ordered the way the list shows them. */
export function peerView(store: DeskState, query = store.s.query): {
  names: string[]
  recent: string[]
  summary: ReturnType<typeof threadSummary>
} {
  const summary = threadSummary(store.chat.publicMessages(), store.s.username)
  const recent = [...summary.last.keys()]
  const draftPeers = (store.s.work.handledDrafts ?? []).map(draft => draft.to)
  return {
    names: orderPeers(recent, [...store.s.peers, ...draftPeers], summary.lastAt, query),
    recent,
    summary
  }
}

export type CardOptions = {
  /** A live agent lease: the card reads 处理中 until it runs out. */
  claim?: CardClaim | null
  /** Present when this card can be dragged to a colleague or agent. */
  drag?: { threadId: string; messageId: string }
  /** The receiving side's primary action. */
  onAssign?: () => void
  assignLabel?: string
  assignPrimary?: boolean
  /** Extra footer content, e.g. a review button. */
  actions?: HTMLElement[]
  pending?: boolean
  handled?: boolean
  labels?: HTMLElement[]
  quote?: HTMLElement
  details?: HTMLElement
  compact?: boolean
}

export function handledButton(ctx: AppContext, id: string, handled = false, disabled = false): HTMLElement {
  return h('button', {
    class: 'btn sm ghost',
    attrs: { disabled },
    on: { click: () => void ctx.store.review.markHandled(id, !handled) }
  }, handledAction(handled))
}

/** One shared context card; todo cards look different and offer 交给 Agent 处理. */
export function cardView(ctx: AppContext, card: SharedCard, options: CardOptions = {}): HTMLElement {
  const todo = card.kind === 'todo'
  const displayTags = card.tags.filter(tag => !tag.startsWith('re:'))
  const unfinished = card.tags.includes('handoff-failed') || card.tags.includes('agent-result-failed')
  const element = h(
    'article',
    { class: `card${options.pending ? ' pending-card' : ''}${options.compact ? ' compact' : ''}` },
    options.quote,
    h(
      'div',
      { class: 'card-head' },
      h(
        'div',
        { class: 'chips' },
        h('span', { class: 'chip card-type', text: todo ? t('代办卡片') : t('信息卡片') }),
        options.pending ? h('span', { class: 'chip pending', text: t('待我处理') }) : null,
        options.claim && claimActive(options.claim) ? h('span', { class: 'chip primary', text: t('{0} 处理中', options.claim.agent) }) : null,
        options.handled ? h('span', { class: 'chip primary', text: t('已处理') }) : null,
        ...(options.labels ?? []),
        unfinished ? h('span', { class: 'chip danger', text: t('未完成') }) : null
      ),
      options.drag ? h('span', { class: 'grip', attrs: { 'data-drag-handle': true, title: t('拖到同事、bot 或工作区') } }, icon('grip', 14)) : null
    ),
    h('h3', { text: card.title || t('（无标题）') }),
    card.content ? markdownBlock(card.content) : null,
    displayTags.length ? h('div', { class: 'tags' }, ...displayTags.map((tag) => h('span', { class: 'tag', text: tag }))) : null,
    options.details,
    options.onAssign || options.actions?.length
      ? h(
          'div',
          { class: 'card-actions' },
          options.onAssign
            ? h(
                'button',
                {
                  class: `btn sm${options.assignPrimary ? ' primary' : ''}`,
                  on: { click: () => options.onAssign?.() }
                },
                icon('bot', 13),
                options.assignLabel ?? t('交给 Agent')
              )
            : null,
          ...(options.actions ?? [])
        )
      : null
  )
  if (options.drag) ctx.drag.bindCard(element, { card, ...options.drag })
  return element
}

/** An in-panel confirmation, used before a dragged card is really sent. Options that
 *  the person changes (selects, a switch) write straight through to the store. */
export function dialogView(ctx: AppContext): HTMLElement | null {
  const dialog = ctx.store.s.dialog
  if (!dialog) return null
  const overlay = h('div', { class: 'modal' })
  overlay.addEventListener('pointerdown', (event) => {
    if (event.target === overlay) ctx.store.ui.closeDialog()
  })
  // Cancel is the default: focus it as soon as the dialog is on screen.
  const cancel = h(
    'button',
    {
      class: 'btn',
      attrs: { disabled: dialog.busy, autofocus: true, 'data-focus': 'dialog-cancel' },
      on: { click: () => ctx.store.ui.closeDialog() }
    },
    t('取消')
  )
  const actions = h('div', { class: 'actions' }, cancel)
  if (dialog.secondaryLabel && dialog.runSecondary) {
    actions.append(
      h(
        'button',
        {
          class: 'btn',
          attrs: { disabled: dialog.busy },
          on: { click: () => void ctx.store.ui.confirmDialog(true) }
        },
        dialog.secondaryLabel
      )
    )
  }
  actions.append(
    h(
      'button',
      {
        class: `btn ${dialog.tone === 'danger' ? 'danger' : 'primary'}`,
        attrs: { disabled: dialog.busy || (!!dialog.agents && !dialog.agents.value) },
        on: { click: () => void ctx.store.ui.confirmDialog() }
      },
      dialog.busy ? t('处理中…') : dialog.confirmLabel
    )
  )

  const fields = (dialog.fields ?? []).map((field) => {
    const select = h('select', { class: 'select', attrs: { 'aria-label': field.label, 'data-focus': 'dialog-field:' + field.key, disabled: dialog.busy } })
    for (const option of field.options) select.append(h('option', { attrs: { value: option.value }, text: option.label }))
    select.value = field.value
    select.addEventListener('change', () => ctx.store.ui.setDialogField(field.key, select.value))
    return h('div', { class: 'field' }, h('label', { text: field.label }), select)
  })

  const contextOnly = selectedMode(dialog.fields) === 'context'
  const toggle = dialog.toggle && !contextOnly
    ? (() => {
        const box = h('input', {
          attrs: { type: 'checkbox', checked: dialog.toggle!.checked, disabled: dialog.busy, 'aria-label': dialog.toggle!.label }
        })
        box.addEventListener('change', () => ctx.store.ui.setDialogToggle(box.checked))
        return h('label', { class: 'check' }, box, h('span', { text: dialog.toggle!.label }))
      })()
    : null

  overlay.append(
    h(
      'div',
      { class: 'dialog', attrs: { role: 'dialog', 'aria-modal': 'true' } },
      h('h3', { text: dialog.title }),
      h('p', { text: dialog.body }),
      dialog.note ? h('p', { class: 'dialog-note', text: contextOnly ? t('仅提供背景资料，投递后卡片会标为已处理。') : dialog.note }) : null,
      ...fields,
      dialog.agents && agentPicker(dialog.agents, dialog.busy),
      toggle,
      dialog.error ? callout('danger', null, dialog.error) : null,
      actions
    )
  )
  requestAnimationFrame(() => { if (overlay.isConnected && !overlay.contains(document.activeElement)) cancel.focus() })
  return overlay
}

export function toastView(ctx: AppContext): HTMLElement | null {
  const toast = ctx.store.s.toast
  if (!toast) return null
  return h('div', { class: `toast${toast.tone === 'error' ? ' error' : ''}`, attrs: { role: 'status' } },
    h('span', { text: toast.text }), toast.undo && h('button', { class: 'toast-undo', text: t('撤销'),
      on: { click: () => { ctx.store.update(s => { s.toast = null }); toast.undo?.() } } }))
}

/** Time stamp used by peer rows, the thread and KB lists. */
