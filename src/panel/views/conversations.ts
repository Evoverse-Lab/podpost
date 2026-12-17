import { t } from '../i18n'
import { h, icon } from '../dom'
import { botAvatar } from '../agent-icon'
import { relativeTime } from '../format'
import { avatar, emptyState, skeletonRows } from '../pieces'
import { botGroups, conversationPreview, conversationSource, type BotContact, type ContactGroup, type Conversation, type ConversationType } from '../state/conversations'
import type { AppContext } from '../types'
import { connectionNotice } from './chat'
import { actionMenu } from './menu'
import { inlineNotice } from './notice'
import { button } from './participants'
import { roomMark } from './rooms'

function searchField(label: string, placeholder: string, text: string, change: (value: string) => void) {
  const input = h('input', { data: { focus: label }, attrs: { type: 'search', 'aria-label': label, placeholder, value: text } })
  input.oninput = () => change(input.value)
  return h('label', { class: 'search' }, icon('search', 14), input)
}

const createKey = 'new-conversation'
export function createActions(store: AppContext['store']) {
  const { rooms, s } = store
  return [
    { label: t('发卡片（1 人或多人）'), run: () => rooms.startCard(), disabled: !s.hasToken },
    { label: t('新建固定群'), run: () => rooms.newGroup(), disabled: !rooms.enabled }
  ]
}

export function highlightedParts(value: string, query: string) {
  const chunks: { text: string; match: boolean }[] = []
  const needle = query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (!needle) return [{ text: value, match: false }]
  let end = 0
  for (const hit of value.matchAll(new RegExp(needle, 'giu'))) {
    if (hit.index > end) chunks.push({ text: value.slice(end, hit.index), match: false })
    chunks.push({ text: hit[0], match: true })
    end = hit.index + hit[0].length
  }
  if (end < value.length) chunks.push({ text: value.slice(end), match: false })
  return chunks
}

const highlights = (value: string, query: string) => highlightedParts(value, query)
  .map(part => part.match ? h('mark', { text: part.text }) : part.text)

function conversationRow(ctx: AppContext, item: Conversation) {
  const { store } = ctx, { room, name, key } = item
  const query = store.s.query.trim()
  const preview = conversationPreview(item, query)
  const status = (text: string, tone: string) => h('span', { class: 'row-badge ' + tone, text })
  return h('div', { class: 'conversation' },
    h('button', { class: 'peer' + (room ? ' room-row' : ''),
      data: { name, room: room?.id, peer: room ? undefined : name, drop: room ? key : 'peer:' + name, dropLabel: t('发给 ') + name },
      on: { click: () => void store.conversations.open(room ?? name) } },
      room ? roomMark(room) : avatar(name, 'lg', store.s.avatars[name] ?? undefined),
      h('span', { class: 'peer-main' },
        h('span', { class: 'row-line' }, h('strong', { class: 'peer-name' }, ...highlights(name, query)),
          (room || query) && status(conversationSource(item), 'conversation-source'),
          item.at ? h('time', { text: relativeTime(item.at) }) : null),
        h('span', { class: 'row-line' },
          room?.hasUnreadMention && status(t('@我'), 'thread-status'), item.pending && status(t('待处理'), 'pending'),
          room?.roomType === 'thread' && status(room.rootCardStatus === 'closed' ? t('已结单') : t('进行中'), 'thread-status'),
          h('span', { class: 'peer-preview' }, ...highlights(preview || t('暂无消息'), query)),
          item.unread > 0 && h('span', { class: 'unread-dot', attrs: { 'aria-label': item.unread + t(' 条未读') } })))),
    actionMenu(ctx, 'row:' + key, name + t('的会话操作'), [{ label: t('移出列表'), run: () => void store.conversations.hide(key) }]))
}

function hiddenConversations(store: AppContext['store']) {
  const inbox = store.conversations, rows = inbox.hiddenRows()
  if (!rows.length) return null
  const details = h('details', { class: 'hidden-conversations', attrs: { open: inbox.hiddenExpanded } },
    h('summary', { attrs: { 'data-focus-key': 'hidden-conversations' }, text: t('已隐藏会话 (') + rows.length + ')' }),
    ...rows.map(({ key, name, type }) => h('div', { class: 'row between' },
      h('span', { class: 'grow' }, h('strong', { text: name }), h('small', { text: type })),
      h('button', { class: 'btn sm ghost', attrs: { 'aria-label': t('恢复 ') + name, disabled: inbox.restoringHidden(key) },
        on: { click: () => void inbox.restoreHidden(key) } }, t('恢复')))))
  details.addEventListener('toggle', () => { if (details.isConnected) inbox.hiddenExpanded = details.open })
  return details
}

