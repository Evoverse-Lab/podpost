import { assert, test } from 'orca/testing'
import type { BotMember, Room, RoomMessage, RoomMessagePage } from '../protocol'
import { attributeValue } from './dom'
import { mentionMatcher, messageLinkParts } from './views/message'
import { roomAuthor } from './views/rooms'
import { DeskState } from './state/core'
import { botChoice, botOnline, editText, mayChangeClose, mentionsOf, type MentionDraft } from './state/participants'

const bot: BotMember = {
  kind: 'bot', id: 'bot:me:remote:ci:build', botName: 'build', owner: 'me', host: { kind: 'remote', environment: 'ci' },
  agent: 'codex', autoTrigger: true, addedBy: 'me', joinedAt: 1
}
function room(id: string): Room {
  return { id, name: id, roomType: 'group', createdBy: 'creator', createdAt: 1, updatedAt: 1, revision: 1, lastSeq: 0,
    lastMessageAt: 0, preview: '', myReadSeq: 0, unreadCount: 0, hasUnreadMention: false, hasPendingCard: false,
    members: ['creator', 'me', 'peer'].map(username => ({
      kind: 'human' as const, id: 'user:' + username, username, addedBy: 'creator', joinedAt: 1, role: username === 'creator' ? 'creator' as const : 'member' as const
    })) }
}
function card(roomId: string, seq: number): Extract<RoomMessage, { type: 'card' }> {
  return { id: 'card' + seq, seq, roomId, type: 'card', senderKind: 'human', triggerDepth: 0, at: seq, from: 'peer',
    card: { title: '卡片', content: '', tags: [], assignees: [bot.id] }, cardState: { close: { status: 'open' }, statuses: [] } }
}
function desk(request: (name: string, input: any) => Promise<unknown>) {
  const core = new DeskState({ request, on: () => ({ dispose() {} }) }, () => {})
  core.s.username = 'me'
  core.rooms.enabled = true
  return core
}

test('room transitions distinguish creator, assignee owner, sender, ex-member and dissolved history', () => {
  const r = room('group'), m = card(r.id, 1)
  r.members.push(bot)
  assert.equal(mayChangeClose(r, m, 'me'), true)
  assert.equal(mayChangeClose(r, m, 'peer'), true)
  assert.equal(mayChangeClose(r, m, 'creator'), false)
  m.cardState.close = { status: 'closed', closedBy: 'me', closedAt: 1 }
  assert.equal(mayChangeClose(r, m, 'creator'), true)
  m.card.assignees = 'all'
  assert.equal(mayChangeClose(r, m, 'outsider'), false)
  r.dissolvedAt = 2
  assert.equal(mayChangeClose(r, m, 'me'), false)
})

test('mention ranges survive prefix edits and forget a removed Bot despite a matching visible name', () => {
  const target = { kind: 'bot' as const, id: 'build-one', owner: 'me', botName: 'build' }
  const draft: MentionDraft = { text: '@build @build ', tokens: [{ start: 0, end: 6, mention: target },
    { start: 7, end: 13, mention: { ...target, id: 'build-two', owner: 'peer' } }] }
  editText(draft, '请 @build @build ', 2)
  assert.deepEqual(mentionsOf(draft).map(m => m.kind === 'bot' && m.id), ['build-one', 'build-two'])
  editText(draft, '请 @uild @build ', 3)
  editText(draft, '请 @build @build ', 4)
  assert.deepEqual(mentionsOf(draft).map(m => m.kind === 'bot' && m.id), ['build-two'])
})

test('Bot host keys escape owner, environment and Bot name independently', () => {
  const node = { name: "bot!'()", agent: 'codex', host: { kind: 'remote' as const, environment: 'ci:组' }, self: false, projects: [] }
  const choice = botChoice(node, 'a:b')
  assert.equal(choice.target.id, 'bot:a%3Ab:remote:ci%3A%E7%BB%84:bot%21%27%28%29')
  assert.equal(botOnline({ ...bot, botName: node.name, host: node.host }, { online: { me: { devices: 1, bots: ['remote:ci%3A%E7%BB%84:bot%21%27%28%29'] } } }), true)
  assert.equal(botOnline(bot, { online: { peer: { devices: 1, bots: ['remote:ci:build'] } } }), false)
})

