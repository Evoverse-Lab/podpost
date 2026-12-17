// The plain-text form of a card for an agent terminal, shared by the panel (to show
// and build it) and the worker (to enforce the same limit again).
import type { CardHandoffInput, HandoffMode, SharedCard } from './protocol'

export function defaultHandoffMode(card: Pick<SharedCard, 'title' | 'tags'>, existingAgent: boolean): HandoffMode {
  const reply = /^Re:/i.test(card.title.trim()) || card.tags.some(tag => tag === 'agent-result' || tag === 'handoff-failed')
  return existingAgent && reply ? 'context' : 'process'
}

export function contextText(card: SharedCard, thread: string, note?: string): string {
  return [
    `这是补充上下文，来自 ${thread} 的回复《${card.title}》，无需回复 Podpost。`,
    note?.trim(),
    card.content,
    card.tags.length ? `标签：${card.tags.join('、')}` : ''
  ].filter(Boolean).join('\n\n')
}

export function kbHandoffText(input: CardHandoffInput, source: NonNullable<CardHandoffInput['kbSource']>, completion: string): string {
  const peer = input.replyToPeer?.trim()
  return [
    `知识库：${source.bankName}`,
    `文档：${source.docTitle}`,
    ...(peer ? [`完成后结果发送给同事：${peer}${input.autoSend ? '' : '（待确认后发送）'}`] : []),
    ...(input.note?.trim() ? [`附言：${input.note.trim()}`] : []),
    completion,
    '',
    '## 文档正文',
    input.card.content
  ].join('\n')
}

/** Terminals are not a paste bin, and the host refuses text over 4096 characters;
 *  a longer card is cut with a note well below that ceiling. */
export const TERMINAL_TEXT_LIMIT = 4000

/** Title, a blank line, the body, then a tag line. */
export function cardToTerminalText(card: SharedCard, limit = TERMINAL_TEXT_LIMIT): string {
  const title = card.title.trim()
  const content = card.content.trim()
  const tags = card.tags.map((tag) => tag.trim()).filter(Boolean)
  let text = `${title}\n\n${content}`.trim()
  if (tags.length) text = `${text}\n\n标签：${tags.join(', ')}`
  return truncateTerminalText(text, limit)
}

/** A handoff body is read by the target agent, not typed into a terminal: it may carry the
 *  whole card, but a runaway card is cut so one paste cannot bury the instruction. */
export const HANDOFF_CARD_LIMIT = 8000

/** Cuts text to `limit` characters, ending with a note that says it was cut. */
export function truncateTerminalText(text: string, limit = TERMINAL_TEXT_LIMIT): string {
  if (limit <= 0) return ''
  if (text.length <= limit) return text
  const note = '\n\n…（内容过长，已截断）'
  if (limit <= note.length) return note.slice(0, limit)
  return `${text.slice(0, limit - note.length)}${note}`
}
