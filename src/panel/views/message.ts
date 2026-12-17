import { t } from '../i18n'
import { botAvatar } from '../agent-icon'
import { h, icon } from '../dom'
import { clock, dayKey, dayLabel } from '../format'
import { avatar } from '../pieces'
import type { AppContext } from '../types'

export function messageLinkParts(text: string): { text: string; url?: string }[] {
  const parts: { text: string; url?: string }[] = []
  let end = 0
  for (const match of text.matchAll(/https?:\/\/[^\s<>"“”‘’（）【】《》「」『』〔〕〈〉［］｛｝〖〗〘〙〚〛，。；：！？、．…]+/giu)) {
    let value = match[0].replace(/[.,!?;:]+$/, '')
    while (value.endsWith(')') && value.split(')').length > value.split('(').length) value = value.slice(0, -1)
    try {
      const url = new URL(value)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
      if (match.index > end) parts.push({ text: text.slice(end, match.index) })
      parts.push({ text: value, url: url.href })
      end = match.index + value.length
    } catch { /* Incomplete URLs remain text. */ }
  }
  if (end < text.length) parts.push({ text: text.slice(end) })
  return parts
}

export type MessageAuthor = { kind: 'human'; name: string } |
  { kind: 'bot'; name: string; owner: string; agent?: string }

export function messageFrame(ctx: AppContext, message: { id: string; at: number; seq?: number },
  author: MessageAuthor, options: { mine: boolean; header: boolean; card: boolean }) {
  const { mine, header, card } = options
  const bot = author.kind === 'bot'
  const row = h('div', {
    class: 'msg' + (mine ? ' mine' : '') + (bot ? ' bot-msg' : '') + (header ? ' msg-start' : ' msg-continuation') +
      (card ? ' msg-card' : '') + (message.seq === undefined ? '' : ' room-message'),
    data: { message: message.id, msgId: message.id, roomSeq: message.seq },
    attrs: { title: clock(message.at) }
  })
  if (!mine) row.append(header ? bot ? botAvatar(author.agent) :
    avatar(author.name, 'sm', ctx.store.s.avatars[author.name] ?? undefined) : h('span', { class: 'msg-gutter' }))
  const body = h('div', { class: 'msg-body' })
  if (header) body.append(h('div', { class: 'msg-meta' },
    mine && bot ? botAvatar(author.agent) : null,
    h('strong', { class: 'msg-author', attrs: { title: author.name }, text: mine && !bot ? t('我') : author.name }),
    bot ? h('span', { class: 'msg-agent', text: 'Bot' }) : null,
    bot && author.owner ? h('span', { class: 'msg-owner', attrs: { title: author.owner }, text: author.owner }) : null))
  row.append(body)
  return { row, body }
}

export function messageTime(at: number, now = Date.now()) {
  const prefix = dayKey(at) === dayKey(now) ? '' : dayLabel(at, now) + ' '
  return h('div', { class: 'message-time' }, h('time', {
    attrs: { datetime: new Date(at).toISOString() }, text: prefix + clock(at)
  }))
}

export function systemMessage(text: string, message?: { id: string; seq?: number }) {
  return h('div', { class: 'system-line', text, data: {
    message: message?.id, msgId: message?.id, roomSeq: message?.seq
  } })
}

export function messageQuote(parent?: { card?: { title: string }; text?: string; attachments?: string[] }) {
  const preview = parent?.card?.title || parent?.text?.replace(/\s+/g, ' ').trim() ||
    (parent?.attachments?.length ? t('附件') : t('历史消息'))
  return h('div', { class: 'message-quote', attrs: { title: preview } },
    h('span', { text: t('回复') }), h('span', { class: 'quote-preview', text: preview }))
}

export function mentionMatcher(names: string[]) {
  const choices = [...new Set(names)].filter(Boolean).sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return choices.length
    ? new RegExp('(?<![A-Za-z0-9._+@-])@(?:' + choices.join('|') + ')(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])', 'giu')
    : undefined
}

function mentionNodes(text: string, matcher?: RegExp): (string | HTMLElement)[] {
  if (!matcher) return [text]
  const parts: (string | HTMLElement)[] = []
  let end = 0
  for (const match of text.matchAll(matcher)) {
    parts.push(text.slice(end, match.index), h('span', { class: 'message-mention', text: match[0] }))
    end = match.index + match[0].length
  }
  parts.push(text.slice(end))
  return parts
}

export function chatBubble(ctx: AppContext, text: string, matcher?: RegExp, quote?: HTMLElement, room = false) {
  return h('div', { class: 'bubble' + (room ? ' room-text' : '') }, quote,
    ...messageLinkParts(text).flatMap<string | HTMLElement>(part => {
      if (!part.url) return mentionNodes(part.text, matcher)
      const url = part.url
      return [h('a', { text: part.text, attrs: { href: url, 'data-url': url } }),
        h('button', { class: 'icon-btn copy-room-url', attrs: { type: 'button', title: t('复制链接'), 'aria-label': t('复制链接') },
          on: { click: () => {
            if (!navigator.clipboard) { ctx.toast(t('无法复制链接'), 'error'); return }
            void navigator.clipboard.writeText(url).then(() => ctx.toast(t('链接已复制')), () => ctx.toast(t('无法复制链接'), 'error'))
          } } }, icon('doc', 11))]
    }))
}

export function highlightCardMentions(card: HTMLElement, matcher?: RegExp) {
  const body = card.querySelector('.md')
  if (!body || !matcher) return
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  const text: Text[] = []
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (!node.parentElement?.closest('a, code, pre')) text.push(node)
  }
  for (const node of text) {
    const parts = mentionNodes(node.data, matcher)
    if (parts.length > 1) node.replaceWith(...parts)
  }
}