test('a failed room-list page preserves cached rooms; a complete sync evicts access, drafts and in-flight file previews', async () => {
  let fail = true
  const core = desk(async (name, input) => {
    if (name !== 'rooms.list') throw Error(name)
    if (!input.cursor) return { rooms: [room('new')], nextCursor: 'next' }
    if (fail) throw Error('不可用')
    return { rooms: [room('last')], nextCursor: null }
  })
  const rooms = core.rooms
  rooms.list = [room('private')]
  rooms.activeRoomId = 'private'
  rooms.draft('private').text = '私人草稿'
  rooms.startCard('private')
  await rooms.refresh()
  assert.deepEqual(rooms.list.map(r => r.id), ['private'])
  const pending = core.chat.attachments.add('room:private', [new File(['room file'], 'sample.txt')])
  fail = false
  await rooms.refresh()
  await pending
  assert.deepEqual(rooms.list.map(r => r.id), ['new', 'last'])
  assert.equal(core.s.editor, null)
  assert.equal(rooms.activeRoomId, '')
  assert.equal(rooms.draft('private').text, '')
  assert.equal(core.chat.attachments.selection('room:private'), undefined)
})

test('stale list responses cannot populate a different login or reset a newer room revision', async () => {
  let deliver: (page: unknown) => void = () => {}
  const core = desk(() => new Promise(resolve => { deliver = resolve }))
  const pending = core.rooms.refresh()
  core.rooms.reset()
  deliver({ rooms: [room('old')], nextCursor: null })
  await pending
  assert.equal(core.rooms.list.length, 0)
  core.rooms.enabled = true
  core.rooms.upsert({ ...room('visible'), revision: 7 })
  const update = core.rooms.refresh()
  deliver({ rooms: [room('visible')], nextCursor: null })
  await update
  assert.equal(core.rooms.list[0]?.revision, 7)
})

test('visible pages include a distant thread root, refresh older projections and read only when visible', async () => {
  const r = { ...room('thread'), roomType: 'thread' as const, rootCardId: 'card1', lastSeq: 7 }
  const all = Array.from({ length: 7 }, (_, i) => card(r.id, i + 1))
  const reads: number[] = []
  const core = desk(async (name, input) => {
    if (name === 'rooms.messages') {
      const forward = input.afterSeq !== undefined
      const matches = all.filter(m => forward ? m.seq > input.afterSeq : m.seq < (input.beforeSeq ?? Infinity))
      const messages = forward ? matches.slice(0, 2) : matches.slice(-2)
      return { messages: structuredClone(messages), hasMore: matches.length > 2 } satisfies RoomMessagePage
    }
    if (name === 'rooms.botTriggers') return { triggers: [], nextCursor: null }
    if (name === 'rooms.presence') return { online: {} }
    if (name === 'rooms.list') return { rooms: [r], nextCursor: null }
    if (name === 'rooms.markRead') { reads.push(input.upToSeq); return { myReadSeq: input.upToSeq } }
    return {}
  })
  core.rooms.list = [r]
  core.rooms.activeRoomId = r.id
  core.session.setVisible(false)
  await core.rooms.sync()
  assert.deepEqual(reads, [])
  assert.deepEqual(core.rooms.pages.get(r.id)?.messages.map(m => m.seq), [6, 7])
  assert.equal(core.rooms.pages.get(r.id)?.root?.id, r.rootCardId)
  await core.rooms.sync(true)
  assert.deepEqual(core.rooms.pages.get(r.id)?.messages.map(m => m.seq), [4, 5, 6, 7])
  all[3]!.cardState.close = { status: 'closed' }
  await core.rooms.sync()
  assert.equal(core.rooms.pages.get(r.id)?.messages[0]?.cardState?.close.status, 'closed')
  core.session.setVisible(true)
  assert.deepEqual(reads, [7])
})

