import { assert, test } from 'orca/testing'
import type { ChatMessage, Room, RoomMessage } from '../protocol'
import { DeskState } from './state/core'
import { availableTabs, conversationPreview, conversationSource, nextPrimaryTab, primaryTabs, roomHasCards } from './state/conversations'
import { outgoingDelivery } from './views/chat'
import { createActions, highlightedParts } from './views/conversations'
import { friendlyError } from './views/notice'
import { roomCardMenu, roomCardTone, showPersonalHandled } from './views/rooms'

const card = { kind: 'todo' as const, title: '接口评审', content: '复核字段', tags: [] }
function desk(request: (name: string, input?: any) => Promise<unknown> = () => new Promise(() => {})) {
  const store = new DeskState({ request, on: () => ({ dispose() {} }) }, () => {})
  store.s.username = 'alice'
  return store
}
function room(id: string, changes: Partial<Room> = {}): Room {
  return { id, name: id, roomType: 'group', createdBy: 'bob', createdAt: 1, updatedAt: 1, revision: 1,
    lastMessageAt: 2, lastSeq: 1, myReadSeq: 0, unreadCount: 1, preview: '消息', hasUnreadMention: false,
    hasPendingCard: false, members: [{ kind: 'human', username: 'alice', id: 'user:alice', role: 'member', addedBy: 'bob', joinedAt: 1 }], ...changes }
}
const dm = (peer: string, at: number, changes: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: peer + at, from: peer, to: 'alice', type: 'text', threadId: peer, at, read: false, ...changes })
const ticket = (id: string): Extract<RoomMessage, { type: 'card' }> =>
  ({ id: 'card1', seq: 1, at: 1, type: 'card', senderKind: 'human', from: 'bob', roomId: id, triggerDepth: 0,
    card: { ...card, assignees: 'all' }, cardState: { close: { status: 'open' }, statuses: [] } })

test('shared threads use visible human memberships and open directly from the private chat', async () => {
  const store = desk()
  const { conversations, rooms } = store
  const human = (username: string) => ({ kind: 'human' as const, username, id: 'user:' + username,
    role: 'member' as const, addedBy: 'alice', joinedAt: 1 })
  const members = ['alice', 'bob'].map(human)
  const thread = room('review', { roomType: 'thread', members, name: '接口评审' })
  const group = room('group', { members, lastMessageAt: 10 })
  const bot = { kind: 'bot' as const, id: 'bot:other', owner: 'bob', botName: 'Review', agent: 'codex',
    host: { kind: 'local' as const, deviceId: 'a', hostName: 'a' }, autoTrigger: false, joinedAt: 1, addedBy: 'alice' }
  rooms.list = [group, thread, room('hidden', { members }), room('dissolved', { members, dissolvedAt: 2 }),
    room('bot', { members: [human('alice'), bot] })]
  conversations.changed({ hidden: { 'room:hidden': 5 } })
  store.s.messages = [dm('bob', 4)]
  await conversations.open('bob')
  assert.equal(store.s.peer, 'bob')
  assert.deepEqual(conversations.sharedRooms(store.s.peer), [thread, group])
  await conversations.open(conversations.sharedRooms(store.s.peer)[0]!)
  assert.equal(rooms.activeRoomId, thread.id)
  assert.equal(store.s.peer, '')
  store.s.query = 'Bob'
  const rows = conversations.filtered(conversations.active())
  assert.deepEqual(rows.map(row => [row.key, conversationSource(row)]),
    [['room:group', '群'], ['dm:bob', '私聊'], ['room:review', '线程']])
  assert.equal(conversationPreview(rows[2]!, store.s.query), 'bob')
})