export function messagesView(ctx: AppContext, active: Conversation[]) {
  const { store } = ctx, { conversations: inbox, rooms, s } = store
  const create = actionMenu(ctx, createKey, t('新建卡片或群'), createActions(store), 'plus')
  const top = h('header', { class: 'list-top inbox-top' },
    h('div', { class: 'list-title' }, h('h2', { text: t('消息') }), create))
  top.append(searchField(t('搜索会话'), t('搜索会话、成员、摘要或卡片标题'), s.query,
    value => store.update(state => { state.query = value })))
  const filters = h('div', { class: 'inbox-tools' })
  for (const value of ['全部', '未读', '卡片'] as const) filters.append(h('button', {
    class: 'filter-chip', attrs: { 'aria-pressed': String(inbox.filter === value), 'data-focus-key': 'filter:' + value }, text: t(value),
    on: { click: () => { inbox.filter = value; ctx.render() } } }))
  const types: [ConversationType, string][] = [['all', t('全部类型')], ['dm', t('私聊')], ['group', t('固定群')], ['thread', t('卡片线程')]]
  const type = h('select', { class: 'select inbox-type', attrs: { 'aria-label': t('会话类型'), 'data-focus-key': 'inbox-type' } },
    ...types.map(([value, label]) => h('option', { attrs: { value }, text: label })))
  type.value = inbox.type
  type.addEventListener('change', () => { inbox.type = type.value as ConversationType; ctx.render() })
  filters.append(type)
  top.append(filters)
  const list = h('div', { class: 'scroll peers', data: { scroll: 'peers' } })
  const connection = connectionNotice(ctx)
  if (connection) list.append(connection)
  if (rooms.listError) list.append(inlineNotice(rooms.listError, t('群聊目录暂未更新'), button(t('重试'), () => void rooms.initialize())))
  if (inbox.error) list.append(inlineNotice(inbox.error, t('消息列表暂未更新'), button(t('重试'), () => void inbox.load())))
  if (!inbox.ready && !inbox.error) list.append(skeletonRows(3))
  if (inbox.ready) {
    const rows = inbox.filtered(active)
    list.append(...rows.map(row => conversationRow(ctx, row)))
    if (!active.length) {
      const empty = emptyState(t('还没有活跃会话'))
      empty.append(h('div', { class: 'empty-actions' }, button(t('去通讯录找同事'), () => store.session.choose('contacts'), false, 'btn primary'),
        h('button', { class: 'btn', data: { menu: createKey }, on: { click: () => create.querySelector('button')!.click() } }, t('新建卡片或群'))))
      list.append(empty)
    } else if (!rows.length) list.append(emptyState(t('没有匹配的会话')))
  }
  const hidden = hiddenConversations(store)
  if (hidden) list.append(hidden)
  if (ctx.drag.dragging) list.append(h('div', { class: 'drop-zone list-zone', data: { drop: 'new-agent', dropLabel: t('新建 Agent 并预填卡片') } },
    icon('bot', 14), t('新建 Agent')))
  return h('section', { class: 'screen' }, top, list)
}

function entry(mark: HTMLElement, name: string, note: string, open: () => void) {
  return h('button', { class: 'directory-entry', on: { click: open } }, mark,
    h('span', { class: 'grow' }, h('strong', { class: 'truncate', text: name }),
      note && h('small', { class: 'truncate', text: note })), icon('forward', 13))
}

function botDetailView(ctx: AppContext, contact: BotContact) {
  const { store } = ctx, { bot, groups, online } = contact
  const host = bot.host.kind === 'local' ? t('本机') : bot.host.environment
  const body = h('div', { class: 'scroll bot-detail', data: { scroll: 'bot-detail:' + bot.name } },
    h('div', { class: 'bot-profile' }, botAvatar(bot.agent),
      h('div', { class: 'grow' }, h('strong', { text: bot.name }), h('div', { class: 'bot-metadata' },
        h('span', { class: 'chip', text: host }), h('span', { text: bot.agent }),
        h('span', { class: 'bot-presence' }, h('i', { class: 'dot ' + (online ? 'ok' : 'off') }), online ? t('在线') : t('离线'))))),
    h('div', { class: 'bot-actions' },
      button(t('带它发卡片'), () => contact.startCard(), !store.rooms.enabled, 'btn primary'),
      button(t('带它建群'), () => contact.newGroup(), !store.rooms.enabled, 'btn')))
  const list = h('section', { class: 'directory-group' }, h('header', {}, h('h3', {}, t('已加入的群聊'),
    h('span', { class: 'directory-count', text: String(groups.length) }))))
  for (const room of groups) list.append(entry(roomMark(room), room.name, room.members.length + t(' 位成员'), () => void store.conversations.open(room, contact)))
  if (!groups.length) list.append(h('p', { class: 'small muted', text: t('暂未加入群聊') }))
  body.append(list, button(t('去设置管理全局自动触发'), () => {
    contact.settings()
    const section = document.getElementById('bot-default')
    section?.focus({ preventScroll: true })
    section?.scrollIntoView({ block: 'center' })
  }, !store.rooms.enabled, 'btn ghost bot-settings-link'))
  return h('section', { class: 'screen' }, h('header', { class: 'toolbar' },
    h('button', { class: 'icon-btn', attrs: { 'aria-label': t('返回通讯录') },
      on: { click: () => store.session.choose('contacts') } }, icon('back', 16)),
    h('h2', { class: 'bot-heading truncate', text: bot.name })), body)
}

