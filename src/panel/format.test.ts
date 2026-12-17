// Pure rules behind the HTML panel's lists, threads and knowledge-base labels.
import { assert, test } from 'orca/testing'
import type { ChatMessage, ReviewDraft, SharedCard } from '../protocol'
import {
  agentStateInfo,
  assignSourceCard,
  defaultAssignNote,
  cardFromPrompt,
  cardSummary,
  dayKey,
  dayLabel,
  hueOf,
  initialOf,
  messagePreview,
  needsHeader,
  needsTimeSeparator,
  orderPeers,
  parseTags,
  relativeTime,
  taskStateLabel,
  threadPage,
  threadSummary,
  threadTimeline,
  unreadTotal,
  visibleTags
} from './format'

const NOW = new Date(2026, 11, 9, 15, 0, 0).getTime()
const at = (year: number, month: number, day: number, hour = 9, minute = 0) =>
  new Date(year, month - 1, day, hour, minute, 0).getTime()

test('relativeTime reads like a chat list', () => {
  assert.equal(relativeTime(0, NOW), '')
  assert.equal(relativeTime(NOW - 30_000, NOW), '刚刚')
  assert.equal(relativeTime(NOW - 5 * 60_000, NOW), '5 分钟前')
  assert.equal(relativeTime(at(2026, 12, 9, 8, 30), NOW), '今天 08:30')
  assert.equal(relativeTime(at(2026, 12, 8, 21, 5), NOW), '昨天 21:05')
  assert.equal(relativeTime(at(2026, 12, 6, 9, 0), NOW), '周日 09:00')
  assert.equal(relativeTime(at(2026, 11, 29, 9, 0), NOW), '11月29日')
  assert.equal(relativeTime(at(2025, 12, 3, 9, 0), NOW), '2025年12月3日')
})

test('day separators and day keys follow the local calendar', () => {
  assert.equal(dayLabel(at(2026, 12, 9, 1), NOW), '今天')
  assert.equal(dayLabel(at(2026, 12, 8, 23), NOW), '昨天')
  assert.equal(dayLabel(at(2026, 12, 6, 12), NOW), '周日')
  assert.equal(dayLabel(at(2026, 11, 1, 12), NOW), '2026年11月1日')
  assert.equal(dayKey(at(2026, 12, 9, 1)), '2026-12-09')
  assert.equal(dayKey(at(2026, 1, 2, 1)), '2026-01-02')
})

const message = (over: Partial<ChatMessage> & { id: string }): ChatMessage => ({
  threadId: over.threadId ?? 'alice',
  from: over.from ?? 'alice',
  to: over.to ?? 'me',
  type: over.type ?? 'text',
  text: over.text,
  card: over.card,
  at: over.at ?? NOW - 60_000,
  read: over.read ?? true,
  ...over
})

test('messagePreview names cards and my own lines', () => {
  assert.equal(messagePreview(message({ id: 'a', text: '登录模块的上下文好了' }), 'me'), '登录模块的上下文好了')
  assert.equal(messagePreview(message({ id: 'b', from: 'me', to: 'alice', text: '  太好了  ' }), 'me'), '我：太好了')
  assert.equal(
    messagePreview(message({ id: 'c', type: 'card', card: { kind: 'todo', title: '发布清单', content: '', tags: [] } }), 'me'),
    '[代办] 发布清单'
  )
  assert.equal(
    messagePreview(message({ id: 'd', from: 'system', to: 'me', type: 'system', systemText: 'agent 已完成' }), 'me'),
    'agent 已完成'
  )
})

test('threadSummary keeps the newest message and unread counts per colleague', () => {
  const messages = [
    message({ id: '1', at: NOW - 3000, read: false }),
    message({ id: '2', at: NOW - 2000, from: 'me', to: 'alice', read: true }),
    message({ id: '3', at: NOW - 1000, read: false }),
    message({ id: '4', threadId: 'bob', from: 'bob', to: 'me', at: NOW - 500, read: true }),
    message({ id: '5', threadId: 'alice', from: 'system', to: 'me', type: 'system', systemText: 'x', at: NOW }),
    message({ id: '6', threadId: 'carol', from: 'x', to: 'y', at: NOW })
  ]
  const summary = threadSummary(messages, 'me')
  assert.equal(summary.last.get('alice')?.id, '3')
  assert.equal(summary.last.get('bob')?.id, '4')
  assert.equal(summary.unread.get('alice'), 2)
  assert.equal(summary.unread.get('bob'), undefined)
  assert.equal(summary.lastAt.get('alice'), NOW - 1000)
  assert.equal(summary.last.has('carol'), false)
})