test('failed-send retries preserve delivery and read status, and use chat.retry with the original ID', async () => {
  const calls: unknown[] = []
  let finish!: () => void
  const store = desk((name, input) => new Promise<void>(resolve => {
    calls.push({ name, input })
    finish = resolve
  }))
  const failed = dm('bob', 4, { from: 'alice', to: 'bob', sendState: 'failed' })
  assert.deepEqual(outgoingDelivery(failed), { text: '未落库', retry: '重试' })
  assert.deepEqual(outgoingDelivery({ ...failed, sendState: 'sent', peerRead: true }), { text: '已读' })
  const retry = store.chat.retryMessage(failed.id)
  await store.chat.retryMessage(failed.id)
  assert.deepEqual(calls, [{ name: 'chat.retry', input: { id: failed.id } }])
  finish()
  await retry
  assert.equal(store.chat.retrying(failed.id), false)
})

test('navigation exposes four primary destinations and moves review underneath settings', () => {
  const store = desk()
  assert.deepEqual(primaryTabs.map(t => t.label), ['消息', '通讯录', '知识库', '设置'])
  assert.deepEqual(availableTabs(false).map(t => t.label), ['消息', '通讯录', '设置'])
  assert.equal(nextPrimaryTab('contacts', 1, false), 'settings')
  assert.equal(nextPrimaryTab('settings', -1, false), 'contacts')
  for (const { value } of primaryTabs) {
    store.ui.reviewing = true
    store.ui.menu = 'new-conversation'
    store.session.choose(value)
    assert.equal(store.s.tab, value)
    assert.equal(store.ui.reviewing, false)
    assert.equal(store.ui.menu, '')
  }
})

test('inbox requires owned history or a draft, drops dissolved/hidden rooms and filters cards without reading history', () => {
  const store = desk(), list = store.conversations
  store.s.peers = ['unused', 'bob']
  store.s.messages = [dm('bob', 4, { type: 'card', card }), dm('bob', 5), dm('hidden', 8), dm('unrelated', 12, { to: 'other' }),
    dm('system-only', 3, { type: 'system', from: 'system', systemText: '待审批' })]
  store.chat.type('draft', '未发送')
  store.chat.type('blank', ' ')
  store.s.cards[store.key('card-draft')] = card
  store.s.cards[JSON.stringify(['other', 'foreign-draft'])] = card
  store.s.work.handledDrafts = [{ id: 'result', owner: 'alice', to: 'reviewed', card, version: 1,
    handled: { at: 2 }, at: 1, agent: 'codex', request: '', terminalId: '' }]
  store.rooms.list = [room('group'), room('pending', { hasPendingCard: true }), room('cached'), room('thread', { roomType: 'thread' }),
    room('removed', { dissolvedAt: 8 }), room('quiet')]
  store.rooms.pages.set('cached', { messages: [ticket('cached')], hasMore: false, revision: 1 })
  assert.deepEqual(list.active(), [])
  list.changed({ hidden: { 'dm:hidden': 4, 'room:quiet': 3 } })
  const rows = list.active()
  assert.deepEqual(rows.map(row => row.name), ['bob', 'system-only', 'cached', 'group', 'pending', 'thread', 'card-draft', 'draft', 'reviewed'])
  assert.equal(rows.find(row => row.name === 'bob')?.pending, true)
  assert.equal(rows.reduce((total, row) => total + row.unread, 0), 6)
  list.filter = '卡片'
  assert.deepEqual(list.filtered(rows).map(row => row.name), ['bob', 'cached', 'pending', 'thread', 'card-draft', 'reviewed'])
  list.filter = '未读'
  store.s.query = 'PEND'
  assert.deepEqual(list.filtered(rows).map(row => row.name), ['pending'])
})

