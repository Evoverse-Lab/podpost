import { t } from './i18n'
// Pure view helpers for the Podpost HTML panel: no DOM, no host access, so the
// Node test runner can exercise every rule directly.
import type { ChatMessage, KbMemory, ReviewDraft, SharedCard } from '../protocol'
import type { AgentActivity } from '../agent-ui'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** Consecutive text messages within this window share one sender header. */
const GROUP_GAP = 5 * MINUTE

const pad = (value: number) => String(value).padStart(2, '0')

/** `14:05` in the person's own time zone. */
export function clock(at: number): string {
  const date = new Date(at)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

function startOfDay(at: number): number {
  const date = new Date(at)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/** Whole calendar days between two timestamps, ignoring the time of day. */
function dayDistance(at: number, now: number): number {
  return Math.round((startOfDay(now) - startOfDay(at)) / DAY)
}

/** Compact stamp for a peer row or bubble: 刚刚 / 12 分钟前 / 今天 14:05 / 昨天 09:12 /
 *  周一 08:40 / 12月3日 / 2025年12月3日. Empty for a missing timestamp. */
export function relativeTime(at: number, now = Date.now()): string {
  if (!at) return ''
  const diff = now - at
  if (diff >= 0 && diff < MINUTE) return t('刚刚')
  const days = dayDistance(at, now)
  if (diff < HOUR) return t("{0} 分钟前", Math.max(1, Math.floor(diff / MINUTE)))
  if (days === 0) return t("今天 {0}", clock(at))
  if (days === 1) return t("昨天 {0}", clock(at))
  const date = new Date(at)
  if (days > 1 && days < 7) return t("周{0} {1}", t(WEEKDAYS[date.getDay()]!), clock(at))
  const sameYear = new Date(now).getFullYear() === date.getFullYear()
  return sameYear ? t("{0}月{1}日", date.getMonth() + 1, date.getDate()) : t("{0}年{1}月{2}日", date.getFullYear(), date.getMonth() + 1, date.getDate())
}

/** Separator label between days of a thread. */
export function dayLabel(at: number, now = Date.now()): string {
  const days = dayDistance(at, now)
  if (days === 0) return t('今天')
  if (days === 1) return t('昨天')
  const date = new Date(at)
  if (days > 1 && days < 7) return t("周{0}", t(WEEKDAYS[date.getDay()]!))
  return t("{0}年{1}月{2}日", date.getFullYear(), date.getMonth() + 1, date.getDate())
}

/** The calendar day a timestamp falls on, as a sortable key. */
export function dayKey(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** One-line preview for a peer row; my own messages are prefixed. */
export function messagePreview(message: ChatMessage, me: string): string {
  const body = message.type === 'card' && message.card
    ? `${message.card.kind === 'todo' ? t('[代办] ') : t('[卡片] ')}${message.card.title}`
    : message.type === 'system'
      ? message.systemText ?? ''
      : message.text ?? ''
  return `${message.from === me ? t('我：') : ''}${body.replace(/\s+/g, ' ').trim()}`
}

/** A thread's newest message and how many of its messages are unread. */
export function threadSummary(messages: ChatMessage[], me: string): {
  last: Map<string, ChatMessage>
  unread: Map<string, number>
  lastAt: Map<string, number>
} {
  const last = new Map<string, ChatMessage>()
  const unread = new Map<string, number>()
  const lastAt = new Map<string, number>()
  for (const message of messages) {
    if (message.type === 'system') continue
    if (message.from !== me && message.to !== me) continue
    const previous = last.get(message.threadId)
    if (!previous || previous.at <= message.at) last.set(message.threadId, message)
    if (!lastAt.has(message.threadId) || (lastAt.get(message.threadId) ?? 0) < message.at) lastAt.set(message.threadId, message.at)
    if (!message.read && !message.handled && message.to === me && message.from !== me) unread.set(message.threadId, (unread.get(message.threadId) ?? 0) + 1)
  }
  return { last, unread, lastAt }
}

/** Colleagues in a chat app's order: threads with history by recency, then everyone
 *  else by name, filtered by the search box. */
export function orderPeers(recent: Iterable<string>, directory: Iterable<string>, lastAt: Map<string, number>, query: string): string[] {
  const needle = query.trim().toLowerCase()
  const names = new Set<string>([...recent, ...directory])
  return [...names]
    .filter((name) => !needle || name.toLowerCase().includes(needle))
    .sort((left, right) => (lastAt.get(right) ?? 0) - (lastAt.get(left) ?? 0) || left.localeCompare(right))
}

/** The slice of a thread the panel shows, growing from the newest end. */
export function threadPage<T>(items: T[], count: number): { page: T[]; hidden: number } {
  const size = Math.max(1, count)
  const start = Math.max(0, items.length - size)
  return { page: items.slice(start), hidden: start }
}

/** One row of a thread: a public message, or a handled private draft shown at its own time. */
export type ThreadEntry = { at: number; message: ChatMessage; draft?: never } | { at: number; draft: ReviewDraft; message?: never }

/** Messages and handled drafts in time order; a draft sorts after a message of the same time. */
export function threadTimeline(messages: ChatMessage[], drafts: ReviewDraft[] = []): ThreadEntry[] {
  const entries: ThreadEntry[] = [
    ...messages.map(message => ({ at: message.at, message })),
    ...drafts.map(draft => ({ at: draft.at, draft }))
  ]
  return entries.sort((left, right) => left.at - right.at)
}

export function needsTimeSeparator(previous: number | undefined, at: number): boolean {
  return previous === undefined || Math.abs(at - previous) > GROUP_GAP || dayKey(previous) !== dayKey(at)
}

type MessageGroup = Pick<ChatMessage, 'at' | 'type' | 'from'>

export function needsHeader(previous: MessageGroup | undefined, message: MessageGroup): boolean {
  return previous?.type !== 'text' || message.type !== 'text' || previous.from !== message.from ||
    needsTimeSeparator(previous.at, message.at)
}

/** The unread count shown on the status header and the tab. */
export function unreadTotal(messages: ChatMessage[], me: string): number {
  return messages.filter((item) => item.type !== 'system' && item.to === me && item.from !== me && !item.read && !item.handled).length
}

/** First visible character, for the avatar fallback. */
export function initialOf(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? '?'
}

/** Stable hue per person for the fallback circle. */
export function hueOf(name: string): number {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) >>> 0
  return hash % 360
}

/** Tags shown on a document row, minus the internal `kb:` scope tag. */
export function visibleTags(memory: Pick<KbMemory, 'tags'>): string[] {
  return memory.tags.filter((tag) => !tag.startsWith('kb:')).slice(0, 3)
}

/** Tags typed as free text, comma separated in either width, deduped. */
export function parseTags(text: string): string[] {
  return [...new Set(text.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean))]
}

/** A card's body, cut for a compact preview. */
export function cardSummary(card: SharedCard): string {
  const line = card.content.replace(/\s+/g, ' ').trim()
  return line.length > 120 ? `${line.slice(0, 120)}…` : line
}

/** The card a prompt becomes when the person asks an agent without attaching one:
 *  the first line is the title (up to 60 characters), the whole prompt is the body. */
export function cardFromPrompt(prompt: string): SharedCard {
  const text = prompt.trim()
  const firstLine = text.split('\n').map((line) => line.trim()).find(Boolean) ?? ''
  return { kind: 'todo', title: Array.from(firstLine).slice(0, 60).join('') || t('任务'), content: text, tags: [] }
}

/** The card an assign form will send: the attached one, or the colleague's latest message
 *  wrapped as a todo card. A card message keeps its own card and kind. */
export function assignSourceCard(card: SharedCard | undefined, last: ChatMessage | undefined): SharedCard | undefined {
  if (card) return card
  if (!last) return undefined
  if (last.card) return last.card
  const text = last.text?.trim() ?? ''
  return text ? cardFromPrompt(text) : undefined
}

/** The note an assign form sends when its own text is empty. Empty when the thread has
 *  nothing to read: no attached card and no message from the colleague. */
export function defaultAssignNote(input: { card?: SharedCard; last?: ChatMessage; peer: string }): string {
  const card = assignSourceCard(input.card, input.last)
  if (!card) return ''
  const action = card.kind === 'info' ? t('整理要点并给出建议') : t('按卡片内容处理这件代办')
  return t("请阅读这张卡片，{0}；完成后把结果写清楚，交回给 {1}。", action, input.peer)
}

const TASK_STATES: Record<string, string> = {
  queued: '已排队',
  working: '处理中',
  blocked: '需要协助',
  waiting: '等待输入',
  done: '已结束',
  success: '已完成',
  failure: '任务未完成',
  cancellation: '任务已取消',
  interruption: '任务中断',
  superseded: '已被替代',
  unconfirmed: '结果未确认'
}

export function taskStateLabel(state: string): string {
  return t(TASK_STATES[state] ?? state)
}


// ---------------------------------------------------------------------------
// Agents: how a state reads as a dot and a label

export type AgentStateInfo = { label: string; tone: 'working' | 'blocked' | 'done' | 'idle' }

const AGENT_STATES: Record<string, AgentStateInfo> = {
  working: { label: '处理中', tone: 'working' },
  blocked: { label: '需要协助', tone: 'blocked' },
  waiting: { label: '等待输入', tone: 'blocked' },
  queued: { label: '已排队', tone: 'idle' },
  idle: { label: '空闲', tone: 'idle' },
  done: { label: '已结束', tone: 'done' },
  success: { label: '已完成', tone: 'done' },
  failure: { label: '未完成', tone: 'done' },
  cancellation: { label: '已取消', tone: 'done' },
  interruption: { label: '已中断', tone: 'done' },
  superseded: { label: '已替代', tone: 'done' },
  unconfirmed: { label: '未确认', tone: 'done' }
}

export function agentStateInfo(state: string): AgentStateInfo {
  const info = AGENT_STATES[state]
  return info ? { ...info, label: t(info.label) } : { label: state || t('未知'), tone: 'idle' }
}

const activityMessages: Record<AgentActivity['state'], string> = {
  working: '{0} 正在处理{1}',
  stalled: '{0} 暂时没有进展{1}',
  done: '{0} 已完成',
  returned: '{0} 已完成，结果已发回',
  unfinished: '{0} 未完成',
  failed: '{0} 失败',
  context: '已作为上下文交给 {0}',
  handled: '{0} 已处理',
  received: '{0} 已收到'
}

export function agentActivityLabel(activity: AgentActivity): string {
  return t(activityMessages[activity.state], activity.agent, activity.host ? ' · ' + activity.host : '')
}

