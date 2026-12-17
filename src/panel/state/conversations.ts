import { t } from '../i18n'
import type { OrcaBotNode, Room } from '../../protocol'
import { botChoice } from './participants'
import { problem } from '../bridge'
import { messagePreview, threadSummary } from '../format'
import type { DeskState } from './core'

export const primaryTabs = [
  { value: 'chat', label: '消息' }, { value: 'contacts', label: '通讯录' },
  { value: 'kb', label: '知识库' }, { value: 'settings', label: '设置' }
] as const
export function availableTabs(knowledge: boolean) {
  return knowledge ? primaryTabs : primaryTabs.filter(tab => tab.value !== 'kb')
}

export function nextPrimaryTab(current: (typeof primaryTabs)[number]['value'], step: 1 | -1, knowledge = true) {
  const tabs = availableTabs(knowledge)
  const index = tabs.findIndex(tab => tab.value === current)
  return tabs[(index + step + tabs.length) % tabs.length]!.value
}

export type ConversationFilter = '全部' | '未读' | '卡片'
export type ConversationType = 'all' | 'dm' | 'group' | 'thread'
export type ContactGroup = 'groups' | 'bots' | 'peers'
export type Conversation = {
  key: string; name: string; at: number; preview: string; unread: number; hasCard: boolean; pending: boolean; room?: Room; cardTitle?: string
}

function humanNames(room?: Room) {
  return room?.members.flatMap(member => member.kind === 'human' ? [member.username] : []) ?? []
}

export function conversationPreview(row: Conversation, query: string) {
  const needle = query.trim().toLowerCase()
  if (!needle || [row.name, row.preview].some(text => text.toLowerCase().includes(needle))) return row.preview
  return [row.cardTitle, ...humanNames(row.room)].find(text => text?.toLowerCase().includes(needle)) ?? row.preview
}

export function conversationSource(row: Conversation) {
  return row.room ? (row.room.roomType === 'thread' ? t('线程') : t('群')) : t('私聊')
}

const roomActivity = (room: Room) => room.lastMessageAt || room.createdAt

export function roomHasCards(room: Room & { openTodoCount?: number; lastMessageType?: string }, cached = false): boolean {
  return room.roomType === 'thread' || room.hasCards === true || room.hasPendingCard ||
    (room.openTodoCount ?? 0) > 0 || room.lastMessageType === 'card' || cached
}

export function botGroups(bot: OrcaBotNode, rooms: Room[], owner: string, localHost: string) {
  const { host } = bot
  return rooms.filter(room => room.roomType === 'group' && !room.dissolvedAt && room.members.some(m =>
    m.kind === 'bot' && m.owner === owner && m.botName === bot.name && (host.kind === 'remote'
      ? m.host.kind === 'remote' && host.environment === m.host.environment
      : m.host.kind === 'local' && !!localHost && m.host.hostName.split('.')[0] === localHost.split('.')[0])))
}

export class BotContact {
  constructor(private readonly core: DeskState, private readonly selected: OrcaBotNode) {}

  private get current() {
    const { name, host } = this.selected
    return this.core.s.tree?.bots.find(bot => bot.name === name && (host.kind === 'local'
      ? bot.host.kind === 'local' : bot.host.kind === 'remote' && bot.host.environment === host.environment))
  }

  get bot() { return this.current ?? this.selected }
  get online() {
    const { s } = this.core, bot = this.current
    return s.ws === 'connected' && !s.treeError && !!bot && (bot.host.kind === 'local' || !s.tree!.unreachable.includes(bot.host.environment))
  }
  get groups() { return botGroups(this.bot, this.core.rooms.list, this.core.s.username, this.core.rooms.localHost) }

  startCard() { this.core.rooms.startCard(undefined, botChoice(this.bot, this.core.s.username)) }
  newGroup() { this.core.rooms.newGroup(botChoice(this.bot, this.core.s.username)) }
  settings() { this.core.session.choose('settings') }
}

type Hidden = { hidden: Record<string, number> }

export class ConversationsStore {
  hidden: Record<string, number> = {}
  ready = false
  error = ''
  filter: ConversationFilter = '全部'
  type: ConversationType = 'all'
  hiddenExpanded = false
  private restoring = new Set<string>()
  private directoryQuery = ''
  private collapsedContacts = new Set<ContactGroup>()
  private searchExpansion = new Map<ContactGroup, boolean>()
  botContact: BotContact | null = null
  private hiding = new Set<string>()
  private epoch = 0
  private revision = 0
  constructor(private readonly core: DeskState) {}