test('hide is immediate, undo restores history, and the directory reopens hidden peers and rooms', async () => {
  const hidden: Record<string, number> = {}, calls: string[] = []
  const store = desk(async (name, input) => {
    if (!name.startsWith('conversations.')) return new Promise(() => {})
    calls.push(name + ' ' + input.key)
    if (name === 'conversations.hide') hidden[input.key] = 6
    if (name === 'conversations.unhide') delete hidden[input.key]
    return { hidden: { ...hidden } }
  })
  const list = store.conversations
  store.s.messages = [dm('bob', 3)]
  list.changed({ hidden: {} })
  const hiding = list.hide('dm:bob')
  assert.deepEqual(list.active(), [])
  await hiding
  assert.ok(store.s.toast?.undo)
  store.s.toast!.undo!()
  await Promise.resolve()
  assert.equal(list.active()[0]?.name, 'bob')
  list.changed({ hidden: { 'dm:bob': 6 } })
  await list.open('bob')
  assert.equal(store.s.peer, 'bob')
  const target = room('fixed')
  list.changed({ hidden: { 'room:fixed': 7 } })
  await list.open(target)
  assert.equal(store.rooms.activeRoomId, 'fixed')
  assert.equal(store.s.messages.length, 1)
  assert.deepEqual(calls, ['conversations.hide dm:bob', 'conversations.unhide dm:bob', 'conversations.unhide dm:bob', 'conversations.unhide room:fixed'])
})

test('failed hiding rolls back and an obsolete unhide cannot open a conversation on a different account', async () => {
  let resolve!: (value: unknown) => void
  const store = desk(async name => {
    if (name === 'conversations.hide') throw Error('offline')
    if (name === 'conversations.hidden') return { hidden: {} }
    return new Promise(done => { resolve = done })
  })
  const list = store.conversations
  store.s.messages = [dm('bob', 3)]
  await list.load()
  await list.hide('dm:bob')
  assert.equal(store.s.toast?.tone, 'error')
  assert.equal(list.active().length, 1)
  list.changed({ hidden: { 'dm:bob': 5 } })
  const opening = list.open('bob')
  list.reset()
  resolve({ hidden: {} })
  await opening
  assert.equal(store.s.peer, '')
  assert.equal(list.ready, false)
})

test('a slow initial hidden snapshot cannot overwrite a newer worker event', async () => {
  let deliver!: (v: unknown) => void
  const list = desk(() => new Promise(resolve => { deliver = resolve })).conversations
  const loading = list.load()
  list.changed({ hidden: { 'room:private': 9 } })
  deliver({ hidden: {} })
  await loading
  assert.deepEqual(list.hidden, { 'room:private': 9 })
})

test('create menu opens the recipient editor or group form and supports the single human route', async () => {
  const calls: string[] = []
  const store = desk(async name => { calls.push(name); return new Promise(resolve => name === 'card.send' && resolve({ ok: true })) })
  store.s.hasToken = store.rooms.enabled = true
  store.s.peers = ['bob']
  const actions = createActions(store)
  assert.deepEqual(actions.map(a => a.label), ['发卡片（1 人或多人）', '新建固定群'])
  actions[1]!.run()
  assert.ok(store.rooms.group)
  store.rooms.close()
  actions[0]!.run()
  const editor = store.s.editor!, form = editor.room!
  form.people.selected = store.rooms.directory()
  editor.card = card
  form.assignees = ['user:bob']
  await store.rooms.sendCard()
  assert.equal(store.s.peer, 'bob')
  assert.ok(calls.includes('card.send'))
  assert.equal(calls.includes('rooms.create'), false)
})

test('card menu follows assignee permissions and the personal mark changes only the pending color', () => {
  const store = desk(), r = room('group'), message = ticket(r.id)
  const menu = () => roomCardMenu(store, r, message).map(action => action.label)
  assert.deepEqual(menu(), ['回复/贴结果', '归档到 Hindsight', '结单'])
  assert.equal(roomCardTone(r, message, 'alice'), 'pending')
  message.cardState.myHandled = { at: 3 }
  assert.equal(roomCardTone(r, message, 'alice'), 'open')
  message.card.assignees = ['user:bob']
  assert.deepEqual(menu(), ['回复/贴结果', '归档到 Hindsight'])
  message.cardState.statuses = [{ participantId: 'user:bob', state: 'failed', at: 3, cardId: message.id, by: 'bob' }]
  assert.equal(roomCardTone(r, message, 'alice'), 'failed')
  message.cardState.close.status = 'closed'
  r.createdBy = 'alice'
  assert.equal(roomCardTone(r, message, 'alice'), 'closed')
  assert.deepEqual(menu(), ['回复/贴结果', '归档到 Hindsight', '重开'])
  store.s.capabilities = {
    dm: true, cards: true, attachments: true, rooms: true, botTriggers: true, knowledge: false,
    archives: false, hiddenConversations: true, selfCopy: true, selfCopySplit: false, inviteRegister: true
  }
  assert.deepEqual(menu(), ['回复/贴结果', '重开'])
  assert.equal(showPersonalHandled(message, 'alice'), true)
  store.s.capabilities = { ...store.s.capabilities, knowledge: true, archives: true }
  r.dissolvedAt = 6
  assert.deepEqual(menu(), ['归档到 Hindsight'])
})

