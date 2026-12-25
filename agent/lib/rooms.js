'use strict'

const { createHash, randomUUID } = require('node:crypto')
const { usageError, PodpostError } = require('./errors')

const PODPOST_UUID_NAMESPACE = Buffer.from('8b5f5c2e9a4d4f6a8c3e2e7b1d9a4c60', 'hex')
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function resolveRoomIdempotencyId(scope, key) {
  if (key === undefined) return randomUUID()
  if (typeof key !== 'string' || !key.trim()) throw usageError('idempotency_key 必须是非空字符串')
  const trimmed = key.trim()
  if (UUID_RE.test(trimmed)) return trimmed.toLowerCase()
  const hash = createHash('sha1').update(PODPOST_UUID_NAMESPACE).update(Buffer.from(`${scope}:${trimmed}`, 'utf8')).digest()
  hash[6] = (hash[6] & 0x0f) | 0x50
  hash[8] = (hash[8] & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function unavailable() { return new PodpostError('当前后端未提供群功能', 1, 'unavailable') }

function inboxOrder(a, b) {
  return b.at - a.at || (a.id < b.id ? 1 : a.id === b.id ? 0 : -1)
}

function inboxCard(room, message, owner) {
  if (message.type !== 'card' || message.from === owner || message.cardState.close.status !== 'open' || message.cardState.myHandled) return
  const { assignees } = message.card
  if (assignees !== 'all' && !room.members.some(member =>
    (member.kind === 'bot' ? member.owner : member.username) === owner && assignees.includes(member.id))) return
  const { id, from, at, card, attachments } = message
  return { id, threadId: 'room:' + room.id, from, at, card, ...(attachments?.length && { attachments }),
    roomId: room.id, roomType: room.roomType, roomName: room.name, assignees }
}

function roomPath(roomId, suffix = '') {
  if (typeof roomId !== 'string' || !roomId) throw usageError('缺少 room_id')
  return '/api/rooms/' + encodeURIComponent(roomId) + suffix
}

function query(input) {
  const params = new URLSearchParams(Object.entries(input).filter(([, value]) => value !== undefined))
  return params.size ? '?' + params : ''
}

class LiteRooms {
  constructor(backend) { this.backend = backend }

  async inbox(limit, { roomId, includeRooms }) {
    if (roomId && includeRooms === false) throw usageError('room_id 与 include_rooms=false 冲突')
    const direct = roomId ? [] : (await this.backend.inbox(limit)).cards
    if (includeRooms === false) return { cards: direct }
    if (!roomId && !await this.supported()) {
      if (includeRooms === true) throw unavailable()
      return { cards: direct.slice(0, limit) }
    }
    const cards = [...direct]
    let cursor
    do {
      const page = roomId ? { rooms: [(await this.get(roomId)).room] } : await this.list({ cursor })
      for (const room of page.rooms) {
        let beforeSeq
        do {
          const page = await this.messages({ roomId: room.id, beforeSeq, limit: 100 })
          for (const m of page.messages) {
            const item = inboxCard(room, m, this.backend.owner)
            if (item) cards.push(item)
          }
          cards.sort(inboxOrder)
          if (cards.length > limit) cards.length = limit
          beforeSeq = page.hasMore ? page.messages[0]?.seq : undefined
        } while (beforeSeq)
      }
      cursor = page.nextCursor
    } while (cursor)
    return { cards }
  }

  async supported() {
    await this.backend.me()
    return this.backend.capabilities?.rooms === true
  }

  async request(method, path, body) {
    if (!await this.supported()) throw unavailable()
    return this.backend.request(method, path, { body })
  }

  list({ roomType, unreadOnly, cursor, limit } = {}) {
    return this.request('GET', '/api/rooms' + query({ roomType, unreadOnly, cursor, limit }))
  }

  get(roomId) { return this.request('GET', roomPath(roomId)) }

  message(roomId, id) {
    return this.request('GET', roomPath(roomId, '/messages/' + encodeURIComponent(id)))
  }

  messages({ roomId, afterSeq, beforeSeq, limit }) {
    if (afterSeq !== undefined && beforeSeq !== undefined) throw usageError('消息游标只能选择一个方向')
    return this.request('GET', roomPath(roomId, '/messages') + query({ afterSeq, beforeSeq, limit }))
  }

  async manage({ action, roomId, name, usernames, username, bots }) {
    if (action === 'create') return this.request('POST', '/api/rooms', {
      roomId: roomId ?? randomUUID(), roomType: 'group', name, usernames: usernames ?? [], bots
    })
    const path = roomPath(roomId)
    if (action === 'rename') return this.request('PATCH', path, { name })
    if (action === 'add_members') {
      if (!Array.isArray(usernames) || bots !== undefined) throw usageError('add_members 需要 usernames 列表')
      return this.request('POST', path + '/members', { usernames })
    }
    if (action !== 'leave' && action !== 'remove_member') throw usageError('未知房间管理动作')
    const user = action === 'leave' ? await this.backend.me() : username
    if (typeof user !== 'string' || !user) throw usageError('缺少 username')
    return this.request('DELETE', path + '/members/' + encodeURIComponent('user:' + user))
  }

  async card(action, roomId, id, args = {}) {
    const path = roomPath(roomId, '/cards/' + encodeURIComponent(id))
    const handled = action === 'card_mark_handled'
    const { message } = await this.request('POST', path + (handled ? '/handled' : '/status'),
      handled ? args : { action: action.slice('card_'.length), ...args })
    if (action === 'card_claim') {
      const { agent, host, at, expiresAt } = message.cardState.claim
      return { ok: true, claim: { cardId: id, agent, host, at, expiresAt } }
    }
    return ['card_close', 'card_reopen'].includes(action) ? { message } : { ok: true }
  }

  close(input) {
    if (input.bank !== undefined || input.archiveOnly) throw usageError('归档请使用桌面端的 Hindsight 连接')
    if (typeof input.id !== 'string' || !input.id) throw usageError('缺少卡片 ID')
    return this.card(input.reopen ? 'card_reopen' : 'card_close', input.roomId, input.id)
  }

  async attachments(roomId, messageId, files) {
    const ids = []
    for (const file of files) ids.push(await this.backend.upload(file, { roomId, messageId }))
    return ids
  }

  async publish(roomId, id, card, files, fields) {
    const path = roomPath(roomId, '/messages')
    const attachments = await this.attachments(roomId, id, files)
    const { message } = await this.request('POST', path, {
      type: 'card', id, card, attachments, origin: this.backend.origin(), ...fields
    })
    return { ok: true, messageId: message.id, roomId }
  }

  async send({ roomId, toList, card, files, assignees, mentions, idempotencyKey }) {
    if (!await this.supported()) throw unavailable()
    const id = resolveRoomIdempotencyId('podpost:agent:room:msg', idempotencyKey)
    if (toList === undefined) return this.publish(roomId, id, card, files, { assignees, mentions })
    if (!Array.isArray(toList) || !toList.length) throw usageError('to_list 至少需要一个参与者')
    roomId = resolveRoomIdempotencyId('podpost:agent:room:thread', idempotencyKey)
    const attachments = await this.attachments(roomId, id, files)
    const { room } = await this.request('POST', '/api/rooms', {
      roomId, roomType: 'thread', usernames: toList.filter(v => typeof v === 'string'),
      bots: toList.filter(v => typeof v !== 'string'), rootCard: { id, card, assignees, mentions, attachments }
    })
    return { ok: true, messageId: room.rootCardId, roomId: room.id }
  }

  async reply(roomId, id, { text, files, noStatus, idempotencyKey }) {
    const { message } = await this.message(roomId, id)
    if (message.type !== 'card') throw usageError('目标消息不是卡片')
    const replyId = resolveRoomIdempotencyId('podpost:agent:room:reply', idempotencyKey)
    const result = await this.publish(roomId, replyId, {
      kind: 'info', title: 'Re: ' + message.card.title, content: text ?? '', tags: ['agent-result']
    }, files, { replyTo: id })
    await this.card('card_mark_handled', roomId, id, { handled: true })
    if (!noStatus) await this.status(roomId, id, 'done')
    return { ok: true, messageId: result.messageId }
  }

  status(roomId, id, state, note) {
    const { agent, host, workspace } = this.backend.config
    return this.card('card_status', roomId, id, { state, note, agent, host, workspaceName: workspace })
  }
}

module.exports = { LiteRooms }
