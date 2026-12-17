import { t } from '../i18n'
// 待审批: agent results waiting for a person's approval.
import { h, icon } from '../dom'
import { failureLabel, summarizeFailure } from '../../handoff-failure'
import { relativeTime } from '../format'
import { inlineNotice } from './notice'
import { retrySource } from '../handoff'
import { handledButton, emptyState, skeletonRows } from '../pieces'
import type { AppContext } from '../types'

export function reviewView(ctx: AppContext): HTMLElement {
  const { store } = ctx
  const s = store.s
  const drafts = s.work.drafts
  const screen = h('section', { class: 'screen' })
  screen.append(
    h(
      'div',
      { class: 'list-top' },
      h(
        'div',
        { class: 'list-title' },
        h('div', { class: 'row' }, h('button', { class: 'icon-btn', attrs: { 'aria-label': t('返回设置') },
          on: { click: () => store.session.choose('settings') } }, icon('back', 15)), h('h2', { text: t('待审批') })),
        h(
          'button',
          { class: 'btn ghost sm', attrs: { title: t('刷新') }, on: { click: () => void store.review.loadWork() } },
          icon('refresh', 13),
          t('刷新')
        )
      ),
      h('span', { class: 'small muted', text: drafts.length ? t("{0} 份草稿等你批准", drafts.length) : t('所有草稿都已处理') })
    )
  )

  const list = h('div', { class: 'scroll', attrs: { 'data-scroll': 'review' }, style: { padding: '4px 12px 16px' } })
  if (s.workBusy && !drafts.length) list.append(skeletonRows(2))
  if (s.workError) {
    list.append(
      inlineNotice(s.workError, t('加载草稿失败'),
        h('button', { class: 'btn sm', on: { click: () => void store.review.loadWork() } }, t('重试'))
      )
    )
  }
  if (!s.workBusy && !s.workError && !drafts.length) {
    list.append(
      emptyState(t('待审批已清空'), t('Agent 完成的任务若没有自动发回，会在这里等你审阅。'))
    )
    list.append(
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'center' } },
        h('button', { class: 'btn', on: { click: () => store.session.choose('chat') } }, t('返回消息'))
      )
    )
  }
  for (const draft of drafts) {
    const busy = s.draftBusy === draft.id
    const label = t(failureLabel(draft.failureKind))
    const raw = label ? summarizeFailure(draft.failureError) : ''
    const source = label ? retrySource(draft.card, s.messages) : null
    const item = h(
      'div',
      { class: 'card', style: { 'max-width': '100%', 'margin-bottom': '8px' } },
      h(
        'div',
        { class: 'card-head' },
        h('span', { class: 'chip todo', text: t('待审批') }),
        label ? h('span', { class: 'chip danger', text: label }) : null,
        h('span', { class: 'tiny muted nowrap', text: relativeTime(draft.at) })
      ),
      h('h3', { text: draft.card.title }),
      h('div', { class: 'small muted clamp2', text: draft.card.content.replace(/\s+/g, ' ').slice(0, 160) }),
      raw
        ? h(
            'details',
            { class: 'handoff-error' },
            h('summary', { text: t('查看原始错误') }),
            h('code', { text: raw })
          )
        : null,
      h(
        'div',
        { class: 'row between', style: { 'margin-top': '6px' } },
        h('span', { class: 'tiny muted truncate', text: t("{0} · 给 {1}", draft.agent, draft.to) }),
        h('span', { class: 'tiny muted nowrap', text: t("版本 {0}", draft.version) })
      ),
      h(
        'div',
        { class: 'card-actions' },
        h(
          'button',
          {
            class: 'btn sm primary',
            attrs: { disabled: busy },
            on: { click: () => store.review.startCard(draft.to, { draft }) }
          },
          t('审阅')
        ),
        h(
          'button',
          {
            class: 'btn sm',
            attrs: { disabled: busy },
            on: { click: () => void store.review.approveDraft(draft) }
          },
          t('直接发送')
        ),
        h(
          'button',
          {
            class: 'btn sm ghost',
            attrs: { disabled: busy },
            on: { click: () => void store.review.rejectDraft(draft) }
          },
          t('退回修改')
        ),
        label
          ? h(
              'button',
              {
                class: 'btn sm',
                attrs: { disabled: busy || !source, title: source ? t('换一个 agent、bot，或新起 worker 再试一次；结果仍要你确认') : t('找不到原卡片，请到消息里重试') },
                on: { click: () => source && store.orca.startAssign(draft.to, { card: source.card, cardId: source.cardId }) }
              },
              icon('refresh', 12),
              t('换个 agent 重试')
            )
          : null,
        handledButton(ctx, draft.id, false, busy)
      )
    )
    list.append(item)
  }
  screen.append(list)
  return screen
}