test('common network and authorization failures have separate friendly summaries', () => {
  for (const [raw, expected] of [['HTTP 401 Unauthorized', '登录已过期，请到设置更新凭证'],
    ['HTTP 403 Forbidden', '当前账号没有访问权限'], ['fetch failed: ECONNRESET', '网络未连接，请稍后重试'],
    ['ERR_UNEXPECTED', '更新失败']]) assert.equal(friendlyError(raw!, '更新失败'), expected)
})

test('one human with an attachment stays in DM and a card retry preserves the already delivered file', async () => {
  const sent: string[] = []
  const store = desk(async (name, input) => {
    if (name === 'attachment.stage') return { ok: true }
    if (name === 'message.send' || name === 'card.send') {
      sent.push(name)
      assert.equal(input.to, 'bob')
      if (name === 'message.send') assert.equal(input.files[0].name, 'review.txt')
      if (name === 'card.send' && sent.length === 2) throw Error('offline')
      return { ok: true }
    }
    if (name === 'rooms.create') throw Error('unexpected room for a single colleague')
    return {}
  })
  store.s.peers = ['bob']
  store.rooms.startCard()
  const editor = store.s.editor!, form = editor.room!
  form.people.selected = store.rooms.directory()
  editor.card = card
  const key = store.rooms.fileKey(form)
  await store.chat.attachments.add(key, [new File(['check'], 'review.txt')])
  await store.rooms.sendCard()
  assert.equal(store.s.editor?.error, 'offline')
  assert.equal(store.chat.attachments.selection(key), undefined)
  await store.rooms.sendCard()
  assert.deepEqual(sent, ['message.send', 'card.send', 'card.send'])
  assert.equal(store.s.peer, 'bob')
})

const indexBot = { name: 'Index', agent: 'codex', host: { kind: 'remote' as const, environment: 'docs' }, projects: [], self: false }

test('bot directory details track the selected host and only the settings action changes the tab', () => {
  const store = desk(), local = { ...indexBot, host: { kind: 'local' as const } }
  store.s.ws = 'connected'
  store.s.tree = { bots: [indexBot, local], unowned: [], unreachable: [], at: 1 }
  store.session.choose('contacts')
  store.conversations.showBot(indexBot)
  const contact = store.conversations.botContact!
  assert.equal(store.s.tab, 'contacts')
  assert.equal(contact.bot, indexBot)
  assert.equal(contact.online, true)
  store.s.tree.unreachable.push('docs')
  assert.equal(contact.online, false)
  store.s.tree.bots = [local]
  assert.equal(contact.bot, indexBot)
  assert.equal(contact.online, false)
  contact.settings()
  assert.equal(store.s.tab, 'settings')
  assert.equal(store.conversations.botContact, null)
})

