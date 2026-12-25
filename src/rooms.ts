// A room service is bound to the authenticated client for one login.
import type { OrcaWorkerApi } from 'orca/worker'
import { Attachments } from './attachments'
import type { AttachmentSpec } from './attachment-types'
import { CACHE_KEY_BUDGET, compactCardForCache, putBestEffortCache, truncateUtf8 } from './bounded-storage'
import type { LiteClient } from './lite-client'
import type {
  Room, RoomBotInput, RoomCardInput, RoomCreateInput, RoomListPage, RoomListQuery,
  RoomMessage, RoomMessagePage, RoomMessagesQuery, RoomPresence
} from './protocol'
import { codedError } from './util'

const CARD_META_VERSION = 1
export type RoomCache = { room: Room; through: number; messages: RoomMessage[]; cardMetaVersion?: number }
type RoomHint = Room & { has_cards?: boolean; last_card_title?: string | null; openTodoCount?: number; lastMessageType?: string }
type Storage = OrcaWorkerApi['storage']
type Fields = Record<string, unknown>
function cardFields(room: RoomHint): RoomHint {
  const { has_cards, last_card_title, hasCards: camelCards, lastCardTitle: camelTitle, ...summary } = room
  const hasCards = typeof camelCards === 'boolean' ? camelCards : has_cards
  const title = camelTitle || last_card_title
  return { ...summary, ...(typeof hasCards === 'boolean' && { hasCards }),
    ...(hasCards !== false && typeof title === 'string' && title && { lastCardTitle: title }) }
}

/** Evicts oldest messages first; compacts a single oversized card/text into a cache stub. */
export function evictRoomCache(cache: RoomCache): RoomCache | null {
  const { messages } = cache
  if (!messages.length) return null
  if (messages.length > 1) {
    const drop = messages.length > 20 ? Math.max(1, Math.floor(messages.length * 0.2)) : 1
    return { ...cache, messages: messages.slice(drop) }
  }
  const only = messages[0]!
  if (only.type === 'card' && Buffer.byteLength(only.card.content, 'utf8') > 4096) {
    return { ...cache, messages: [{ ...only, card: compactCardForCache(only.card, 4096) }] }
  }
  if (only.type !== 'card' && Buffer.byteLength(only.text, 'utf8') > 4096) {
    return { ...cache, messages: [{ ...only, text: truncateUtf8(only.text, 4096, '… [本地缓存已截断]') }] }
  }
  return { ...cache, messages: [] }
}

export class RoomStore {
  private readonly prefix: string
  constructor(private readonly storage: Storage, owner: string, private readonly log?: (message: string) => void) {
    this.prefix = 'rooms-cache:' + encodeURIComponent(owner) + ':'
  }
  async ids(): Promise<string[]> {
    return (await this.storage.keys()).filter(key => key.startsWith(this.prefix)).map(key => key.slice(this.prefix.length))
  }
  async get(id: string): Promise<RoomCache | null> {
    try {
      const raw = await this.storage.get(this.prefix + id)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const candidate = raw as unknown as RoomCache
      if (!candidate.room?.id || !Array.isArray(candidate.messages)) return null
      return candidate
    } catch {
      return null
    }
  }
  /** Tier 2 best-effort room hot cache (<= 160 KiB); never throws into RoomService or SSE. */
  async put(cache: RoomCache) {
    await putBestEffortCache(this.storage, this.prefix + cache.room.id, cache, {
      maxBytes: CACHE_KEY_BUDGET,
      evict: evictRoomCache,
      log: this.log
    })
  }
  async remove(id: string) { await this.storage.delete(this.prefix + id) }
}

export async function bindLocalBot(bot: RoomBotInput, device: () => Promise<string>, hostName: string): Promise<RoomBotInput> {
  if (bot.host.kind !== 'local') return bot
  return { ...bot, host: { kind: 'local', deviceId: bot.host.deviceId || await device(), hostName: bot.host.hostName || hostName } }
}

