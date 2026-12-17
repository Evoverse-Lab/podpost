import { t } from '../i18n'
// 消息: the colleague list and one thread.
import { credentialNotice, type ChatMessage, type OrcaHandoff, type PrivateTask, type ReviewDraft, type SharedCard } from '../../protocol'
import { activityHost, cardActivity } from '../../agent-ui'
import { summarizeFailure } from '../../handoff-failure'
import { attachmentRow, addFiles, draftFiles, pasteFiles, picker } from './attachments'
import { h, icon, isComposing } from '../dom'
import {
  agentActivityLabel,
  needsHeader,
  needsTimeSeparator,
  relativeTime,
  taskStateLabel,
  threadPage,
  threadTimeline
} from '../format'
import { agentIcon, avatar, cardView, handledButton, emptyState } from '../pieces'
import { handoffView } from '../tree'
import type { AppContext } from '../types'

import { archiveReceipt } from './archive'
import { inlineNotice } from './notice'
import { actionMenu } from './menu'
import { chatBubble, highlightCardMentions, mentionMatcher, messageFrame, messageQuote, messageTime, systemMessage } from './message'
import { button } from './participants'

const DEFAULT_PAGE = 20

export function connectionNotice(ctx: AppContext): HTMLElement | null {
  const { s, session } = ctx.store
  if (credentialNotice(s.username, s.hasToken)) return null
  if (/401|403/.test(s.peersError)) return inlineNotice(s.peersError, t('连接受限'), button(t('设置'), () => session.choose('settings')))
  if (s.ws === 'connected') return null
  const connecting = s.ws === 'connecting'
  return inlineNotice(connecting ? t('正在连接消息服务…') : t('连接已中断，消息会保存在本机，恢复连接后同步。'),
    connecting ? t('正在连接') : t('网络未连接，请稍后重试'), connecting ? undefined :
      button(t('重连'), () => void ctx.store.settings.reconnect(), s.settingsBusy || !s.hasToken))
}

/** The handoff's state under its card: bot or worker, still running or finished. A model
 *  refusal or API error shows its conclusion, the raw error folded, and a retry entry. */
function handoffBar(ctx: AppContext, handoff: OrcaHandoff, card: SharedCard, cardId?: string): HTMLElement {
  const view = handoffView(handoff)
  const retryable = handoff.state === 'failed' && (handoff.failureKind === 'policy' || handoff.failureKind === 'api')
  if (!retryable) {
    return h(
      'div',
      { class: `handoff-bar ${view.tone}`, attrs: { title: view.text } },
      h('span', { class: 'handoff-dot', attrs: { 'aria-hidden': 'true' } }),
      h('span', { class: 'handoff-text', text: view.text })
    )
  }
  const raw = summarizeFailure(handoff.error)
  return h(
    'div',
    { class: `handoff-bar ${view.tone} failed-reason` },
    h('span', { class: 'handoff-dot', attrs: { 'aria-hidden': 'true' } }),
    h(
      'div',
      { class: 'handoff-text' },
      h('span', { text: view.text }),
      raw
        ? h(
            'details',
            { class: 'handoff-error' },
            h('summary', { text: t('查看原始错误') }),
            h('code', { text: raw })
          )
        : null
    ),
    h(
      'button',
      {
        class: 'btn sm ghost handoff-retry',
        attrs: { title: t('换一个 agent、bot，或新起 worker 再试一次；结果仍要你确认') },
        on: {
          click: () => ctx.store.orca.startAssign(handoff.threadId, { card, ...(cardId ? { cardId } : {}) })
        }
      },
      icon('refresh', 12),
      t('换个 agent 重试')
    )
  )
}

/** The line under a card: a live agent lease or a status event, whichever holds now. */
function cardActivityBar(ctx: AppContext, message: ChatMessage): HTMLElement | null {
  const activity = cardActivity({ claim: message.claim, status: message.remoteStatus })
  if (!activity) return null
  const line = agentActivityLabel(activity)
  const host = activityHost(activity)
  const by = message.remoteStatus?.by ?? message.from
  return h('div', { class: 'peer-card-status', attrs: { title: host ? `${line} · ${host}` : line } },
    activity.claimed ? agentIcon(activity.agent) : avatar(by, 'xs', ctx.store.s.avatars[by] ?? undefined),
    h('span', { text: line }),
    host ? h('span', { class: 'chip outline', text: host }) : null
  )
}