test('bot shortcuts seed both forms and preserve a separate existing card draft and its recipients', () => {
  const store = desk()
  store.rooms.enabled = true
  store.rooms.startCard()
  store.review.updateEditor({ card })
  store.rooms.keepCard(true)
  store.session.choose('contacts')
  store.conversations.showBot(indexBot)
  const contact = store.conversations.botContact!
  contact.startCard()
  assert.equal(store.s.editor!.card.title, '')
  assert.deepEqual(store.s.editor!.room!.people.selected.map(p => p.bot), [{ botName: 'Index', agent: 'codex', host: indexBot.host }])
  store.review.updateEditor({ card: { ...card, title: 'Bot 草稿' } })
  store.rooms.keepCard(true)
  contact.newGroup()
  assert.deepEqual(store.rooms.group!.selected.map(p => p.bot?.botName), ['Index'])
  store.rooms.close()
  contact.startCard()
  assert.equal(store.s.editor!.card.title, 'Bot 草稿')
  assert.equal(store.s.editor!.room!.people.selected.length, 1)
  store.rooms.keepCard(false)
  store.rooms.startCard()
  assert.equal(store.s.editor!.card.title, card.title)
  assert.deepEqual(store.s.editor!.room!.people.selected, [])
})

test('opening a joined group from a bot detail explicitly unhides it before entering chat', async () => {
  const keys: string[] = []
  const store = desk(async (name, input) => {
    if (name !== 'conversations.unhide') return new Promise(() => {})
    keys.push(input.key)
    return { hidden: {} }
  })
  const joined = room('docs', { members: [{ kind: 'bot', id: 'b', owner: 'alice', botName: indexBot.name,
    agent: indexBot.agent, host: indexBot.host, autoTrigger: true, addedBy: 'alice', joinedAt: 1 }] })
  store.rooms.list = [joined, { ...joined, id: 'dissolved', dissolvedAt: 1 }, { ...joined, id: 'thread', roomType: 'thread' }]
  store.conversations.changed({ hidden: {} })
  store.session.choose('contacts')
  store.conversations.showBot(indexBot)
  const contact = store.conversations.botContact!
  assert.deepEqual(contact.groups.map(r => r.id), ['docs'])
  await store.conversations.open(contact.groups[0]!, contact)
  assert.deepEqual(keys, ['room:docs'])
  assert.equal(store.s.tab, 'chat')
  assert.equal(store.rooms.activeRoomId, joined.id)
})

test('manual DM replies handle the exact incoming card only after confirmed delivery, including outbox retry', async () => {
  const receipts: string[] = []
  let fail = false
  const store = desk(async (name, input) => {
    if (name === 'card.send') {
      if (fail) throw Error('断开连接')
      return { ok: true, memoryId: 're-1' }
    }
    if (name === 'card.markHandled' && input.handled) receipts.push(input.id)
    return {}
  })
  store.s.ws = 'connected'
  const source = dm('bob', 1, { type: 'card', card })
  store.s.messages = [source, dm('bob', 2, { type: 'card', card })]
  store.s.cards[store.key('bob')] = { ...card, title: '独立草稿' }
  store.review.replyTo(source)
  const editor = store.s.editor!
  assert.deepEqual(editor.card.tags, ['re:' + source.id])
  store.review.updateEditor({ card: { ...editor.card, content: '复核完成' } })
  await store.review.saveCard(false)
  store.review.replyTo(source)
  assert.equal(store.s.editor?.card.content, '复核完成')
  fail = true
  await store.review.saveCard(true)
  assert.match(store.s.editor?.error ?? '', /断开连接/)
  fail = false
  await store.review.saveCard(true)
  assert.equal(store.s.editor, null)
  assert.equal(store.s.cards[store.key('bob')]?.title, '独立草稿')
  const reply = dm('bob', 3, { id: 're-1', type: 'card', card: editor.card, from: 'alice', to: 'bob' })
  for (const sendState of ['sending', 'failed', 'sending'] as const) {
    store.session.onMessages([source, { ...reply, sendState }])
    assert.deepEqual(receipts, [])
  }
  store.session.onMessages([source, { ...reply, sendState: 'sent' }])
  store.session.onMessages([source, { ...reply, sendState: 'sent' }])
  assert.deepEqual(receipts, [source.id])
  store.review.replyTo(reply)
  assert.equal(store.s.editor, null)
})