test('trigger approval and expiry paginate independently and do not expose another owner', async () => {
  const r = room('group')
  const core = desk(async (name, input) => {
    if (name === 'rooms.messages') return { messages: [], hasMore: false }
    if (name === 'rooms.presence') return { online: {} }
    if (name === 'rooms.botTriggers') return {
      triggers: [{ roomId: r.id, owner: input.cursor ? 'me' : 'someone-else', id: input.status, status: input.status }],
      nextCursor: input.cursor ? null : 'mine'
    }
    throw Error(name)
  })
  core.rooms.list = [r]
  core.rooms.activeRoomId = r.id
  await core.rooms.sync()
  assert.deepEqual(core.rooms.triggers.map(t => [t.status, t.owner]), [['pending_approval', 'me'], ['expired', 'me']])
})

test('thread creation retries preserve IDs, selected recipients and card content after an ambiguous response', async () => {
  const calls: { roomId: string; rootCard: { id: string }; usernames: string[] }[] = []
  const core = desk(async (name, input) => {
    if (name === 'rooms.create') { calls.push(input); throw Error('连接超时') }
    return {}
  })
  core.s.peers = ['alpha', 'beta']
  core.rooms.startCard()
  const editor = core.s.editor!
  editor.room!.people.selected = core.rooms.directory()
  editor.card = { kind: 'todo', title: '标题', content: '正文', tags: [] }
  await core.rooms.sendCard()
  assert.match(core.s.editor!.error, /连接超时/)
  await core.rooms.sendCard()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], calls[1])
  assert.ok(calls[0]!.roomId && calls[0]!.rootCard.id)
  assert.deepEqual(calls[0]!.usernames, ['alpha', 'beta'])
})

test('editing a failed root card rebinds its attachment, while identical retries reuse the staged IDs', async () => {
  const staged: string[] = [], messages: string[] = [], roomIds: string[] = []
  const core = desk(async (name, input) => {
    if (name === 'attachment.stage') staged.push(input.id)
    if (name === 'rooms.create') {
      roomIds.push(input.roomId)
      messages.push(input.rootCard.id)
      assert.equal(input.rootCard.files[0].id, staged.at(-1))
      throw Error('回执丢失')
    }
    return {}
  })
  core.s.peers = ['alpha', 'beta']
  core.rooms.startCard()
  const editor = core.s.editor!, form = editor.room!
  form.people.selected = core.rooms.directory()
  editor.card = { title: '评审', content: '初稿', tags: [] }
  await core.chat.attachments.add(core.rooms.fileKey(form), [new File(['review'], 'review.txt')])
  await core.rooms.sendCard()
  await core.rooms.sendCard()
  core.review.updateEditor({ card: { ...editor.card, content: '修订稿' } })
  await core.rooms.sendCard()
  for (const ids of [roomIds, messages, staged]) {
    assert.equal(ids.length, 3)
    assert.equal(ids[0], ids[1])
    assert.notEqual(ids[1], ids[2])
  }
})

test('Podpost loads rooms on a server with the rooms capability', async () => {
  const calls: string[] = []
  const core = desk(async name => {
    calls.push(name)
    if (name === 'agent.info') return { backend: 'lite', host: 'dev-linux-a' }
    if (name === 'rooms.list') return { rooms: [] }
    if (name === 'rooms.botSettings') return { autoTrigger: true }
    throw Error(name)
  })
  core.rooms.reset()
  await core.rooms.initialize()
  assert.equal(core.rooms.enabled, true)
  assert.deepEqual(calls, ['agent.info', 'rooms.list', 'rooms.botSettings'])
})