const directGroup = (message: ChatMessage) => ({ at: message.at, type: message.type,
  from: JSON.stringify([message.from, message.origin?.agent, message.origin?.host, message.origin?.workspace]) })

export function outgoingDelivery(message: ChatMessage) {
  if (message.sendState === 'sending') return { text: message.attachments && message.uploadPercent !== undefined
    ? (message.uploadPercent === 100 ? t('保存消息中…') : t('上传 ') + message.uploadPercent + '%') : t('发送中…') }
  if (message.sendState === 'failed') return { text: t('未落库'), retry: t('重试') }
  return { text: message.peerRead ? t('已读') : t('已发送') }
}

function sharedThreads(ctx: AppContext, peer: string) {
  const { conversations } = ctx.store
  const rooms = conversations.sharedRooms(peer)
  if (!rooms.length) return null
  const label = t('共同线程 ') + rooms.length
  return actionMenu(ctx, 'shared-threads:' + peer, label, rooms.map(room => ({
    id: room.id, label: room.name, run: () => void conversations.open(room),
    detail: h('small', { class: 'shared-thread-meta' },
      relativeTime(room.lastMessageAt || room.createdAt), ' · ',
      room.hasPendingCard ? t('待我处理') : room.roomType === 'group' ? t('群聊') : room.rootCardStatus === 'closed' ? t('已结单') : t('进行中'))
  })), h('span', { text: label }))
}

function taskRow(ctx: AppContext, task: PrivateTask): HTMLElement {
  const s = ctx.store.s
  const draft = s.work.drafts.find((item) => item.terminalId === task.terminalId)
  const retryable = ['failure', 'interruption', 'cancellation'].includes(task.state)
  return h(
    'div',
    { class: 'card', style: { background: 'var(--muted)', borderStyle: 'dashed' } },
    h('div', { class: 'card-head' }, h('span', { class: 'chip outline', text: t('仅自己可见 · Agent 工作') })),
    h('h3', { text: task.cardTitle ?? task.prompt }),
    h(
      'div',
      { class: 'row between', style: { 'margin-top': '2px' } },
      h('span', { class: 'small', text: task.agent }),
      h('span', { class: `chip ${draft ? 'primary' : ''}`, text: draft ? t('待审批') : taskStateLabel(task.state) })
    ),
    draft
      ? h(
          'div',
          { class: 'card-actions' },
          h(
            'button',
            { class: 'btn sm primary', on: { click: () => ctx.store.review.startCard(draft.to, { draft }) } },
            t('审阅结果')
          )
        )
      : retryable
        ? h(
            'div',
            { class: 'card-actions' },
            h(
              'button',
              {
                class: 'btn sm',
                on: { click: () => ctx.store.orca.startAssign(task.threadId, { prompt: task.prompt }) }
              },
              icon('refresh', 12),
              t('重新指派')
            )
          )
        : null
  )
}

/** A handled private draft, shown on my side of the thread at the time it was made. */
function handledDraftRow(ctx: AppContext, draft: ReviewDraft): HTMLElement {
  return h(
    'div',
    { class: 'msg mine' },
    h(
      'div',
      { class: 'msg-body' },
      cardView(ctx, draft.card, {
        handled: true,
        actions: [h('span', { class: 'tiny muted', text: t('仅自己可见 · 草稿') }), handledButton(ctx, draft.id, true)]
      })
    )
  )
}

