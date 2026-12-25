'use strict'

const { randomUUID } = require('node:crypto')
const { ensure, assertSafeContent } = require('./http')
const {
  fields,
  valid,
  found,
  word,
  uuid,
  human,
  limit,
  fits,
  queryNumber,
  same,
  allowed,
  state,
  signature,
  PAGE_BYTES,
  byteSize
} = require('./room-model')
const states = new Set('received working stalled done returned unfinished failed context handled'.split(' '))

class RoomMessages {
  constructor(rooms) {
    this.rooms = rooms
  }
  normalize(requestData, placeholders = new Map()) {
    const card = requestData.type === 'card'
    valid(card || requestData.type === 'text')
    const bot = requestData.senderKind === 'bot'
    fields(
      requestData,
      'id type ' + (card ? 'card' : 'text') + (bot ? ' senderBotId triggerId deviceId leaseToken replyTo' : ''),
      'origin replyTo mentions attachments senderKind' + (card ? ' assignees' : '')
    )
    valid(
      uuid(requestData.id) &&
        (requestData.senderKind === undefined || ['bot', 'human'].includes(requestData.senderKind))
    )
    if (bot)
      valid(
        word(requestData.senderBotId) &&
          uuid(requestData.triggerId) &&
          word(requestData.deviceId, 128) &&
          word(requestData.leaseToken)
      )
    if (requestData.replyTo !== undefined) valid(uuid(requestData.replyTo))
    if (requestData.origin !== undefined) {
      fields(requestData.origin, 'agent host', 'workspace botName')
      valid(Object.values(requestData.origin).every(x => word(x)))
    }
    if (requestData.attachments !== undefined)
      valid(
        Array.isArray(requestData.attachments) &&
          requestData.attachments.length <= 4 &&
          requestData.attachments.every(uuid) &&
          new Set(requestData.attachments).size === requestData.attachments.length
      )
    const normalized = { ...requestData, senderKind: requestData.senderKind ?? 'human' }
    if (card) {
      fields(requestData.card, 'title content tags', 'kind')
      valid(
        word(requestData.card.title) &&
          typeof requestData.card.content === 'string' &&
          Array.isArray(requestData.card.tags) &&
          requestData.card.tags.every(t => typeof t === 'string') &&
          [undefined, 'info', 'todo'].includes(requestData.card.kind)
      )
      assertSafeContent(requestData.card.content)
      const a = requestData.assignees === undefined ? 'all' : requestData.assignees
      valid(a === 'all' || (Array.isArray(a) && a.length && a.every(k => word(k))))
      normalized.assignees = a === 'all' ? a : [...new Set(a.map(k => placeholders.get(k) ?? k))].sort()
    } else {
      valid(typeof requestData.text === 'string' && (requestData.text.trim() || requestData.attachments?.length))
      assertSafeContent(requestData.text)
    }
    valid(requestData.mentions === undefined || Array.isArray(requestData.mentions))
    const mentions = new Map()
    for (const m of requestData.mentions ?? []) {
      valid(['all', 'human', 'bot'].includes(m?.kind))
      fields(m, m.kind === 'all' ? 'kind' : m.kind === 'human' ? 'kind id username' : 'kind id owner botName')
      const mapped = m.kind === 'all' ? m : { ...m, id: placeholders.get(m.id) ?? m.id }
      valid(Object.values(mapped).every(x => word(x)))
      const k = mapped.id ?? 'all'
      valid(!mentions.has(k) || signature(mentions.get(k)) === signature(mapped))
      mentions.set(k, mapped)
    }
    normalized.mentions = [...mentions.keys()].sort().map(k => mentions.get(k))
    normalized.attachments = requestData.attachments ?? []
    return normalized
  }
  row(id, messageId) {
    valid(uuid(messageId))
    const row = this.rooms.sql('SELECT * FROM room_messages WHERE room_id=? AND id=?').get(id, messageId)
    found(row)
    return row
  }
  view(row, owner = this.rooms.owner) {
    const rooms = this.rooms,
      m = JSON.parse(row.data)
    if (m.type === 'card') {
      const s = rooms.sql('SELECT * FROM room_card_state WHERE card_id=?').get(row.id)
      const claim = JSON.parse(s.claim)
      const mark = rooms.sql('SELECT at FROM room_card_marks WHERE card_id=? AND owner=?').get(row.id, owner)
      m.cardState = {
        close: JSON.parse(s.close),
        claim: claim?.expiresAt > rooms.now ? claim : null,
        myHandled: mark ? { at: mark.at } : null,
        statuses: rooms
          .sql('SELECT data FROM room_card_statuses WHERE card_id=? ORDER BY participant_id')
          .all(row.id)
          .map(x => JSON.parse(x.data))
      }
    }
    const pending = rooms
      .sql(
        "SELECT * FROM room_bot_triggers WHERE room_id=? AND owner=? AND message_id=? AND status IN ('pending_approval','expired') ORDER BY id"
      )
      .all(row.room_id, owner, row.id)
    if (pending.length) m.pendingBotTriggers = pending.map(t => rooms.bots.view(t))
    return m
  }
  // A caller can fit on a page while a Bot owner's private approval queue cannot.
  // Include outstanding triggers that can later expire without another message write.
  checkPage(row) {
    const base = this.view(row)
    delete base.pendingBotTriggers
    if (base.cardState) {
      const mark = this.rooms.sql('SELECT max(at) at FROM room_card_marks WHERE card_id=?').get(row.id)
      if (mark.at !== null) base.cardState.myHandled = { at: mark.at }
    }
    const approvals = new Map()
    const active = this.rooms
      .sql(
        `SELECT * FROM room_bot_triggers WHERE room_id=? AND message_id=? AND status IN
      ('pending','pending_approval','claimed','running','expired') ORDER BY owner,id`
      )
      .all(row.room_id, row.id)
    for (const t of active) {
      if (t.status !== 'running') {
        const pending = approvals.get(t.owner) ?? []
        const dto = this.rooms.bots.view(t)
        delete dto.claimedByDevice
        delete dto.leaseUntil
        pending.push({ ...dto, status: 'pending_approval' })
        approvals.set(t.owner, pending)
      }
      // A running task can time out and publish its stalled status without client input.
      if (base.cardState) {
        const statuses = base.cardState.statuses
        const stalled = {
          cardId: row.id,
          participantId: t.bot_id,
          by: t.owner,
          state: 'stalled',
          at: this.rooms.now
        }
        const prior = statuses.findIndex(s => s.participantId === t.bot_id)
        if (prior === -1) statuses.push(stalled)
        else if (byteSize(statuses[prior]) < byteSize(stalled)) statuses[prior] = stalled
      }
    }
    fits({ messages: [base], hasMore: false })
    for (const pendingBotTriggers of approvals.values())
      fits({ messages: [{ ...base, pendingBotTriggers }], hasMore: false })
  }
  list(id, requestData) {
    this.rooms.room(id)
    fields(requestData, '', 'beforeSeq afterSeq limit')
    valid(requestData.beforeSeq === undefined || requestData.afterSeq === undefined)
    const n = limit(requestData),
      forward = requestData.afterSeq !== undefined
    const boundary = queryNumber(
      forward ? requestData.afterSeq : requestData.beforeSeq,
      forward ? 0 : Number.MAX_SAFE_INTEGER
    )
    const rows = this.rooms
      .sql(
        `SELECT * FROM room_messages WHERE room_id=? AND seq ` +
          (forward ? '>' : '<') +
          ' ? ORDER BY seq ' +
          (forward ? 'ASC' : 'DESC') +
          ' LIMIT ?'
      )
      .iterate(id, boundary, n + 1)
    const messages = []
    let hasMore = false
    for (const row of rows) {
      if (messages.length === n) {
        hasMore = true
        break
      }
      const m = this.view(row)
      fits({ messages: [m], hasMore: false })
      if (byteSize({ messages: [...messages, m], hasMore: false }) > PAGE_BYTES) {
        hasMore = true
        break
      }
      messages.push(m)
    }
    if (!forward) messages.reverse()
    return { messages, hasMore }
  }
  append(id, messageId, author, type, body, messageSignature) {
    const rooms = this.rooms
    const { seq } = rooms.sql('UPDATE rooms SET last_seq=last_seq+1 WHERE id=? RETURNING last_seq seq').get(id)
    const m = { ...body, id: messageId, roomId: id, seq, at: rooms.now, from: author, type }
    rooms
      .sql('INSERT INTO room_messages VALUES(?,?,?,?,?,?,?,?)')
      .run(messageId, id, seq, author, type, rooms.now, JSON.stringify(m), messageSignature)
    return m
  }
  system(id, text) {
    const m = this.append(
      id,
      randomUUID(),
      this.rooms.owner,
      'system',
      { text, senderKind: 'human', triggerDepth: 0 },
      ''
    )
    this.rooms.store.notifyRoom(id, 'room_message', { messageId: m.id, seq: m.seq })
  }
  send(id, requestData) {
    const rooms = this.rooms
    rooms.room(id, true)
    const input = this.normalize(requestData)
    const { deviceId, leaseToken, ...immutable } = input
    const messageSignature = signature([id, rooms.owner, immutable])
    const old = rooms.sql('SELECT * FROM room_messages WHERE id=?').get(input.id)
    if (old) {
      same(old.signature === messageSignature)
      return { message: this.view(old) }
    }
    if (input.replyTo) this.row(id, input.replyTo)
    for (const m of input.mentions) {
      if (m.kind === 'all') continue
      const member = rooms.member(id, m.id)
      valid(member && Object.keys(m).every(k => m[k] === member[k]))
    }
    if (Array.isArray(input.assignees)) for (const key of input.assignees) valid(rooms.member(id, key))
    let depth = 0
    if (input.senderKind === 'bot') {
      const t = rooms.bots.trigger(input.triggerId)
      rooms.bots.holder(t, deviceId, leaseToken)
      state(
        t.status === 'running' &&
          t.room_id === id &&
          t.reply_id === input.id &&
          t.bot_id === input.senderBotId &&
          t.message_id === input.replyTo &&
          !t.reply_message_id
      )
      depth = JSON.parse(this.row(id, input.replyTo).data).triggerDepth + 1
    } else same(!rooms.sql('SELECT 1 FROM room_bot_triggers WHERE reply_id=?').get(input.id))
    const { type, origin, replyTo, senderBotId, senderKind, mentions, attachments } = input
    const payload = {
      senderKind,
      triggerDepth: depth,
      ...(senderBotId && { senderBotId }),
      ...(replyTo && { replyTo }),
      ...(origin && { origin }),
      ...(mentions.length && { mentions }),
      ...(attachments.length && { attachments }),
      ...(type === 'card' ? { card: { ...input.card, assignees: input.assignees } } : { text: input.text })
    }
    const m = this.append(id, input.id, rooms.owner, type, payload, messageSignature)
    rooms.files.bindRoom(rooms.owner, id, m.id, attachments)
    if (type === 'card')
      rooms
        .sql('INSERT INTO room_card_state(card_id,close) VALUES(?,?)')
        .run(m.id, JSON.stringify({ status: 'open' }))
    if (senderKind === 'bot') rooms.bots.replied(input.triggerId, m.id)
    else
      for (const mention of mentions)
        if (mention.kind === 'bot') rooms.bots.create(id, m.id, rooms.member(id, mention.id))
    const owners = rooms.store.members(id)
    for (const owner of owners)
      if (owner !== rooms.owner) rooms.store.preferences.arrived(owner, 'room:' + id, rooms.now)
    rooms.store.touchRoom(id)
    rooms.store.notifyRoom(id, 'room_message', { messageId: m.id, seq: m.seq }, owners)
    const row = this.row(id, m.id)
    this.checkPage(row)
    rooms.checkedRoom(id)
    return { message: this.view(row) }
  }
  card(id, messageId, action, requestData) {
    const rooms = this.rooms
    const room = rooms.room(id, true)
    const row = this.row(id, messageId)
    valid(row.type === 'card')
    const message = this.view(row)
    let changed = true
    if (action === 'handled') {
      fields(requestData, 'handled')
      valid(typeof requestData.handled === 'boolean')
      const result = requestData.handled
        ? rooms.sql('INSERT OR IGNORE INTO room_card_marks VALUES(?,?,?)').run(messageId, rooms.owner, rooms.now)
        : rooms.sql('DELETE FROM room_card_marks WHERE card_id=? AND owner=?').run(messageId, rooms.owner)
      changed = !!result.changes
    } else if (['close', 'reopen'].includes(action)) {
      fields(requestData, 'action')
      const a = message.card.assignees
      allowed(
        a === 'all' ||
          row.author === rooms.owner ||
          a.some(k => {
            const m = rooms.member(id, k)
            return m?.username === rooms.owner || m?.owner === rooms.owner
          }) ||
          (action === 'reopen' && room.created_by === rooms.owner)
      )
      const close = message.cardState.close
      const status = action === 'close' ? 'closed' : 'open',
        prefix = action === 'close' ? 'closed' : 'reopened'
      changed = close.status !== status
      if (changed)
        rooms
          .sql('UPDATE room_card_state SET close=?,claim=NULL WHERE card_id=?')
          .run(
            JSON.stringify({ ...close, status, [prefix + 'By']: rooms.owner, [prefix + 'At']: rooms.now }),
            messageId
          )
    } else if (action === 'claim' || action === 'release') {
      fields(requestData, 'action agent host')
      valid(word(requestData.agent) && word(requestData.host))
      const c = message.cardState.claim
      ensure(
        !c || (c.by === rooms.owner && c.host === requestData.host && c.agent === requestData.agent),
        409,
        'claim_conflict',
        'Lease is already held.'
      )
      if (action === 'claim') state(message.cardState.close.status === 'open')
      changed = action === 'claim' || !!c
      if (changed)
        rooms
          .sql('UPDATE room_card_state SET claim=? WHERE card_id=?')
          .run(
            action === 'release'
              ? null
              : JSON.stringify({
                  by: rooms.owner,
                  agent: requestData.agent,
                  host: requestData.host,
                  at: rooms.now,
                  expiresAt: rooms.now + 600000
                }),
            messageId
          )
    } else {
      valid(action === 'status')
      fields(requestData, 'action state', 'botId agent host workspaceName note')
      const { action: ignored, botId, ...details } = requestData
      valid(
        states.has(requestData.state) &&
          Object.values(details).every(v => typeof v === 'string') &&
          (requestData.note === undefined || [...requestData.note].length <= 500)
      )
      if (botId !== undefined) {
        valid(word(botId))
        allowed(rooms.member(id, botId)?.owner === rooms.owner)
      }
      const participant = botId ?? human(rooms.owner)
      const prior = message.cardState.statuses.find(s => s.participantId === participant)
      const value = { ...details, participantId: participant, by: rooms.owner, cardId: messageId }
      changed = !prior || signature({ ...value, at: prior.at }) !== signature(prior)
      if (changed)
        rooms
          .sql('INSERT OR REPLACE INTO room_card_statuses VALUES(?,?,?)')
          .run(messageId, participant, JSON.stringify({ ...value, at: rooms.now }))
    }
    if (changed) {
      rooms.store.touchRoom(id)
      rooms.store.notifyRoom(
        id,
        'room_card_state',
        { cardId: messageId },
        action === 'handled' ? [rooms.owner] : undefined
      )
    }
    if (changed) this.checkPage(row)
    return { message: this.view(row) }
  }
}
module.exports = { RoomMessages }