export const encodedKey = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
export function botKey(bot: RoomBotInput) {
  const host = bot.host
  return host.kind + ':' + encodedKey(host.kind === 'local' ? host.deviceId : host.environment) + ':' + encodedKey(bot.botName)
}

export class RoomService {
  private syncing: Promise<void> | null = null
  private dirty = false
  private readonly attachmentRooms = new Map<string, string>()
  private readonly recentCards = new Map<string, { seq: number; title: string }>()
  constructor(readonly owner: string, readonly client: LiteClient, readonly store: RoomStore, private readonly deps: {
    current(): boolean
    bind(bot: RoomBotInput): Promise<RoomBotInput>
    changed(id?: string): void
    log(message: string): void
  }, private readonly files = new Attachments()) {}

  check() { if (!this.deps.current()) throw codedError('unauthorized', '账号已切换') }

  async call<T>(action: string, args: Fields = {}) {
    this.check()
    try {
      const result = await this.client.room<T>({ ...args, action })
      this.check()
      return result
    } catch (error) {
      if ((error as {code?: string}).code === 'not_found' && ['room_get', 'message_list'].includes(action) && typeof args.roomId === 'string') {
        await this.store.remove(args.roomId)
        this.deps.changed(args.roomId)
      }
      // The Orca IPC bridge retains a message even when it maps an unfamiliar
      // server code onto action_failed.
      const code = (error as {code?: string}).code
      if (code && error instanceof Error) throw codedError(code, `${code}: ${error.message}`)
      throw error
    }
  }

  private withCardHint(room: RoomHint, cached: RoomCache | null): Room {
    if (room.hasCards === false) {
      this.recentCards.delete(room.id)
      return room
    }
    if (cached) this.observeCards(room.id, cached.messages)
    const card = this.recentCards.get(room.id)
    const title = room.lastCardTitle || (card && card.seq > (cached?.through ?? 0)
      ? card.title : cached?.room.lastCardTitle || card?.title)
    const hasCards = !!(room.hasCards || title || card || cached?.room.hasCards || room.rootCardId ||
      room.hasPendingCard || (room.openTodoCount ?? 0) > 0 || room.lastMessageType === 'card')
    return { ...room, ...((hasCards || cached?.cardMetaVersion === CARD_META_VERSION) && { hasCards }),
      ...(title && { lastCardTitle: title }) }
  }

  private observeCards(roomId: string, messages: RoomMessage[]) {
    for (const message of messages) if (message.attachments?.length) {
      if (this.attachmentRooms.size >= 1000) this.attachmentRooms.delete(this.attachmentRooms.keys().next().value!)
      this.attachmentRooms.set(message.id, roomId)
    }
    for (let index = messages.length - 1; index >= 0; index--) {
      const latest = messages[index]
      if (latest.type !== 'card') continue
      if (latest.seq >= (this.recentCards.get(roomId)?.seq ?? 0)) {
        this.recentCards.set(roomId, { seq: latest.seq, title: latest.card.title })
      }
      return
    }
  }

  private async backfillCard(roomId: string, beforeSeq: number) {
    while (beforeSeq > 1) {
      const { messages, hasMore } = await this.messages({ roomId, beforeSeq, limit: 100 })
      if (messages.some(message => message.type === 'card') || !hasMore) return
      const oldest = messages[0]?.seq
      if (!oldest || oldest >= beforeSeq) throw codedError('unavailable', '群消息回填未推进，请重试')
      beforeSeq = oldest
    }
  }

  private async summarize(room: RoomHint) {
    return this.withCardHint(cardFields(room), await this.store.get(room.id))
  }

  async list(query: RoomListQuery = {}) {
    const page = await this.call<RoomListPage>('room_list', query)
    return { ...page, rooms: await Promise.all(page.rooms.map(room => this.summarize(room))) }
  }

