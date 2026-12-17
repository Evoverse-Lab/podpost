import { handledAction, t } from '../i18n'
import { BOT_TRIGGER_TTL_MS, type BotMember, type Room, type RoomMessage } from '../../protocol'
import { cardActivity } from '../../agent-ui'
import { botAvatar } from '../agent-icon'
import { h, icon, isComposing } from '../dom'
import { agentActivityLabel, needsHeader, needsTimeSeparator } from '../format'
import { avatar, callout, cardView, emptyState } from '../pieces'
import { botOnline, mayChangeClose, memberChoice, peopleForm, recipients, targetName } from '../state/participants'
import { roomThread } from '../state/rooms'
import type { AppContext } from '../types'
import { addFiles, attachmentRow, draftFiles, pasteFiles, picker } from './attachments'
import { archiveReceipt } from './archive'
import { actionMenu } from './menu'
import { chatBubble, highlightCardMentions, mentionMatcher, messageFrame, messageQuote, messageTime, systemMessage, type MessageAuthor } from './message'
import { inlineNotice } from './notice'
import { button, check, mentionField, peoplePicker } from './participants'

const back = (click: () => void) => h('button', { class: 'icon-btn', attrs: { 'aria-label': t('返回'), 'data-drop': 'nav:back', 'data-drop-label': t('返回') }, on: { click } }, icon('back', 16))
export const roomMark = (room: Room) => h('span', { class: 'room-mark room-mark-' + room.roomType, attrs: { title: room.roomType === 'group' ? t('群聊') : t('卡片线程') } }, icon(room.roomType === 'group' ? 'users' : 'card', 18))
const badge = (value: string, tone = '') => h('span', { class: 'chip ' + tone, text: value })
export function groupFormView(ctx: AppContext) {
  const rooms = ctx.store.rooms, form = rooms.group!
  const name = h('input', { class: 'input', attrs: { 'aria-label': t('群名称'), placeholder: t('群名称（最多 40 字）'), value: form.name, 'data-focus': 'group-name', disabled: rooms.busy } })
  const valid = () => !!form.name.trim() && [...form.name.trim()].length <= 40
  const create = button(t('创建群聊'), () => void rooms.create(), rooms.busy || !valid(), 'btn primary')
  name.oninput = () => { form.name = name.value; create.disabled = !valid() }
  return h('section', { class: 'screen' }, h('div', { class: 'toolbar' }, back(() => rooms.close()), h('strong', { text: t('建群') })),
    h('div', { class: 'scroll pad room-fields', data: { scroll: 'group-form' } }, h('label', { class: 'field' }, t('群名称'), name),
      peoplePicker(form, rooms.directory(), () => rooms.draw(), rooms.busy)), h('div', { class: 'sticky-actions' }, create))
}
function ask(ctx: AppContext, label: string, body: string, run: () => Promise<void>) {
  ctx.store.ui.ask({ roomId: ctx.store.rooms.activeRoomId, title: label, body, confirmLabel: label, tone: 'danger', run })
}
function hostLabel(member: BotMember) {
  return member.host.kind === 'remote' ? member.host.environment : member.host.hostName || t('本机')
}
function roomTitle(ctx: AppContext, room: Room) {
  const rooms = ctx.store.rooms
  const title = h('div', { class: 'titles grow' })
  if (rooms.rename !== null) {
    const input = h('input', { class: 'input', attrs: { 'aria-label': t('新群名'), value: rooms.rename, 'data-focus': 'room-rename' } })
    input.oninput = () => { rooms.rename = input.value }
    const save = () => void rooms.run(async () => {
      const name = input.value.trim()
      if (!name || [...name].length > 40) throw new Error(t('群名需为 1–40 字'))
      await rooms.manage('rename', { name }); rooms.rename = null
    })
    input.onkeydown = e => { if (!e.isComposing && e.key === 'Enter') save() }
    title.append(input, h('div', { class: 'row' }, button(t('保存'), save, rooms.busy), button(t('取消'), () => { rooms.rename = null; rooms.draw() })))
  } else title.append(button(room.name, () => { rooms.rename = room.name; rooms.draw(); document.querySelector<HTMLInputElement>('[data-focus=room-rename]')?.select() }, !!room.dissolvedAt, 'room-title'))
  return title
}