test('a delayed message or presence response for the previous room cannot replace the active room', async () => {
  let deliver: (page: RoomMessagePage) => void = () => {}
  const core = desk(async (name, input) => {
    if (name === 'rooms.messages' && input.roomId === 'first') return new Promise<RoomMessagePage>(resolve => { deliver = resolve })
    if (name === 'rooms.messages') return { messages: [card(input.roomId, 1)], hasMore: false }
    if (name === 'rooms.presence') return { online: { [input.roomId]: { devices: 1, bots: [] } } }
    if (name === 'rooms.botTriggers') return { triggers: [], nextCursor: null }
    return {}
  })
  core.s.tab = 'kb'
  core.rooms.list = [room('first'), room('second')]
  core.rooms.activeRoomId = 'first'
  const first = core.rooms.sync()
  core.rooms.close(false)
  core.rooms.activeRoomId = 'second'
  await core.rooms.sync()
  deliver({ messages: [card('first', 5)], hasMore: false })
  await first
  assert.equal(core.rooms.pages.has('first'), false)
  assert.equal(core.rooms.pages.get('second')?.messages[0]?.roomId, 'second')
  assert.deepEqual(Object.keys(core.rooms.presence!.online), ['second'])
})

test('archive loads banks on demand, sends the confirmed bank ID once and leaves closed card state intact', async () => {
  const calls: { name: string; input: unknown }[] = []
  let confirm!: (result: { ok: true }) => void
  const store = desk(async (name, input) => {
    calls.push({ name, input })
    if (name === 'kb.banks') return { banks: [
      { id: 'unspecified', name: '旧知识库' }, { id: 'ro', name: '只读库', canWrite: false },
      { id: 'team', name: '团队文档', canWrite: true }
    ] }
    if (name === 'rooms.cardArchive') return new Promise(resolve => { confirm = resolve })
    throw Error(name)
  })
  const message = card('group', 1)
  message.cardState.close = { status: 'closed', closedBy: 'peer', closedAt: 1 }
  store.rooms.pages.set('group', { messages: [message], revision: 1, hasMore: false })
  const archives = store.rooms.archives
  await archives.open({ roomId: message.roomId, cardId: message.id })
  const form = archives.get({ roomId: 'group', cardId: message.id })!
  for (const id of ['ro', '']) {
    form.bank = id
    await archives.submit(form)
  }
  assert.deepEqual(calls.map(c => c.name), ['kb.banks'])
  form.bank = 'team'
  const sending = archives.submit(form)
  await archives.submit(form)
  assert.equal(form.phase, 'saving')
  assert.deepEqual(calls.slice(1), [{ name: 'rooms.cardArchive', input: { roomId: 'group', cardId: message.id, bank: 'team' } }])
  confirm({ ok: true })
  await sending
  assert.equal(form.phase, 'saved')
  assert.equal(form.feedback, '团队文档')
  assert.deepEqual(message.cardState.close, { status: 'closed', closedBy: 'peer', closedAt: 1 })
  await archives.open({ roomId: 'group', cardId: 'another-card' })
  assert.equal(calls.length, 2)
})

test('archive retains the selected target on worker failure, requires positive acknowledgement and can retry', async () => {
  let attempt = 0
  const core = desk(async name => {
    if (name === 'kb.banks') return { banks: [{ id: 'project', name: '项目', canWrite: true }] }
    if (name !== 'rooms.cardArchive') throw Error(name)
    attempt++
    if (attempt === 1) throw Error('知识库暂不可用')
    return attempt === 2 ? null : { ok: true }
  })
  const archives = core.rooms.archives
  await archives.open({ roomId: 'room', cardId: 'card' })
  const form = archives.get({ roomId: 'room', cardId: 'card' })!
  form.bank = 'project'
  await archives.submit(form)
  assert.equal(form.phase, 'error')
  assert.match(form.feedback, /知识库暂不可用/)
  assert.equal(form.bank, 'project')
  await archives.submit(form)
  assert.match(form.feedback, /未收到归档确认/)
  await archives.submit(form)
  assert.equal(form.phase, 'saved')
  assert.equal(attempt, 3)
})