  reset() {
    this.epoch++
    this.revision++
    this.hiding.clear()
    this.hidden = {}
    this.ready = false
    this.error = ''
    this.filter = '全部'
    this.type = 'all'
    this.hiddenExpanded = false
    this.restoring.clear()
    this.directoryQuery = ''
    this.collapsedContacts.clear()
    this.searchExpansion.clear()
    this.botContact = null
  }

  get contactQuery() { return this.directoryQuery }
  get contactSearch() { return this.directoryQuery.trim().toLowerCase() }

  searchContacts(value: string) {
    const previous = this.contactSearch
    this.directoryQuery = value
    if (previous !== this.contactSearch) this.searchExpansion.clear()
    this.core.update(() => {})
  }

  contactGroupOpen(group: ContactGroup, matches: number): boolean {
    return this.searchExpansion.get(group) ?? ((!!this.contactSearch && matches > 0) || !this.collapsedContacts.has(group))
  }

  toggleContactGroup(group: ContactGroup, matches: number) {
    const open = this.contactGroupOpen(group, matches)
    if (this.contactSearch) this.searchExpansion.set(group, !open)
    else if (open) this.collapsedContacts.add(group)
    else this.collapsedContacts.delete(group)
    this.core.update(() => {})
  }

  changed(snapshot: Hidden) {
    this.revision++
    this.hidden = snapshot.hidden
    this.error = ''
    this.ready = true
    this.core.update(s => {
      if (s.alert && Object.hasOwn(this.hidden, 'dm:' + s.alert.from)) s.alert = null
    })
  }

  async load() {
    const version = ++this.revision
    try {
      const snapshot = await this.core.request<Hidden>('conversations.hidden')
      if (version === this.revision) this.changed(snapshot)
    } catch (error) {
      if (version === this.revision) {
        this.error = problem(error)
        this.core.update(() => {})
      }
    }
  }

  private async change(key: string, hide: boolean) {
    const epoch = this.epoch, version = this.revision
    try {
      const snapshot = await this.core.request<Hidden>(hide ? 'conversations.hide' : 'conversations.unhide', { key })
      if (epoch !== this.epoch) return false
      if (this.revision === version) this.changed(snapshot)
      return true
    } catch (error) {
      if (epoch === this.epoch) {
        this.core.ui.toast(problem(error), 'error')
        await this.load()
      }
      return false
    }
  }

  async hide(key: string) {
    if (this.hiding.has(key)) return
    const epoch = this.epoch
    this.hiding.add(key)
    this.core.update(() => {})
    const success = await this.change(key, true)
    if (this.epoch !== epoch) return
    this.hiding.delete(key)
    if (success && Object.hasOwn(this.hidden, key)) this.core.ui.toast(t('已移出消息列表，历史记录已保留'), 'ok', () => {
      if (epoch === this.epoch) void this.change(key, false)
    })
    else this.core.update(() => {})
  }

  showBot(bot: OrcaBotNode) {
    this.botContact = new BotContact(this.core, bot)
    this.core.update(() => {})
  }

  async open(target: string | Room, fromBot?: BotContact) {
    const key = typeof target === 'string' ? 'dm:' + target : 'room:' + target.id
    if (this.hiding.has(key)) return
    if ((fromBot || !this.ready || Object.hasOwn(this.hidden, key)) && !await this.change(key, false)) return
    if (fromBot && (this.botContact !== fromBot || this.core.s.tab !== 'contacts' || this.core.s.editor || this.core.rooms.group)) return
    if (typeof target === 'string') this.core.chat.open(target)
    else this.core.rooms.open(target)
  }

  hiddenRows() {
    return Object.entries(this.hidden).sort((a, b) => b[1] - a[1]).flatMap(([key]) => {
      if (key.startsWith('dm:')) return [{ key, name: key.slice(3), type: t('私聊') }]
      if (!key.startsWith('room:')) return []
      const room = this.core.rooms.list.find(item => item.id === key.slice(5))
      if (room?.dissolvedAt) return []
      return [{ key, name: room?.name ?? key.slice(5), type: room?.roomType === 'thread' ? t('卡片线程') : room ? t('固定群') : t('群聊') }]
    })
  }

  restoringHidden(key: string) { return this.restoring.has(key) }

  async restoreHidden(key: string) {
    if (!Object.hasOwn(this.hidden, key) || this.restoring.has(key)) return
    const epoch = this.epoch
    this.restoring.add(key)
    this.core.update(() => {})
    try { await this.change(key, false) }
    finally {
      if (epoch === this.epoch) { this.restoring.delete(key); this.core.update(() => {}) }
    }
  }