function drawerView(ctx: AppContext, room: Room) {
  const { store } = ctx, rooms = store.rooms, me = store.s.username
  const write = !room.dissolvedAt, creator = room.createdBy === me
  const body = h('div', { class: 'scroll pad room-fields', data: { scroll: 'members:' + room.id } })
  const manage = (fn: () => Promise<void>) => void rooms.run(fn)
  for (const kind of ['human', 'bot'] as const) {
    const members = room.members.filter(m => m.kind === kind)
    body.append(h('h3', { text: (kind === 'human' ? t('同事') : 'Bot') + ' · ' + members.length }))
    for (const m of members) {
      const row = h('div', { class: 'member-row', data: { member: m.id } })
      if (m.kind === 'human') {
        row.append(avatar(m.username, 'sm', store.s.avatars[m.username] ?? undefined),
          h('div', { class: 'member-identity' }, h('strong', { text: m.username }),
            m.role === 'creator' ? h('small', { text: t('创建人') }) : null))
        if (write && creator && m.username !== me) row.append(button(t('移出'), () => ask(ctx, t('移出成员'), t('将 ') + m.username + t(' 及其托管的 Bot 移出？'), () => rooms.manage('removeMember', { username: m.username }))))
      } else {
        const online = botOnline(m, rooms.presence)
        row.append(botAvatar(m.agent), h('div', { class: 'member-identity' },
          h('div', { class: 'member-name' }, h('strong', { text: m.botName }),
            h('span', { class: 'dot ' + (online ? 'ok' : 'off'), attrs: { 'aria-label': online ? t('在线') : t('离线'), title: online ? t('在线') : t('离线') } })),
          h('small', { text: m.owner + ' · ' + hostLabel(m) })))
        if (write && m.owner === me) row.append(check(t('自动触发'), m.autoTrigger, autoTrigger => manage(() => rooms.manage('setBotConfig', { botId: m.id, autoTrigger })), rooms.busy),
          button(t('移出'), () => ask(ctx, t('移出 Bot'), t('将 ') + m.botName + t(' 移出？'), () => rooms.manage('removeBot', { botId: m.id }))))
      }
      body.append(row)
    }
  }
  if (write) {
    if (rooms.inviting) {
      const form = rooms.inviting
      const choices = rooms.directory().filter(c => !room.members.some(m => m.id === c.target.id))
      body.append(peoplePicker(form, choices, () => rooms.draw(), rooms.busy), button(t('添加所选成员'), () => manage(async () => {
        const { usernames, bots } = recipients(form.selected)
        if (usernames.length) await rooms.manage('addMembers', { usernames })
        for (const bot of bots) {
          if (rooms.activeRoomId !== room.id) return
          await rooms.manage('addBot', { bot })
        }
        rooms.inviting = null
      }), !form.selected.length || rooms.busy))
    } else body.append(button(t('拉同事 / 拉入我的 Bot'), () => { rooms.inviting = peopleForm(); rooms.draw() }))
    if (room.roomType === 'thread' && creator) body.append(button(t('转为固定群'), () => manage(() => rooms.manage('convertToGroup'))))
    body.append(button(t('退出群聊'), () => ask(ctx, t('退出群聊'), t('退出「') + room.name + t('」后将无法查看群历史。'), () => rooms.leave('leave'))))
    if (creator) body.append(button(t('解散群聊'), () => ask(ctx, t('解散群聊'), t('解散「') + room.name + t('」后，成员只能查看历史记录。'), () => rooms.leave('dissolve')), false, 'btn sm danger'))
  }
  return h('section', { class: 'screen member-drawer' }, h('div', { class: 'toolbar' }, back(() => { rooms.drawer = false; rooms.inviting = null; rooms.draw(); rooms.confirm() }), roomTitle(ctx, room), h('strong', { text: t('成员') })), body)
}
export function showPersonalHandled(message: Extract<RoomMessage, {type: 'card'}>, me: string) {
  return message.from !== me || !!message.cardState.myHandled
}
export function roomCardTone(room: Room, message: Extract<RoomMessage, {type: 'card'}>, me: string) {
  const { close, statuses, myHandled } = message.cardState
  if (close.status === 'closed') return 'closed'
  if (statuses.some(s => s.state === 'failed' || s.state === 'unfinished') ||
      message.card.tags.some(tag => tag === 'handoff-failed' || tag === 'agent-result-failed')) return 'failed'
  const assigned = message.card.assignees
  const mine = assigned === 'all' || room.members.some(m => assigned.includes(m.id) && (m.kind === 'human' ? m.username : m.owner) === me)
  return !myHandled && mine && message.from !== me && message.card.kind === 'todo' ? 'pending' : 'open'
}
export function roomCardMenu(store: AppContext['store'], room: Room, message: Extract<RoomMessage, {type: 'card'}>) {
  const { rooms } = store
  const closed = message.cardState.close.status === 'closed'
  const more = []
  if (!room.dissolvedAt) {
    more.push({ label: t('回复/贴结果'), run: () => {
      rooms.draft(room.id).replyTo = message.id
      rooms.draw()
      document.querySelector<HTMLTextAreaElement>('[data-focus=room-compose]')?.focus()
    } })
  }
  if (store.session.canArchive) more.push({ label: t('归档到 Hindsight'), run: () => void rooms.archives.open({ roomId: room.id, cardId: message.id }) })
  if (mayChangeClose(room, message, store.s.username)) more.push({ label: closed ? t('重开') : t('结单'),
    run: () => void rooms.cardAction(message, closed ? 'cardReopen' : 'cardClose'), disabled: rooms.busy })
  return more
}
export function roomAuthor(room: Room, message: RoomMessage): MessageAuthor {
  if (message.senderKind !== 'bot') return { kind: 'human', name: message.from }
  const bots = room.members.filter(member => member.kind === 'bot')
  const exact = bots.find(member => member.id === message.senderBotId) ?? bots.find(member => member.id === message.from)
  const owned = exact ? [] : bots.filter(member => member.owner === message.from &&
    (!message.origin?.botName || member.botName === message.origin.botName))
  const bot = exact ?? (owned.length === 1 ? owned[0] : undefined)
  return { kind: 'bot', name: message.origin?.botName || bot?.botName || 'Bot',
    owner: bot?.owner ?? message.from, agent: message.origin?.agent || bot?.agent }
}