  async get(roomId: string) {
    const { room } = await this.call<{room: Room}>('room_get', { roomId })
    return { room: await this.summarize(room) }
  }
  message(roomId: string, messageId: string) { return this.call<{message: RoomMessage}>('message_get', { roomId, messageId }) }
  async messages(query: RoomMessagesQuery) {
    const page = await this.call<RoomMessagePage>('message_list', query)
    this.observeCards(query.roomId, page.messages)
    return page
  }

  syncAll(): Promise<void> {
    this.dirty = true
    this.syncing ??= this.sync().finally(() => { this.syncing = null })
    return this.syncing
  }

  private async sync() {
    while (this.dirty) {
      this.dirty = false
      const ids = new Set<string>()
      let cursor: string | null = null
      do {
        const page: RoomListPage = await this.call('room_list', cursor ? { cursor } : {})
        for (const summary of page.rooms) {
          const room = cardFields(summary)
          ids.add(room.id)
          const previous = await this.store.get(room.id)
          const current = previous?.room.revision === room.revision && previous.through === room.lastSeq
          const projected = this.withCardHint(room, previous)
          const upgraded = previous?.cardMetaVersion === CARD_META_VERSION
          if (current && upgraded && projected.hasCards === previous.room.hasCards &&
              projected.lastCardTitle === previous.room.lastCardTitle) continue
          const start = previous?.through ?? 0
          let through = start
          let recent: RoomMessage[] = current ? previous.messages : []
          while (through < room.lastSeq) {
            const { messages } = await this.messages({ roomId: room.id, afterSeq: through })
            if (!messages.length || messages.some((m, i) => m.seq !== through + i + 1)) {
              throw codedError('unavailable', '群消息序号不连续，请重试')
            }
            through = messages[messages.length - 1].seq
          }
          // A revision may have changed a card on an old page without adding a sequence.
          if (through && !current) recent = (await this.messages({ roomId: room.id, limit: 50 })).messages
          const newest = this.recentCards.get(room.id)
          if (start && !upgraded && room.hasCards !== false && !room.lastCardTitle && !previous?.room.lastCardTitle &&
              !(newest && newest.seq > start) && !recent.some(message => message.type === 'card')) {
            const before = recent.at(-1)?.seq === through ? recent[0].seq : through + 1
            await this.backfillCard(room.id, before)
          }
          const storedRoom = { hasCards: false, ...this.withCardHint(room, previous) }
          this.check()
          await this.store.put({ room: storedRoom, through, messages: recent, cardMetaVersion: CARD_META_VERSION })
          this.deps.changed(room.id)
        }
        cursor = page.nextCursor
      } while (cursor)
      for (const id of await this.store.ids()) {
        if (!ids.has(id)) { this.recentCards.delete(id); await this.store.remove(id); this.deps.changed(id) }
      }
      this.check()
    }
  }

  async create(input: RoomCreateInput) {
    const { rootCard, roomId, roomType, usernames } = input
    const bots = input.bots && await Promise.all(input.bots.map(b => this.deps.bind(b)))
    const name = input.name ?? Array.from(rootCard?.card.title ?? '').slice(0, 40).join('')
    let card = rootCard
    if (rootCard) {
      // The composer selected local bots before it knew this install's device id.
      // Translate only placeholders introduced by this creation request.
      const aliases = new Map<string, string>()
      const prefix = 'bot:' + encodedKey(this.owner) + ':'
      input.bots?.forEach((bot, index) => {
        if (bot.host.kind === 'local' && !bot.host.deviceId && bots) {
          aliases.set(prefix + botKey(bot), prefix + botKey(bots[index]))
        }
      })
      const resolve = (id: string) => aliases.get(id) ?? id
      card = {
        ...rootCard,
        ...(Array.isArray(rootCard.assignees) && { assignees: [...new Set(rootCard.assignees.map(resolve))] }),
        ...(rootCard.mentions && { mentions: rootCard.mentions.map(m => m.kind === 'bot' && m.owner === this.owner ? { ...m, id: resolve(m.id) } : m) })
      }
    }
    const source = card && { from: this.owner, roomId, id: card.id, attachments: card.files?.map(file => file.id) }
    const { files, ...root } = card ?? {}
    const attachments = source && files?.length
      ? await this.files.upload(source, this.client, this.deps.current, () => {}, files) : undefined
    const result = await this.call<{room: Room}>('room_create', {
      roomId, roomType, name, usernames, bots, ...(card && { rootCard: { ...root, attachments } })
    })
    if (source && files?.length) await this.files.clear(source).catch(() => this.deps.log('附件清理待重试'))
    this.deps.changed(roomId)
    return result
  }