test('personal card actions and pending colors distinguish the author from recipients, including old receipts', () => {
  const r = room('group'), m = ticket(r.id)
  m.from = 'alice'
  assert.equal(roomCardTone(r, m, 'alice'), 'open')
  assert.equal(showPersonalHandled(m, 'alice'), false)
  m.cardState.myHandled = { at: 10 }
  assert.equal(showPersonalHandled(m, 'alice'), true)
  delete m.cardState.myHandled
  m.from = 'bob'
  assert.equal(showPersonalHandled(m, 'alice'), true)
  assert.equal(roomCardTone(r, m, 'alice'), 'pending')
})

test('approving a Re draft handles its source and leaves another peer’s card alone', async () => {
  let handled = 0
  const store = desk(async name => {
    if (name === 'draft.approve') return { ok: true, memoryId: 'result' }
    if (name === 'card.markHandled') handled++
    if (name === 'work.list') return { tasks: [], drafts: [] }
    return {}
  })
  const source = dm('bob', 1, { type: 'card', card })
  const result = { ...card, tags: ['agent-result', 're:' + source.id] }
  for (const to of ['chen', 'bob']) {
    store.s.messages = [source, dm(to, 2, { id: 'result', type: 'card', from: 'alice', to, sendState: 'sent', card: result })]
    await store.review.approveDraft({ id: 'draft', version: 1, card: result, to })
    assert.equal(handled, to === 'bob' ? 1 : 0)
  }
})

test('directory sections expand independently and keep their fold state when switching tabs', () => {
  const store = desk(), directory = store.conversations
  const sections = ['groups', 'bots', 'peers'] as const
  const expanded = () => sections.map(group => directory.contactGroupOpen(group, 2))
  assert.deepEqual(expanded(), [true, true, true])
  directory.toggleContactGroup('bots', 2)
  directory.toggleContactGroup('peers', 2)
  assert.deepEqual(expanded(), [true, false, false])
  store.session.choose('chat')
  store.session.choose('contacts')
  assert.deepEqual(expanded(), [true, false, false])
  directory.toggleContactGroup('bots', 2)
  assert.deepEqual(expanded(), [true, true, false])
  directory.reset()
  assert.deepEqual(expanded(), [true, true, true])
})

test('search expands matching sections and discards temporary choices when the query changes', () => {
  const { conversations: directory } = desk()
  directory.toggleContactGroup('bots', 2)
  directory.toggleContactGroup('peers', 2)
  directory.searchContacts('  BOB  ')
  assert.equal(directory.contactSearch, 'bob')
  assert.equal(directory.contactGroupOpen('peers', 1), true)
  assert.equal(directory.contactGroupOpen('bots', 0), false)
  directory.toggleContactGroup('peers', 1)
  directory.toggleContactGroup('groups', 0)
  directory.searchContacts('bob')
  assert.equal(directory.contactGroupOpen('peers', 1), false)
  directory.searchContacts('index')
  assert.equal(directory.contactGroupOpen('bots', 1), true)
  directory.searchContacts(' ')
  assert.equal(directory.contactGroupOpen('groups', 1), true)
  assert.equal(directory.contactGroupOpen('bots', 2), false)
  assert.equal(directory.contactGroupOpen('peers', 2), false)
})

test('cold card filtering accepts current and legacy room projections', () => {
  const fixed = room('group')
  assert.equal(roomHasCards(fixed), false)
  assert.equal(roomHasCards({ ...fixed, hasCards: true }), true)
  assert.equal(roomHasCards({ ...fixed, openTodoCount: 1 }), true)
  assert.equal(roomHasCards({ ...fixed, lastMessageType: 'card' }), true)
  assert.equal(roomHasCards(fixed, true), true)
})