const roomGroup = (message: RoomMessage) => ({
  at: message.at, type: message.type,
  from: message.senderKind === 'bot'
    ? 'bot:' + (message.senderBotId || JSON.stringify([message.from, message.origin?.botName, message.origin?.agent]))
    : 'human:' + message.from
})

function messageView(ctx: AppContext, room: Room, message: RoomMessage, header: boolean,
  parent: RoomMessage | undefined, matcher: RegExp | undefined) {
  const { store } = ctx, rooms = store.rooms
  if (message.type === 'system') return systemMessage(message.text, message)
  const name = (id: string) => {
    const member = room.members.find(m => m.id === id)
    return member ? targetName(memberChoice(member).target) : id
  }
  const author = roomAuthor(room, message)
  const { row, body } = messageFrame(ctx, message, author, {
    mine: author.kind === 'human' && author.name === store.s.username, header, card: message.type === 'card'
  })
  const quote = message.replyTo ? messageQuote(parent) : undefined
  if (message.type === 'card') {
    const { close, statuses, myHandled, claim } = message.cardState
    const closed = close.status === 'closed'
    const { assignees, ...card } = message.card
    const actions: HTMLElement[] = []
    if (!room.dissolvedAt) {
      actions.push(button(t('交给 Agent'), () => store.orca.startAssign(roomThread(room.id), { card, cardId: message.id }), false, 'btn sm primary'))
      if (showPersonalHandled(message, store.s.username)) actions.push(
        button(handledAction(!!myHandled), () => void rooms.cardAction(message, 'cardMarkHandled', !myHandled), rooms.busy))
    }
    const more = roomCardMenu(store, room, message)
    const archive = rooms.archives.get({ roomId: room.id, cardId: message.id })
    if (more.length) actions.push(actionMenu(ctx, 'card:' + room.id + ':' + message.id, t('更多卡片操作'), more))
    const progress = h('div', { class: 'card-progress' })
    for (const status of statuses) {
      const activity = cardActivity({ status })
      if (activity) progress.append(h('div', { text: name(status.participantId) + ' · ' + agentActivityLabel(activity) + (status.note ? ' · ' + status.note : '') }))
    }
    if (closed && close.closedBy) progress.append(h('small', { text: t('由 ') + close.closedBy + (close.closedAt ? t(' 于 ') + new Date(close.closedAt).toLocaleString() : '') + t(' 结单') }))
    else if (close.reopenedBy) progress.append(h('small', { text: t('由 ') + close.reopenedBy + t(' 重开') }))
    const tone = roomCardTone(room, message, store.s.username)
    const article = cardView(ctx, card, { quote, pending: tone === 'pending', drag: { threadId: roomThread(room.id), messageId: message.id }, claim, handled: !!myHandled,
      labels: [badge(closed ? t('已结单') : t('进行中'), closed ? 'closed' : ''), badge(t('负责人 · ') + (assignees === 'all' ? t('全员') : assignees.map(name).join('、')))],
      details: progress.childElementCount ? progress : undefined, actions })
    article.dataset.state = tone
    const receipt = store.session.canArchive ? archiveReceipt(archive) : null
    if (receipt) article.append(receipt)
    highlightCardMentions(article, matcher)
    body.append(article)
  } else body.append(chatBubble(ctx, message.text, matcher, quote, true))
  for (const id of message.attachments ?? []) body.append(attachmentRow(ctx, message, id))
  for (const target of message.mentions ?? []) {
    const m = target.kind === 'bot' && room.members.find(member => member.id === target.id)
    if (m && m.kind === 'bot' && rooms.presence && !botOnline(m, rooms.presence) && m.autoTrigger && Date.now() - message.at < BOT_TRIGGER_TTL_MS)
      body.append(h('span', { class: 'tiny muted', text: m.botName + t(' 当前离线，10 分钟内上线可自动处理') }))
  }
  return row
}