  async update(action: string, args: Fields & {roomId: string}) {
    const { room } = await this.call<{room: Room}>(action, args)
    this.deps.changed(args.roomId)
    return { room: await this.summarize(room) }
  }

  async addBot(roomId: string, bot: RoomBotInput) {
    return this.update('bot_add', { roomId, bot: await this.deps.bind(bot) })
  }

  async end(action: 'room_dissolve' | 'member_leave', roomId: string) {
    await this.call(action, { roomId })
    if (action === 'member_leave') await this.store.remove(roomId)
    this.deps.changed(roomId)
    return { ok: true as const }
  }

  sendCard(roomId: string, input: RoomCardInput) { return this.sendMessage(roomId, { ...input, type: 'card' }) }

  async sendMessage(roomId: string, input: Fields & {id: string; files?: AttachmentSpec[]}) {
    const { files, ...fields } = input
    const source = { from: this.owner, roomId, id: input.id, attachments: files?.map(f => f.id) }
    const attachments = files?.length
      ? await this.files.upload(source, this.client, this.deps.current, () => {}, files) : undefined
    const { message } = await this.call<{ message: RoomMessage }>('message_send', {
      ...fields, roomId, ...(attachments && { attachments })
    })
    this.observeCards(roomId, [message])
    this.deps.changed(roomId)
    if (files?.length) await this.files.clear(source).catch(error => this.deps.log(String(error)))
    return { message }
  }

  attachmentInfo(id: string) { return this.client.attachmentInfo(id) }

  private async liteAttachmentMessage(messageId: string): Promise<RoomMessage> {
    const known = this.attachmentRooms.get(messageId)
    if (known) return (await this.message(known, messageId)).message
    let cursor: string | undefined
    do {
      const page = await this.list({ cursor })
      for (const room of page.rooms) {
        try { return (await this.message(room.id, messageId)).message }
        catch (error) { if ((error as {code?: string}).code !== 'not_found') throw error }
      }
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    throw codedError('not_found', '附件不可用')
  }

  async readAttachment(input: {messageId: string; id: string; part?: number}) {
    const message = await this.liteAttachmentMessage(input.messageId)
    const answer = await this.files.read(this.client, message, input.id, input.part)
    this.check()
    return answer
  }

  async markRead(roomId: string, upToSeq: number) {
    const result = await this.call<{myReadSeq: number}>('read_mark', { roomId, upToSeq })
    this.deps.changed(roomId)
    return result
  }

  async handled(roomId: string, cardId: string, handled: boolean) {
    const result = await this.call<{message: RoomMessage}>('card_mark_handled', { roomId, cardId, handled })
    this.deps.changed(roomId)
    return result
  }

  async card(action: 'card_close' | 'card_reopen' | 'card_status', roomId: string, cardId: string, fields: Fields = {}) {
    const { message } = await this.call<{message: RoomMessage}>(action, { ...fields, roomId, cardId })
    this.deps.changed(roomId)
    return { message }
  }

  close(roomId: string, cardId: string) { return this.card('card_close', roomId, cardId) }
}

export class RoomPresenceQueries {
  readonly watched = new Set<string>()
  constructor(private readonly rooms: RoomService) {}

  async query(roomId: string): Promise<RoomPresence> {
    this.rooms.check()
    const presence = await this.rooms.client.presence(roomId).catch(error => {
      if ((error as {code?: string}).code === 'not_found') this.watched.delete(roomId)
      throw error
    })
    this.rooms.check()
    this.watched.add(roomId)
    return presence
  }
}
