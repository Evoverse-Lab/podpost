import { t } from '../i18n'
// A directory choice can become a room member, a structured mention or a card assignee.
import type { BotHostRef, BotMember, CardAssignees, Mention, OrcaBotNode, Room, RoomBotInput, RoomMember, RoomMessage, RoomPresence } from '../../protocol'

export type Target = Exclude<Mention, { kind: 'all' }>
export type Participant = { target: Target; bot?: RoomBotInput }
export type PeopleForm = { query: string; selected: Participant[] }
export const peopleForm = (initial?: Participant): PeopleForm => ({ query: '', selected: initial ? [initial] : [] })
const encode = (key: string) => encodeURIComponent(key).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
export const hostKey = (host: BotHostRef) => host.kind === 'local' ? 'local:' + encode(host.deviceId) : 'remote:' + encode(host.environment)
export const botOnline = (bot: BotMember, presence?: RoomPresence) =>
  !!presence?.online[bot.owner]?.bots.includes(hostKey(bot.host) + ':' + encode(bot.botName))
export const targetName = (target: Mention) => target.kind === 'all' ? t('全员') : target.kind === 'human' ? target.username : target.botName
export const humanChoice = (username: string): Participant => ({ target: { kind: 'human', id: 'user:' + username, username } })
export function botChoice(node: OrcaBotNode, owner: string): Participant {
  const host: BotHostRef = node.host.kind === 'remote' ? node.host : { kind: 'local', deviceId: '', hostName: '' }
  const id = 'bot:' + encode(owner) + ':' + hostKey(host) + ':' + encode(node.name)
  return { target: { kind: 'bot', id, owner, botName: node.name }, bot: { host, botName: node.name, agent: node.agent } }
}
export function memberChoice(member: RoomMember): Participant {
  if (member.kind === 'human') return { target: { kind: 'human', id: member.id, username: member.username } }
  const { id, owner, botName, host, agent } = member
  return { target: { kind: 'bot', id, owner, botName }, bot: { botName, host, agent } }
}
export function recipients(choices: Participant[]) {
  return {
    usernames: choices.flatMap(({ target }) => target.kind === 'human' ? [target.username] : []),
    bots: choices.flatMap(({ bot }) => bot ? [bot] : [])
  }
}
export function mayChangeClose(room: Room, message: RoomMessage, me: string): boolean {
  if (room.dissolvedAt || message.type !== 'card' || !room.members.some(m => m.kind === 'human' && m.username === me)) return false
  const { assignees } = message.card
  return message.from === me || assignees === 'all' || (message.cardState.close.status === 'closed' && room.createdBy === me) ||
    room.members.some(m => assignees.includes(m.id) && (m.kind === 'bot' ? m.owner === me : m.username === me))
}

// Keep the exact range selected by completion. Free typing an identical display name
// never reactivates a removed mention or conflates two Bots sharing a name.
export type Token = { start: number; end: number; mention: Mention }
export type MentionDraft = { text: string; tokens: Token[] }
export const mentionDraft = (): MentionDraft => ({ text: '', tokens: [] })
export function editText(draft: MentionDraft, next: string, caret: number) {
  const old = draft.text
  const delta = next.length - old.length
  let left = 0
  while (left < caret && left < old.length && old[left] === next[left]) left++
  let right = old.length
  while (right > left && right + delta > caret && old[right - 1] === next[right + delta - 1]) right--
  draft.tokens = draft.tokens.flatMap(token => {
    if (token.end <= left) return [token]
    if (token.start >= right) return [{ ...token, start: token.start + delta, end: token.end + delta }]
    return []
  })
  draft.text = next
}
export function mentionsOf(draft: MentionDraft): Mention[] {
  const mentions = new Map<string, Mention>()
  for (const { start, end, mention } of draft.tokens) {
    if (draft.text.slice(start, end) === '@' + targetName(mention)) mentions.set(mention.kind === 'all' ? 'all' : mention.id, mention)
  }
  return [...mentions.values()]
}
export type RoomEditor = {
  replyTo?: string; roomId?: string; entryBotId?: string; draftId: string; people: PeopleForm
  assignees: CardAssignees; body: MentionDraft
}