test('archive targets include banks without explicit write permissions after a successful reload', async () => {
  let load = 0
  const core = desk(async name => {
    if (name !== 'kb.banks') throw Error(name)
    if (++load === 1) throw Error('载入失败')
    if (load === 2) return { banks: [{ id: 'old', name: '旧库' }] }
    return { banks: [] }
  })
  await core.rooms.archives.open({ roomId: 'group', cardId: 'card' })
  assert.equal(core.s.kbBanksError, '载入失败')
  await core.kb.kbLoadBanks()
  assert.equal(core.kb.missingWritePermissions, true)
  assert.deepEqual(core.kb.writableBanks.map(bank => bank.id), ['old'])
  await core.kb.kbLoadBanks()
  assert.equal(core.kb.missingWritePermissions, false)
  assert.equal(core.kb.writableBanks.length, 0)
  await core.rooms.archives.open({ roomId: 'group', cardId: 'another' })
  assert.equal(load, 3)
})

test('obsolete permission and archive responses cannot recreate a cleared account or room', async () => {
  let deliver!: (data: unknown) => void
  const core = desk(async () => new Promise(resolve => { deliver = resolve }))
  const archives = core.rooms.archives
  const loading = archives.open({ roomId: 'room', cardId: 'card' })
  core.kb.invalidateBanks()
  archives.clear()
  deliver({ banks: [{ id: 'old', name: '旧账号的库', canWrite: true }] })
  await loading
  assert.equal(core.kb.writableBanks.length, 0)
  assert.equal(core.kb.banksLoaded, false)
  const fresh = archives.open({ roomId: 'room', cardId: 'card' })
  deliver({ banks: [{ id: 'new', name: '新账号的库', canWrite: true }] })
  await fresh
  const form = archives.get({ roomId: 'room', cardId: 'card' })!
  form.bank = 'new'
  const saving = archives.submit(form)
  archives.clear('room')
  deliver({ ok: true })
  await saving
  assert.equal(archives.get({ roomId: 'room', cardId: 'card' }), undefined)
})

test('synchronous Worker not_found invalidations evict a lost room without recursively requesting messages', async () => {
  const r = room('removed')
  let reads = 0
  const core = desk(async name => {
    if (name === 'rooms.messages') {
      if (++reads === 1) core.rooms.changed(r.id)
      throw Error('not_found: room')
    }
    if (name === 'rooms.presence') return { online: {} }
    if (name === 'rooms.botTriggers') return { triggers: [], nextCursor: null }
    if (name === 'rooms.list') return { rooms: [], nextCursor: null }
    throw Error(name)
  })
  core.rooms.list = [r]
  core.rooms.activeRoomId = r.id
  await core.rooms.sync()
  assert.equal(reads, 1)
  assert.equal(core.rooms.activeRoomId, '')
})

test('room text and card replies acknowledge the addressed incoming card only after a successful send', async () => {
  const r = room('group'), source = card(r.id, 1)
  let failSend = true, failReceipt = false
  const requests: { name: string; input: any }[] = []
  const store = desk(async (name, input) => {
    requests.push({ name, input })
    if (name === 'rooms.send' || name === 'rooms.sendCard') {
      if (failSend) throw Error('离线')
      return { message: { id: input.id } }
    }
    if (name === 'rooms.cardMarkHandled') {
      if (failReceipt) throw Error('回执失败')
      source.cardState.myHandled = { at: 5 }
      return { message: source }
    }
    if (name === 'rooms.list') return { rooms: [r], nextCursor: null }
    if (name === 'rooms.messages') return { messages: [source], hasMore: false }
    if (name === 'rooms.botTriggers') return { triggers: [], nextCursor: null }
    return {}
  })
  const rooms = store.rooms
  rooms.activeRoomId = r.id
  rooms.list = [r]
  rooms.pages.set(r.id, { messages: [], root: source, revision: 1, hasMore: true })
  const reply = () => Object.assign(rooms.draft(r.id), { text: '结果', replyTo: source.id })
  const receipts = () => requests.filter(call => call.name === 'rooms.cardMarkHandled')
  reply()
  await rooms.sendText()
  assert.equal(receipts().length, 0)
  failSend = false
  await rooms.sendText()
  assert.deepEqual(receipts()[0]?.input, { roomId: r.id, cardId: source.id, handled: true })
  reply()
  await rooms.sendText()
  assert.equal(receipts().length, 1)
  delete source.cardState.myHandled
  reply()
  rooms.startCard(r.id)
  assert.equal(store.s.editor?.card.title, 'Re: ' + source.card.title)
  store.review.updateEditor({ card: { ...store.s.editor!.card, content: '测试结果' } })
  failReceipt = true
  await rooms.sendCard()
  assert.equal(receipts().length, 2)
  assert.equal(requests.find(c => c.name === 'rooms.sendCard')?.input.replyTo, source.id)
  assert.equal(store.s.editor, null)
  assert.match(store.s.toast?.text ?? '', /回复已发送/)
  assert.equal(rooms.draft(r.id).replyTo, undefined)
  source.from = store.s.username
  reply()
  await rooms.sendText()
  assert.equal(receipts().length, 2)
})