export function contactsView(ctx: AppContext) {
  const { store } = ctx, { conversations, rooms, s } = store
  if (conversations.botContact) return botDetailView(ctx, conversations.botContact)
  const query = conversations.contactSearch
  const match = (value: string) => value.toLowerCase().includes(query)
  const refresh = () => { void store.chat.refresh(); void rooms.initialize(); void store.orca.loadTree(true) }
  const list = h('div', { class: 'scroll directory', data: { scroll: 'contacts' } })
  const section = (group: ContactGroup, name: string, count: number, action?: HTMLElement) => {
    const id = 'contacts-' + group
    const open = conversations.contactGroupOpen(group, count)
    const toggle = h('button', { class: 'directory-toggle',
      attrs: { type: 'button', 'aria-expanded': String(open), 'aria-controls': id },
      data: { focus: id }, on: { click: () => conversations.toggleContactGroup(group, count) } },
      icon('forward', 13), name, h('span', { class: 'directory-count', text: String(count) }))
    const body = h('div', { attrs: { id, hidden: !open } })
    list.append(h('section', { class: 'directory-group' }, h('header', {}, h('h3', {}, toggle), action), body))
    return open ? body : undefined
  }
  const groups = rooms.list.filter(room => room.roomType === 'group' && !room.dissolvedAt && match(room.name))
  const groupList = section('groups', t('我的群聊'), groups.length, button(t('+ 建群'), () => rooms.newGroup(), !rooms.enabled, 'btn sm ghost'))
  if (groupList) for (const room of groups) groupList.append(entry(roomMark(room), room.name, room.members.length + t(' 位成员'), () => void conversations.open(room)))
  const bots = (s.tree?.bots ?? []).filter(b => match(b.name + ' ' + (b.host.kind === 'local' ? t('本机') : b.host.environment)))
  const botList = section('bots', t('我的 Bot'), bots.length)
  if (botList) for (const bot of bots) {
    const host = bot.host.kind === 'local' ? t('本机') : bot.host.environment
    const joined = botGroups(bot, rooms.list, s.username, rooms.localHost)
    botList.append(entry(botAvatar(bot.agent), bot.name,
      host + t(' · 已加入 ') + joined.length + t(' 个群'), () => conversations.showBot(bot)))
  }
  const peers = [...new Set(s.peers)].filter(p => p !== s.username && match(p)).sort((a, b) => a.localeCompare(b))
  const colleagues = section('peers', t('全部同事'), peers.length)
  if (colleagues) for (const name of peers) colleagues.append(entry(avatar(name, 'lg', s.avatars[name] ?? undefined), name, '', () => void conversations.open(name)))
  for (const [error, fallback] of [[s.peersError, t('同事目录暂未更新')], [rooms.listError, t('群聊目录暂未更新')], [s.treeError, t('Bot 目录暂未更新')]]) {
    if (error) list.prepend(inlineNotice(error, fallback!, button(t('重试'), refresh)))
  }
  return h('section', { class: 'screen' }, h('header', { class: 'list-top inbox-top' },
    h('div', { class: 'list-title' }, h('h2', { text: t('通讯录') }), h('button', { class: 'icon-btn', attrs: { 'aria-label': t('刷新目录'), title: t('刷新目录'), disabled: s.peersBusy || s.treeBusy },
      on: { click: refresh } }, icon('refresh', 15))),
    searchField(t('搜索通讯录'), t('搜索群聊、Bot 或同事'), conversations.contactQuery,
      value => conversations.searchContacts(value))), list)
}