test('inbox search composes with the type filter and highlights literal text, including markup', () => {
  const store = desk()
  store.conversations.ready = true
  store.rooms.list = [room('cached', { name: '通知', preview: '新的状态', hasCards: true })]
  const latest = ticket('cached')
  latest.card.title = '历史卡片 [A]'
  store.rooms.pages.set('cached', { messages: [latest], revision: 1, hasMore: false })
  store.s.messages = [dm('bob', 2, { text: '历史卡片 [A] 最新通知' })]
  store.s.query = '[a]'
  const filtered = () => store.conversations.filtered(store.conversations.active()).map(item => item.key)
  assert.deepEqual(filtered(), ['dm:bob', 'room:cached'])
  store.conversations.type = 'group'
  assert.deepEqual(filtered(), ['room:cached'])
  assert.deepEqual(highlightedParts('<b>[A]</b>', '[a]'), [
    { text: '<b>', match: false }, { text: '[A]', match: true }, { text: '</b>', match: false }
  ])
  assert.equal(nextPrimaryTab('chat', -1), 'settings')
  assert.equal(nextPrimaryTab('settings', 1), 'chat')
})

test('hidden DM, group and thread restore without navigating', async () => {
  const hidden = { 'dm:bob': 1, 'room:fixed': 2, 'room:thread': 3 }
  const payload = { ...hidden } as Record<string, number>
  const calls: string[] = []
  const store = desk(async (name, input) => {
    if (name === 'conversations.unhide') {
      calls.push(input.key)
      delete payload[input.key]
      return { hidden: { ...payload } }
    }
    return {}
  })
  store.rooms.list = [room('fixed'), room('thread', { roomType: 'thread' })]
  store.conversations.changed({ hidden })
  assert.deepEqual(store.conversations.hiddenRows().map(item => item.type), ['卡片线程', '固定群', '私聊'])
  for (const key of Object.keys(hidden)) await store.conversations.restoreHidden(key)
  assert.deepEqual(calls, Object.keys(hidden))
  assert.equal(store.conversations.hiddenRows().length, 0)
  assert.equal(store.s.peer, '')
  assert.equal(store.rooms.activeRoomId, '')
})

test('failed manual reply receipts retry until acknowledged, and undo wins over an in-flight mark', async () => {
  const writes: boolean[] = []
  let resolveReceipt!: () => void
  let rejectReceipt!: (error: Error) => void
  const store = desk(async (name, input) => {
    if (name === 'card.send') return { memoryId: 'outgoing' }
    if (name === 'card.markHandled') {
      writes.push(input.handled)
      if (input.handled) return new Promise<void>((resolve, reject) => { resolveReceipt = resolve; rejectReceipt = reject })
    }
    return {}
  })
  store.s.ws = 'connected'
  const source = dm('bob', 5, { type: 'card', card })
  store.review.replyTo(source)
  store.review.updateEditor({ card: { ...store.s.editor!.card, content: '答案' } })
  await store.review.saveCard(true)
  const delivered = dm('bob', 6, { id: 'outgoing', from: 'alice', to: 'bob', type: 'card', sendState: 'sent',
    card: { ...card, tags: ['re:' + source.id] } })
  store.session.onMessages([source, delivered])
  store.review.confirmReplies()
  assert.deepEqual(writes, [true])
  rejectReceipt(Error('IPC unavailable'))
  await new Promise(resolve => setTimeout(resolve, 0))
  store.review.confirmReplies()
  assert.deepEqual(writes, [true, true])
  const undo = store.review.markHandled(source.id, false)
  assert.deepEqual(writes, [true, true])
  resolveReceipt()
  await undo
  store.review.confirmReplies()
  assert.deepEqual(writes, [true, true, false])
})

test('a cold fixed group keeps the projected latest card title after plain text and older cached cards', () => {
  const store = desk(), fixed = room('fixed', {
    name: '项目群', preview: '周一晨会已完成', lastCardTitle: '开工验收卡', hasCards: true
  })
  store.rooms.list = [fixed]
  store.conversations.ready = true
  store.s.query = '开工验收卡'
  const matches = () => store.conversations.filtered(store.conversations.active()).map(item => [item.key, item.cardTitle])
  assert.deepEqual(matches(), [['room:fixed', '开工验收卡']])
  const older = ticket(fixed.id)
  older.card.title = '旧卡'
  store.rooms.pages.set(fixed.id, { messages: [older], hasMore: false, revision: 1 })
  assert.deepEqual(matches(), [['room:fixed', '开工验收卡']])
})