test('orderPeers puts recent threads first, then everyone else by name', () => {
  const lastAt = new Map([
    ['alice', NOW],
    ['bob', NOW - 10_000]
  ])
  assert.deepEqual(orderPeers(['alice', 'bob'], ['carol', 'dave'], lastAt, ''), ['alice', 'bob', 'carol', 'dave'])
  assert.deepEqual(orderPeers(['alice'], ['carol', 'Bob'], lastAt, 'B'), ['Bob'])
  assert.deepEqual(orderPeers(['alice'], ['carol'], lastAt, '  zz '), [])
})

test('threadPage grows from the newest end and reports what is hidden', () => {
  const items = Array.from({ length: 25 }, (_, index) => index)
  assert.deepEqual(threadPage(items, 20), { page: items.slice(5), hidden: 5 })
  assert.deepEqual(threadPage(items, 100), { page: items, hidden: 0 })
  assert.deepEqual(threadPage(items, 0), { page: [24], hidden: 24 })
})

test('needsHeader breaks on sender, day and a five-minute pause', () => {
  const base = message({ id: '1', at: at(2026, 12, 9, 9, 0) })
  assert.equal(needsHeader(undefined, base), true)
  assert.equal(needsHeader(base, message({ id: '2', at: at(2026, 12, 9, 9, 1) })), false)
  assert.equal(needsHeader(base, message({ id: '3', at: at(2026, 12, 9, 9, 6) })), true)
  assert.equal(needsHeader(base, message({ id: '4', from: 'me', to: 'alice', at: at(2026, 12, 9, 9, 1) })), true)
  assert.equal(needsHeader(base, message({ id: '5', at: at(2026, 12, 10, 9, 0) })), true)
  assert.equal(needsHeader(base, message({ id: '6', at: base.at + 1, type: 'card' })), true)
  assert.equal(needsTimeSeparator(base.at, base.at + 300_000), false)
  assert.equal(needsTimeSeparator(base.at, base.at + 300_001), true)
  assert.equal(needsTimeSeparator(at(2026, 12, 9, 23, 59), at(2026, 12, 10, 0, 0)), true)
})

test('unreadTotal counts only incoming unread messages', () => {
  const messages = [
    message({ id: '1', read: false }),
    message({ id: '2', read: true }),
    message({ id: '3', from: 'me', to: 'alice', read: false }),
    message({ id: '4', type: 'system', from: 'system', read: false })
  ]
  assert.equal(unreadTotal(messages, 'me'), 1)
})

test('avatar fallbacks are seeded by the username', () => {
  assert.equal(initialOf('alice'), 'A')
  assert.equal(initialOf('张三'), '张')
  assert.equal(initialOf('  '), '?')
  assert.equal(hueOf('alice'), hueOf('alice'))
  assert.notEqual(hueOf('alice'), hueOf('bob'))
})

test('knowledge-base helpers hide the bank tag and parse filter text', () => {
  assert.deepEqual(visibleTags({ tags: ['kb:personal:me', 'a', 'b', 'c', 'd'] }), ['a', 'b', 'c'])
  assert.deepEqual(parseTags(' 甲, 乙，甲 ,, '), ['甲', '乙'])
})

test('card summaries collapse whitespace and truncate', () => {
  assert.equal(cardSummary({ kind: 'info', title: 't', content: ' a\n b ', tags: [] }), 'a b')
  const long = 'x'.repeat(200)
  assert.equal(cardSummary({ kind: 'info', title: 't', content: long, tags: [] }).length, 121)
  assert.equal(taskStateLabel('blocked'), '需要协助')
  assert.equal(taskStateLabel('custom'), 'custom')
})