  private isVisible(key: string) {
    return !Object.hasOwn(this.hidden, key) && !this.hiding.has(key)
  }

  sharedRooms(peer: string) {
    const { s, rooms } = this.core
    if (!this.ready || !s.username || peer === s.username) return []
    return rooms.list.filter(room => {
      if (room.dissolvedAt || !this.isVisible('room:' + room.id)) return false
      const names = humanNames(room)
      return names.includes(s.username) && names.includes(peer)
    }).sort((a, b) => Number(b.roomType === 'thread') - Number(a.roomType === 'thread') ||
      roomActivity(b) - roomActivity(a) || a.name.localeCompare(b.name))
  }

  active(): Conversation[] {
    if (!this.ready) return []
    const { s, rooms, chat } = this.core
    const messages = chat.publicMessages().filter(m => !m.threadId.startsWith('room:') && !m.threadId.startsWith('kb:'))
    const summary = threadSummary(messages, s.username)
    for (const message of s.messages) {
      if (message.type === 'system' && message.to === s.username && message.threadId && !message.threadId.startsWith('room:') && !message.threadId.startsWith('kb:') && message.at > (summary.last.get(message.threadId)?.at ?? 0))
        summary.last.set(message.threadId, message)
    }
    const lastCard = new Map<string, typeof messages[number]>()
    for (const message of messages) {
      if (message.card && message.at >= (lastCard.get(message.threadId)?.at ?? -Infinity)) lastCard.set(message.threadId, message)
    }
    const cards = new Set(lastCard.keys())
    const pending = new Set(messages.filter(m => m.to === s.username && m.from !== s.username && !m.handled &&
      m.type === 'card' && m.card?.kind === 'todo').map(m => m.threadId))
    const drafts = new Map<string, string>()
    const draftKeys = new Set([...Object.keys(s.cards), ...Object.keys(s.texts), ...chat.attachments.draftKeys()])
    for (const key of draftKeys) {
      const [owner, peer] = JSON.parse(key) as [string, string]
      if (owner !== this.core.accountKey || !peer || peer.startsWith('room:')) continue
      const card = s.cards[key], body = s.texts[key]?.trim()
      if (card) cards.add(peer)
      const draft = body || card?.title || (card && t('卡片')) || (chat.attachments.selection(peer) && t('附件'))
      if (draft) drafts.set(peer, draft)
    }
    const single = rooms.directCardDraft
    if (single) { cards.add(single.peer); drafts.set(single.peer, single.title) }
    for (const draft of [...s.work.drafts, ...(s.work.handledDrafts ?? [])]) {
      if (!draft.to || draft.to.startsWith('room:')) continue
      cards.add(draft.to)
      if (!drafts.has(draft.to)) drafts.set(draft.to, draft.card.title)
    }
    const names = new Set([...summary.last.keys(), ...drafts.keys()])
    const items: Conversation[] = Array.from(names, name => {
      const last = summary.last.get(name)
      return { key: 'dm:' + name, name, at: last?.at ?? 0, unread: summary.unread.get(name) ?? 0,
        preview: drafts.has(name) ? t('草稿 · ') + drafts.get(name) : last ? messagePreview(last, s.username) : '', hasCard: cards.has(name), pending: pending.has(name), cardTitle: lastCard.get(name)?.card?.title }
    })
    for (const room of rooms.list) {
      if (room.dissolvedAt) continue
      const page = rooms.pages.get(room.id)
      const latestCard = page?.messages.slice().reverse().find(message => message.type === 'card') ?? page?.root
      const cardTitle = room.lastCardTitle || latestCard?.card?.title
      items.push({ key: 'room:' + room.id, room, name: room.name, at: roomActivity(room),
        preview: room.preview, unread: room.unreadCount, pending: room.hasPendingCard,
        hasCard: roomHasCards(room, !!latestCard?.card || !!cardTitle), cardTitle })
    }
    return items.filter(row => this.isVisible(row.key))
      .sort((a, b) => b.at - a.at || a.name.localeCompare(b.name))
  }

  filtered(rows: Conversation[]) {
    const query = this.core.s.query.trim().toLowerCase()
    return rows.filter(row =>
      (!query || row.name.toLowerCase().includes(query) || conversationPreview(row, query).toLowerCase().includes(query)) &&
      (this.type === 'all' || this.type === (row.room?.roomType ?? 'dm')) &&
      (this.filter === '全部' || (this.filter === '卡片' ? row.hasCard : row.unread > 0)))
  }
}