export function roomView(ctx: AppContext, room: Room) {
  const { store } = ctx, rooms = store.rooms, key = roomThread(room.id)
  if (rooms.drawer) return drawerView(ctx, room)
  const screen = h('section', { class: 'screen room-screen chat-screen' })
  const humans = room.members.filter(m => m.kind === 'human').length
  const title = roomTitle(ctx, room)
  title.append(h('small', { text: humans + t(' 位同事 · ') + (room.members.length - humans) + t(' 个 Bot') }))
  screen.append(h('header', { class: 'toolbar thread-top' }, back(() => rooms.close()), roomMark(room), title,
    button(t('成员'), () => { rooms.drawer = true; rooms.draw() }, false, 'btn sm ghost room-members'),
    h('button', { class: 'icon-btn', attrs: { 'aria-label': t('同步'), title: t('同步群聊'), disabled: rooms.loading },
      on: { click: () => { void rooms.refresh(); void rooms.sync() } } }, icon('refresh', 15))))
  if (rooms.error) screen.append(inlineNotice(rooms.error, t('房间同步失败'), button(t('重试'), () => void rooms.sync())))
  if (room.roomType === 'thread' && store.session.canArchive) screen.append(h('div', { class: 'thread-archive' },
    archiveReceipt(rooms.archives.get({ roomId: room.id })),
    button(t('归档线程到 Hindsight'), () => void rooms.archives.open({ roomId: room.id }), false, 'btn sm ghost')))
  const list = h('div', { class: 'scroll room-log chat-log', data: { scroll: 'room-messages:' + room.id, drop: room.dissolvedAt ? undefined : key, dropLabel: t('转发给 ') + room.name } })
  const page = rooms.pages.get(room.id)
  if (page?.hasMore) list.append(button(t('更早的消息'), () => void rooms.sync(true), rooms.loading))
  if (!page?.messages.length) list.append(emptyState(rooms.loading ? t('正在同步消息…') : t('暂无消息')))
  const root = page?.root
  const names = new Set([t('全员'), ...room.members.map(member => targetName(memberChoice(member).target))])
  const currentMentions = mentionMatcher([...names])
  const matcher = (message: RoomMessage) => {
    const historical = (message.mentions ?? []).map(targetName).filter(name => !names.has(name))
    return historical.length ? mentionMatcher([...names, ...historical]) : currentMentions
  }
  const byId = new Map(page?.messages.map(message => [message.id, message]))
  if (root) {
    byId.set(root.id, root)
    const main = messageView(ctx, room, root, true, root.replyTo ? byId.get(root.replyTo) : undefined, matcher(root))
    main.setAttribute('data-room-root', '')
    list.append(h('div', { class: 'section-title', text: t('线程主卡') }), messageTime(root.at), main)
    if (page && page.messages.length > 1) screen.append(button(t('主卡 · ') + (root.card?.title ?? room.name),
      () => main.scrollIntoView({ block: 'start' }), false, 'room-pin'))
  }
  let previous: RoomMessage | undefined
  for (const message of page?.messages ?? []) {
    if (message.id === root?.id) continue
    if (needsTimeSeparator(previous?.at ?? root?.at, message.at)) list.append(messageTime(message.at))
    list.append(messageView(ctx, room, message, needsHeader(previous && roomGroup(previous), roomGroup(message)),
      message.replyTo ? byId.get(message.replyTo) : undefined, matcher(message)))
    previous = message
  }
  screen.append(list)
  if (room.dissolvedAt) { screen.append(callout('plain', null, t('群聊已解散，仅可查看历史'))); return screen }
  const foot = h('div', { class: 'composer room-composer' })
  const notices = h('div', { class: 'trigger-notices' })
  for (const trigger of rooms.triggers) {
    const bot = room.members.find(m => m.id === trigger.botId && m.kind === 'bot' && m.owner === store.s.username)
    if (!bot || bot.kind !== 'bot') continue
    const expired = trigger.status === 'expired'
    notices.append(callout('warn', expired ? t('离线超过 10 分钟') : t('待你放行'), trigger.requestedBy + t(' 提及 @') + bot.botName,
      h('div', { class: 'row wrap' }, button(expired ? t('手动补跑') : t('放行交给 Bot'), () => void rooms.trigger(trigger, true), rooms.busy),
        button(t('忽略'), () => void rooms.trigger(trigger, false), rooms.busy))))
  }
  const draft = rooms.draft(room.id), files = store.chat.attachments
  const input = h('textarea', { class: 'textarea', attrs: { rows: 2, 'aria-label': t('群消息'), placeholder: t('发送消息，@ 提及成员'), 'data-focus': 'room-compose', disabled: rooms.busy } })
  const send = h('button', { class: 'send', attrs: { type: 'button', 'aria-label': t('发送'), title: t('发送 (Enter)'),
    disabled: rooms.busy || files.preparing(key) || (!draft.text.trim() && !files.selection(key)) },
    on: { click: () => void rooms.sendText() } }, icon('send', 15))
  const field = mentionField(input, draft, room.members.map(memberChoice), () => { send.disabled = rooms.busy || files.preparing(key) || (!draft.text.trim() && !files.selection(key)) })
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !isComposing(e) && !e.shiftKey) { e.preventDefault(); if (!send.disabled) send.click() } })
  input.onpaste = e => pasteFiles(ctx, key, e, input)
  screen.ondragover = e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault() }
  screen.ondrop = e => { if (e.dataTransfer?.files.length) { e.preventDefault(); addFiles(ctx, key, Array.from(e.dataTransfer.files)) } }
  if (draft.replyTo) foot.append(h('div', { class: 'composer-reply' }, messageQuote(byId.get(draft.replyTo)),
    button(t('取消回复'), () => { delete draft.replyTo; rooms.draw() }, false, 'btn sm ghost')))
  foot.append(notices, draftFiles(ctx, key), h('div', { class: 'composer-box' }, field, send),
    h('div', { class: 'composer-actions' }, h('div', { class: 'left' }, picker(ctx, key),
      h('button', { class: 'btn ghost sm', on: { click: () => rooms.startCard(room.id) } }, icon('card', 13), t('卡片'))),
      h('span', { class: 'composer-hint', attrs: { title: t('Enter 发送，Shift+Enter 换行') }, text: t('Enter 发送 · Shift+Enter 换行') })))
  screen.append(foot)
  return screen
}