test('agent states read the same in every list', () => {
  assert.deepEqual(agentStateInfo('working'), { label: '处理中', tone: 'working' })
  assert.deepEqual(agentStateInfo('blocked'), { label: '需要协助', tone: 'blocked' })
  assert.deepEqual(agentStateInfo('waiting'), { label: '等待输入', tone: 'blocked' })
  assert.deepEqual(agentStateInfo('done'), { label: '已结束', tone: 'done' })
  assert.deepEqual(agentStateInfo('idle'), { label: '空闲', tone: 'idle' })
  assert.deepEqual(agentStateInfo('mystery'), { label: 'mystery', tone: 'idle' })
})

test('a prompt becomes a todo card when no card is attached', () => {
  const card = cardFromPrompt('  重构投放面板\n第二行说明  ')
  assert.equal(card.kind, 'todo')
  assert.equal(card.title, '重构投放面板')
  assert.equal(card.content, '重构投放面板\n第二行说明')
  assert.deepEqual(card.tags, [])
  const long = '字'.repeat(80)
  assert.equal(cardFromPrompt(long).title.length, 60)
  assert.deepEqual(cardFromPrompt(''), { kind: 'todo', title: '任务', content: '', tags: [] })
})


const sharedCard = (kind: 'todo' | 'info'): SharedCard => ({ kind, title: '标题', content: '内容', tags: [] })
const lastText = (text: string): ChatMessage => ({ id: 'm', threadId: 'alice', from: 'alice', to: 'me', type: 'text', text, at: 1, read: false })

test('the default assign note follows the card kind', () => {
  const todo = defaultAssignNote({ card: sharedCard('todo'), peer: 'alice' })
  assert(todo.includes('按卡片内容处理这件代办'))
  assert(todo.includes('交回给 alice'))
  const info = defaultAssignNote({ card: sharedCard('info'), peer: 'alice' })
  assert(info.includes('整理要点并给出建议'))
})

test('without a card the default note wraps the colleague message', () => {
  const note = defaultAssignNote({ last: lastText('帮我整理召回结果'), peer: 'alice' })
  assert(note.includes('按卡片内容处理这件代办'))
  const card = assignSourceCard(undefined, lastText('帮我整理召回结果'))
  assert.equal(card?.kind, 'todo')
  assert.equal(card?.content, '帮我整理召回结果')
  // A card message keeps its own card and kind.
  const lastCard: ChatMessage = { ...lastText(''), type: 'card', card: sharedCard('info') }
  assert(assignSourceCard(undefined, lastCard)?.kind, 'info')
  assert(defaultAssignNote({ last: lastCard, peer: 'alice' }).includes('整理要点并给出建议'))
  // An attached card always wins over the thread.
  assert.equal(assignSourceCard(sharedCard('info'), lastText('x'))?.kind, 'info')
})

test('an empty conversation has no default note', () => {
  assert.equal(defaultAssignNote({ peer: 'alice' }), '')
  assert.equal(defaultAssignNote({ last: lastText('   '), peer: 'alice' }), '')
  assert.equal(assignSourceCard(undefined, lastText('')), undefined)
  assert.equal(assignSourceCard(undefined, undefined), undefined)
})

test('threadTimeline puts a handled draft at its own time, not under the newest message', () => {
  const first = message({ id: '1', at: at(2026, 12, 9, 9, 0) })
  const last = message({ id: '2', from: 'me', to: 'alice', at: at(2026, 12, 9, 11, 0) })
  const draft: ReviewDraft = {
    id: 'd1', version: 1, owner: 'me', to: 'alice', agent: 'demo-bot', request: 'r', terminalId: 't',
    at: at(2026, 12, 9, 10, 0), handled: { at: at(2026, 12, 9, 12, 0) },
    card: { kind: 'info', title: '结果', content: '内容', tags: [] }
  }
  const order = (entries: ReturnType<typeof threadTimeline>) => entries.map(entry => entry.message?.id ?? entry.draft?.id)
  assert.deepEqual(order(threadTimeline([first, last], [draft])), ['1', 'd1', '2'])
  assert.deepEqual(order(threadTimeline([first, last], [{ ...draft, at: last.at }])), ['1', '2', 'd1'])
  // Restoring the draft to the queue removes it from the thread without leaving a copy.
  assert.deepEqual(order(threadTimeline([first, last], [])), ['1', '2'])
  assert.deepEqual(order(threadTimeline([first, last])), ['1', '2'])
})