export function threadView(ctx: AppContext, peer: string): HTMLElement {
  const { store } = ctx
  const s = store.s
  const screen = h('section', { class: 'thread chat-screen' })
  screen.append(
    h(
      'header',
      { class: 'thread-top' },
      h(
        'button',
        { class: 'icon-btn', attrs: { title: t('返回消息列表'), 'aria-label': t('返回'), 'data-drop': 'nav:back', 'data-drop-label': t('→ 返回消息列表') }, on: { click: () => store.chat.back() } },
        icon('back', 16)
      ),
      avatar(peer, 'sm', s.avatars[peer] ?? undefined),
      h('div', { class: 'thread-title grow' }, h('strong', { text: peer }), h('span', { text: `@${peer}` })),
      sharedThreads(ctx, peer),
      h(
        'button',
        {
          class: 'icon-btn',
          attrs: { title: t('重新同步消息'), 'aria-label': t('重新同步') },
          on: { click: () => void store.chat.refresh() }
        },
        icon('refresh', 15)
      )
    )
  )

  const notice = connectionNotice(ctx)
  if (notice) screen.append(h('div', { style: { padding: '8px 10px 0' } }, notice))

  const scrollKey = 'messages:' + peer
  const scroller = h('div', {
    class: 'messages chat-log',
    attrs: {
      'data-scroll': scrollKey,
      'data-drop': `chat:${peer}`,
      'data-drop-label': t("→ 发送给 {0}", peer)
    }
  })
  scroller.append(
    h(
      'div',
      { class: 'chat-drop-hint' },
      icon('send', 12),
      h('span', { class: 'nowrap', text: t("松手发送给 {0}", peer) })
    )
  )
  const handledDrafts = (s.work.handledDrafts ?? []).filter(draft => draft.to === peer)
  const messages = store.chat.thread(peer)
  const byId = new Map(messages.map(message => [message.id, message]))
  const matcher = mentionMatcher([s.username, peer])
  const items = threadTimeline(messages, handledDrafts)
  const count = s.visibleCounts[peer] ?? DEFAULT_PAGE
  const { page, hidden } = threadPage(items, count)

  if (hidden > 0) {
    scroller.append(
      h(
        'div',
        { class: 'more-row' },
        h(
          'button',
          {
            class: 'btn sm ghost',
            on: { click: () => store.update(state => { state.visibleCounts[peer] = count + DEFAULT_PAGE }) }
          },
          icon('back', 12),
          t("更早的消息（{0}）", hidden)
        )
      )
    )
  }

  let previous: ChatMessage | undefined
  let previousAt: number | undefined
  for (const entry of page) {
    if (needsTimeSeparator(previousAt, entry.at)) scroller.append(messageTime(entry.at))
    previousAt = entry.at
    if (entry.draft) {
      scroller.append(handledDraftRow(ctx, entry.draft))
      previous = undefined
      continue
    }
    const message = entry.message
    if (message.type === 'system') {
      scroller.append(systemMessage(t("仅自己可见 · {0}", message.systemText ?? ''), message))
      previous = undefined
      continue
    }
    const mine = message.from === s.username
    const header = needsHeader(previous && directGroup(previous), directGroup(message))
    const origin = message.origin
    const { row, body } = messageFrame(ctx, message, origin
      ? { kind: 'bot', name: origin.agent || 'Agent', agent: origin.agent, owner: message.from }
      : { kind: 'human', name: message.from }, { mine, header, card: !!message.card })
    if (origin) row.title = [row.title, origin.workspace, origin.host].filter(Boolean).join(' · ')
    const replyId = message.card?.tags.find(tag => tag.startsWith('re:'))?.slice(3)
    if (message.card) {
      const todo = message.card.kind === 'todo'
      const received = !mine && message.to === s.username
      const archiveTarget = { peer, cardId: message.id }
      const canArchive = store.session.canArchive && message.sendState !== 'sending' && message.sendState !== 'failed'
      const article = cardView(ctx, message.card, {
        quote: replyId ? messageQuote(byId.get(replyId)) : undefined,
        claim: message.claim,
        drag: { threadId: message.threadId, messageId: message.id },
        onAssign: () => store.orca.startAssign(message.threadId, { card: message.card, cardId: message.id }),
        assignLabel: todo && received ? t('交给 Agent 处理') : t('交给 Agent'),
        handled: !!message.handled,
        pending: todo && received && !message.handled,
        actions: [
          ...(canArchive ? [button(t('归档到 Hindsight'), () => void store.rooms.archives.open(archiveTarget))] : []),
          ...(received || message.handled ? [handledButton(ctx, message.id, !!message.handled)] : []),
          ...(received ? [h('button', { class: 'btn sm ghost', text: t('回复/贴结果'), on: { click: () => store.review.replyTo(message) } })] : [])
        ],
        assignPrimary: todo && received && !message.handled
      })
      const receipt = canArchive ? archiveReceipt(store.rooms.archives.get(archiveTarget)) : null
      if (receipt) article.append(receipt)
      highlightCardMentions(article, matcher)
      body.append(article)
      const activity = cardActivityBar(ctx, message)
      if (activity) body.append(activity)
      for (const handoff of s.handoffs) {
        if (handoff.threadId === peer && handoff.cardId === message.id) body.append(handoffBar(ctx, handoff, message.card, message.id))
      }
    } else {
      body.append(chatBubble(ctx, message.text ?? '', matcher))
    }
    for (const id of message.attachments ?? []) body.append(attachmentRow(ctx, message, id))
    if (mine) {
      const delivery = outgoingDelivery(message)
      body.append(h('span', { class: 'receipt',
        attrs: { title: message.sendError }, text: delivery.text }))
      if (delivery.retry) body.append(h('button', { class: 'btn sm ghost',
        attrs: { title: message.sendError ?? delivery.retry, disabled: message.sendState === 'sending' || store.chat.retrying(message.id) },
        on: { click: () => void store.chat.retryMessage(message.id) } }, delivery.retry))
    }
    scroller.append(row)
    previous = message
  }

  if (!items.length) {
    scroller.append(emptyState(t("和 {0} 的第一条消息从这里开始", peer), t('发出消息后会实时通知对方。')))
  }

  const tasks = s.work.tasks.filter((task) => task.threadId === peer)
  for (const task of tasks) scroller.append(taskRow(ctx, task))

  if (s.workError) {
    scroller.append(
      inlineNotice(s.workError, t('私有工作未加载'), h('button', { class: 'btn sm', on: { click: () => void store.review.loadWork() } }, t('重试')))
    )
  }
  screen.append(scroller)

  // ---- composer ----
  const key = store.key(peer)
  const sendError = s.sendErrors[key]
  const busy = !!s.sending[key]
  const compose = h('div', { class: 'composer' })
  if (sendError) compose.append(inlineNotice(sendError, t('发送未确认')))
  const preparing = store.chat.attachments.preparing(peer)
  const selection = store.chat.attachments.selection(peer)
  if (selection) compose.append(draftFiles(ctx, peer))
  if (preparing) compose.append(h('div', { class: 'tiny muted', text: t('正在准备附件…') }))
  const staged = store.chat.attachments.staging.get(key)
  if (busy && staged !== undefined) compose.append(h('div', { class: 'tiny muted', text: t('准备原件 ') + staged + '%' }))
  const box = h('div', { class: 'composer-box' })
  const textarea = h('textarea', {
    attrs: {
      rows: '1',
      placeholder: t("给 {0} 写消息…", peer),
      'aria-label': t('消息'),
      'data-focus': `composer:${peer}`
    }
  })
  textarea.value = store.chat.text(peer)
  const sendButton = h(
    'button',
    { class: 'send', attrs: { title: t('发送 (Enter)'), disabled: busy || preparing || (!selection && !store.chat.text(peer).trim()) || s.ws !== 'connected' } },
    icon('send', 15)
  )
  const syncSend = () => {
    sendButton.disabled = busy || preparing || (!selection && !textarea.value.trim()) || s.ws !== 'connected'
  }
  textarea.addEventListener('paste', event => pasteFiles(ctx, peer, event, textarea))
  screen.addEventListener('dragover', event => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
  })
  screen.addEventListener('drop', event => {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    addFiles(ctx, peer, Array.from(event.dataTransfer.files))
  })
  textarea.addEventListener('input', (event) => {
    store.chat.type(peer, textarea.value)
    if (!isComposing(event)) syncSend()
  })
  textarea.addEventListener('compositionend', syncSend)
  textarea.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
    event.preventDefault()
    if (!sendButton.disabled) void send()
  })
  const send = async () => {
    await store.chat.send(peer)
    const next = document.querySelector<HTMLTextAreaElement>(`[data-focus="composer:${CSS.escape(peer)}"]`)
    next?.focus()
  }
  sendButton.addEventListener('click', () => void send())
  box.append(textarea, sendButton)
  compose.append(box)

  const actions = h(
    'div',
    { class: 'composer-actions' },
    h(
      'div',
      { class: 'left' },
      picker(ctx, peer),
      h(
        'button',
        {
          class: 'btn ghost sm',
          attrs: { title: t('发一张上下文卡片') },
          on: { click: () => store.rooms.directCardDraft?.peer === peer ? store.rooms.startCard() : store.review.startCard(peer) }
        },
        icon('card', 13),
        t('卡片')
      ),
      h(
        'button',
        {
          class: 'btn ghost sm',
          attrs: { title: t('请 Agent 帮忙整理上下文') },
          on: { click: () => store.orca.startAssign(peer) }
        },
        icon('bot', 13),
        'Agent'
      )
    ),
    h('span', {
      class: 'composer-hint',
      attrs: { title: t('Enter 发送，Shift+Enter 换行') },
      text: t(credentialNotice(s.username, s.hasToken)) || (s.ws !== 'connected' ? t('连接中断，恢复后才能发送') : t('Enter 发送 · Shift+Enter 换行'))
    })
  )
  compose.append(actions)
  screen.append(compose)

  return screen
}