test('ARIA boolean attributes serialize as strings while DOM boolean attributes keep presence semantics', () => {
  assert.equal(attributeValue('aria-selected', true), 'true')
  assert.equal(attributeValue('aria-selected', false), 'false')
  assert.equal(attributeValue('checked', true), '')
  assert.equal(attributeValue('disabled', false), undefined)
})

test('room plaintext links preserve punctuation and expose only HTTP(S) targets', () => {
  const text = '文档 (https://podpost.example.com/path_(detail))，另见 javascript:alert(1) 和 http://podpost.example.com/.'
  const parts = messageLinkParts(text)
  assert.deepEqual(parts.flatMap(part => part.url ? [part.url] : []), [
    'https://podpost.example.com/path_(detail)', 'http://podpost.example.com/'
  ])
  assert.equal(parts.map(part => part.text).join(''), text)
})

test('room links stop at full-width punctuation and keep balanced ASCII parentheses', () => {
  const url = 'https://podpost.example.com/guide?q=1'
  for (const boundary of '）】》」』〕〉（【《「『，。；：！？、”’') {
    const text = '请看（' + url + boundary + '后面的内容'
    const parts = messageLinkParts(text)
    assert.deepEqual(parts.filter(part => part.url), [{ text: url, url }], boundary)
    assert.equal(parts.map(part => part.text).join(''), text)
  }
  const balanced = 'https://podpost.example.com/Foo_(bar)'
  assert.deepEqual(messageLinkParts('（' + balanced + '）').filter(part => part.url), [{ text: balanced, url: balanced }])
})

test('Bot attribution uses the sender ID and keeps ambiguous or removed Bots generic', () => {
  const r = room('group')
  r.members.push(bot, { ...bot, id: 'another', botName: 'research', agent: 'kimi' })
  const message: RoomMessage = { id: 'reply', roomId: r.id, seq: 1, type: 'text', text: '结果',
    senderKind: 'bot', senderBotId: bot.id, from: bot.owner, triggerDepth: 1, at: 1 }
  assert.deepEqual(roomAuthor(r, message), { kind: 'bot', name: 'build', owner: 'me', agent: 'codex' })
  assert.deepEqual(roomAuthor(r, { ...message, senderBotId: '', origin: { botName: 'research', host: 'ci', agent: '' } }),
    { kind: 'bot', name: 'research', owner: 'me', agent: 'kimi' })
  assert.deepEqual(roomAuthor(r, { ...message, senderBotId: 'removed' }),
    { kind: 'bot', name: 'Bot', owner: 'me', agent: undefined })
})

test('display mentions match known names without consuming suffixes or email usernames', () => {
  const matcher = mentionMatcher(['bob', 'bob.ops', '项目 Bot (QA)', '全员'])!
  const text = '请@bob.ops，@bob。 @bob_new qa@bob.example.com @项目 Bot (QA) @全员'
  assert.deepEqual([...text.matchAll(matcher)].map(match => match[0]),
    ['@bob.ops', '@bob', '@项目 Bot (QA)', '@全员'])
})
