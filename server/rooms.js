'use strict'

const {
  valid,
  state,
  same,
  allowed,
  found,
  word,
  uuid,
  integer,
  fields,
  signature,
  fits,
  limit,
  keyPage,
  parseCursor,
  human,
  botInput,
  botId
} = require('./room-model')
const { RoomMessages } = require('./room-messages')
const { RoomBots } = require('./room-bots')

// Request-scoped repository. The caller owns one SQLite transaction and its clock.
class Rooms {
  constructor(store, attachments, owner, now = Date.now()) {
    this.store = store
    this.files = attachments
    this.owner = owner
    this.now = now
    this.messages = new RoomMessages(this)
    this.bots = new RoomBots(this)
  }
  sql(sql) {
    return this.store.query(sql)
  }
  room(id, writable = false) {
    valid(uuid(id))
    const row = this.sql(
      `SELECT r.* FROM rooms r JOIN room_members m ON m.room_id=r.id
      WHERE r.id=? AND m.id=?`
    ).get(id, human(this.owner))
    found(row)
    if (writable) state(row.dissolved_at === null)
    return row
  }
  member(id, key) {
    const row = this.sql('SELECT data FROM room_members WHERE room_id=? AND id=?').get(id, key)
    return row && JSON.parse(row.data)
  }
  members(id) {
    return this.sql('SELECT data FROM room_members WHERE room_id=? ORDER BY joined_at,id')
      .all(id)
      .map(r => JSON.parse(r.data))
  }
  touch(id, owners) {
    const revision = this.store.touchRoom(id)
    this.store.notifyRoom(id, 'room_updated', { revision }, owners)
    return revision
  }
  summary(row) {
    const { id } = row
    const members = this.members(id)
    const myReadSeq = this.sql('SELECT seq FROM room_read_cursors WHERE room_id=? AND owner=?').get(
      id,
      this.owner
    ).seq
    const last = this.sql('SELECT data,type,at FROM room_messages WHERE room_id=? ORDER BY seq DESC LIMIT 1').get(
      id
    )
    const latestCard = this.sql(
      "SELECT data FROM room_messages WHERE room_id=? AND type='card' ORDER BY seq DESC LIMIT 1"
    ).get(id)
    const data = last && JSON.parse(last.data)
    const counters = this.sql(
      `SELECT count(*) FILTER (WHERE m.seq>?) unread,
      count(*) FILTER (WHERE m.seq>? AND EXISTS(SELECT 1 FROM json_each(m.data,'$.mentions')
        WHERE value->>'kind'='all' OR value->>'id'=?)) mentions,
      count(*) FILTER (WHERE m.type='card' AND m.data->>'$.card.kind'='todo' AND (m.data->>'$.card.assignees'='all' OR
        EXISTS(SELECT 1 FROM json_each(m.data,'$.card.assignees') a JOIN room_members p
        ON a.value=p.id WHERE p.room_id=m.room_id AND p.owner=?))) todos
      FROM room_messages m LEFT JOIN room_card_state s ON s.card_id=m.id LEFT JOIN room_card_marks h ON h.card_id=m.id AND h.owner=?
      WHERE m.room_id=? AND m.type<>'system' AND m.author<>? AND h.at IS NULL AND (s.close IS NULL OR s.close->>'status'='open')`
    ).get(myReadSeq, myReadSeq, human(this.owner), this.owner, this.owner, id, this.owner)
    const pending = this.sql(
      "SELECT 1 FROM room_bot_triggers WHERE room_id=? AND owner=? AND status='pending_approval' LIMIT 1"
    ).get(id, this.owner)
    const root =
      row.root_card_id &&
      this.sql("SELECT close->>'status' status FROM room_card_state WHERE card_id=?").get(row.root_card_id)
    return {
      id,
      roomType: row.room_type,
      name: row.name,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastMessageAt: last?.at ?? 0,
      lastSeq: row.last_seq,
      revision: row.revision,
      preview: [...(data?.text ?? data?.card?.title ?? '')].slice(0, 80).join(''),
      members,
      myReadSeq,
      unreadCount: counters.unread,
      hasUnreadMention: !!(counters.mentions || pending),
      hasPendingCard: counters.todos > 0,
      hasCards: !!latestCard,
      ...(latestCard && { lastCardTitle: JSON.parse(latestCard.data).card.title }),
      openTodoCount: counters.todos,
      ...(row.dissolved_at !== null && { dissolvedAt: row.dissolved_at }),
      ...(row.root_card_id && { rootCardId: row.root_card_id, rootCardStatus: root?.status ?? 'open' })
    }
  }
  get(id) {
    return { room: this.summary(this.room(id)) }
  }
  list(requestData) {
    fields(requestData, '', 'cursor limit roomType unreadOnly')
    valid(requestData.roomType === undefined || ['group', 'thread'].includes(requestData.roomType))
    valid(requestData.unreadOnly === undefined || ['true', 'false'].includes(requestData.unreadOnly))
    const scope = signature(['rooms', this.owner, requestData.roomType ?? '', requestData.unreadOnly === 'true'])
    const cursor = parseCursor(requestData.cursor, scope)
    const rows = this.sql(
      `SELECT r.* FROM rooms r JOIN room_members m ON m.room_id=r.id AND m.id=?
      WHERE (? IS NULL OR r.room_type=?) AND (? IS NULL OR (r.created_at,r.id)<(?,?)) ORDER BY r.created_at DESC,r.id DESC`
    ).iterate(
      human(this.owner),
      requestData.roomType ?? null,
      requestData.roomType ?? null,
      cursor?.[0] ?? null,
      cursor?.[0] ?? null,
      cursor?.[1] ?? null
    )
    return keyPage(
      rows,
      r => {
        const room = this.summary(r)
        return requestData.unreadOnly === 'true' && !room.unreadCount ? null : room
      },
      'rooms',
      scope,
      limit(requestData)
    )
  }
  add(id, owner, bot, creator = false) {
    const key = bot ? botId(owner, bot) : human(owner)
    if (this.member(id, key)) return false
    const joinedAt = this.now
    const data = bot
      ? { ...bot, autoTrigger: bot.autoTrigger ?? this.bots.settings().autoTrigger, kind: 'bot', owner }
      : { kind: 'human', username: owner, role: creator ? 'creator' : 'member' }
    const member = { ...data, id: key, addedBy: this.owner, joinedAt }
    this.sql('INSERT INTO room_members VALUES(?,?,?,?,?,?,?)').run(
      id,
      key,
      owner,
      data.kind,
      joinedAt,
      this.store.highWater(),
      JSON.stringify(member)
    )
    if (!bot) this.sql('INSERT INTO room_read_cursors SELECT id,?,last_seq FROM rooms WHERE id=?').run(owner, id)
    return true
  }
  users(users) {
    valid(Array.isArray(users))
    for (const u of users) valid(word(u) && this.sql('SELECT 1 FROM users WHERE name=?').get(u))
    return [...new Set(users)].sort()
  }
  create(requestData) {
    const thread = requestData.roomType === 'thread'
    fields(
      requestData,
      thread ? 'roomId roomType usernames rootCard' : 'roomId roomType usernames name',
      thread ? 'name bots deviceId' : 'bots'
    )
    valid(
      uuid(requestData.roomId) &&
        (thread || requestData.roomType === 'group') &&
        (requestData.bots === undefined || Array.isArray(requestData.bots))
    )
    if (requestData.deviceId !== undefined) valid(word(requestData.deviceId, 128))
    const id = requestData.roomId
    valid(Array.isArray(requestData.usernames))
    const users = this.users([...requestData.usernames, this.owner])
    const bots = new Map(),
      placeholders = new Map()
    for (const input of requestData.bots ?? []) {
      const bot = botInput(input, thread ? requestData.deviceId : undefined),
        key = botId(this.owner, bot)
      valid(!bots.has(key) || signature(bots.get(key)) === signature(bot))
      bots.set(key, bot)
      if (input.host.kind === 'local' && !input.host.deviceId) placeholders.set(botId(this.owner, input), key)
    }
    let root
    if (thread) {
      fields(requestData.rootCard, 'id card', 'assignees mentions attachments')
      root = this.messages.normalize({ ...requestData.rootCard, type: 'card' }, placeholders)
    }
    const name =
      thread && requestData.name === undefined ? [...root.card.title].slice(0, 40).join('') : requestData.name
    valid(word(name) && [...name].length <= 40)
    const creation = signature({
      creator: this.owner,
      roomType: requestData.roomType,
      name,
      users,
      bots: Object.fromEntries(bots),
      root
    })
    const old = this.sql('SELECT * FROM rooms WHERE id=?').get(id)
    if (old) {
      same(old.creation_signature === creation)
      this.room(id)
      return this.get(id)
    }
    if (root) same(!this.sql('SELECT 1 FROM room_messages WHERE id=?').get(root.id))
    this.sql(
      'INSERT INTO rooms(id,room_type,name,created_by,created_at,updated_at,root_card_id,creation_signature) VALUES(?,?,?,?,?,?,?,?)'
    ).run(id, requestData.roomType, name, this.owner, this.now, this.now, root?.id ?? null, creation)
    for (const u of users) this.add(id, u, null, u === this.owner)
    for (const bot of bots.values()) this.add(id, this.owner, bot)
    this.touch(id)
    if (Object.keys(this.bots.presence(id).online).length) this.store.notifyRoom(id, 'room_presence', {})
    if (root) this.messages.send(id, root)
    return this.checkedRoom(id)
  }
  checkedRoom(id) {
    const result = this.get(id)
    fits({ rooms: [result.room], nextCursor: 'x'.repeat(512) })
    return result
  }
  patch(id, requestData) {
    const row = this.room(id, true)
    if ('name' in requestData) {
      fields(requestData, 'name')
      valid(word(requestData.name) && [...requestData.name].length <= 40)
      if (row.name !== requestData.name) {
        this.sql('UPDATE rooms SET name=? WHERE id=?').run(requestData.name, id)
        this.touch(id)
      }
    } else if ('convert' in requestData) {
      fields(requestData, 'convert')
      valid(requestData.convert === true)
      allowed(row.created_by === this.owner)
      if (row.room_type !== 'group') {
        this.sql("UPDATE rooms SET room_type='group',root_card_id=NULL WHERE id=?").run(id)
        this.touch(id)
      }
    } else {
      fields(requestData, 'botId autoTrigger')
      valid(typeof requestData.autoTrigger === 'boolean' && word(requestData.botId))
      const bot = this.member(id, requestData.botId)
      found(bot?.kind === 'bot')
      allowed(bot.owner === this.owner)
      if (bot.autoTrigger !== requestData.autoTrigger) {
        bot.autoTrigger = requestData.autoTrigger
        this.sql('UPDATE room_members SET data=? WHERE room_id=? AND id=?').run(
          JSON.stringify(bot),
          id,
          requestData.botId
        )
        this.touch(id)
      }
    }
    return this.checkedRoom(id)
  }
  invite(id, requestData) {
    this.room(id, true)
    const presence = signature(this.bots.presence(id))
    let changed = false
    if ('usernames' in requestData) {
      fields(requestData, 'usernames')
      for (const u of this.users(requestData.usernames)) if (this.add(id, u)) changed = true
    } else {
      fields(requestData, 'bot')
      changed = this.add(id, this.owner, botInput(requestData.bot))
    }
    if (changed) {
      this.touch(id)
      if (presence !== signature(this.bots.presence(id))) this.store.notifyRoom(id, 'room_presence', {})
    }
    return this.checkedRoom(id)
  }
  dissolve(id) {
    this.sql('UPDATE rooms SET dissolved_at=? WHERE id=?').run(this.now, id)
    this.sql(
      'UPDATE room_card_state SET claim=NULL WHERE card_id IN (SELECT id FROM room_messages WHERE room_id=?)'
    ).run(id)
    this.bots.invalidate(id)
    this.messages.system(id, '房间已解散')
    this.touch(id)
    return { ok: true }
  }
  remove(id, memberId) {
    const row = this.room(id, true)
    const presence = signature(this.bots.presence(id))
    const member = this.member(id, memberId)
    found(member)
    const self = memberId === human(this.owner)
    if (member.kind === 'bot') {
      allowed(member.owner === this.owner)
      this.bots.invalidate(id, memberId)
      this.sql('DELETE FROM room_members WHERE room_id=? AND id=?').run(id, memberId)
    } else {
      allowed(self || row.created_by === this.owner)
      const u = member.username
      for (const bot of this.sql("SELECT id FROM room_members WHERE room_id=? AND owner=? AND kind='bot'").all(
        id,
        u
      ))
        this.bots.invalidate(id, bot.id)
      this.sql('DELETE FROM room_members WHERE room_id=? AND owner=?').run(id, u)
      this.sql('DELETE FROM room_read_cursors WHERE room_id=? AND owner=?').run(id, u)
      this.sql('DELETE FROM hidden_preferences WHERE owner=? AND conversation_key=?').run(u, 'room:' + id)
      this.sql(
        `UPDATE room_card_state SET claim=NULL WHERE claim->>'by'=? AND card_id IN
        (SELECT id FROM room_messages WHERE room_id=?)`
      ).run(u, id)
      if (row.created_by === u) {
        const next = this.sql(
          "SELECT owner FROM room_members WHERE room_id=? AND kind='human' ORDER BY joined_at,owner LIMIT 1"
        ).get(id)
        if (next) {
          this.sql('UPDATE rooms SET created_by=? WHERE id=?').run(next.owner, id)
          this.sql("UPDATE room_members SET data=json_set(data,'$.role','creator') WHERE room_id=? AND id=?").run(
            id,
            human(next.owner)
          )
          this.messages.system(id, '创建人已变更为 ' + next.owner)
        } else this.dissolve(id)
      }
    }
    if (presence !== signature(this.bots.presence(id))) this.store.notifyRoom(id, 'room_presence', {})
    const revision = this.touch(id)
    if (member.kind === 'human')
      this.store.event(member.username, 'room_updated', { roomId: id, revision, removed: true })
    return self ? { ok: true } : this.get(id)
  }
  read(id, requestData) {
    const room = this.room(id, true)
    fields(requestData, 'upToSeq')
    valid(integer(requestData.upToSeq) && requestData.upToSeq <= room.last_seq)
    return { myReadSeq: this.store.markRoomRead(this.owner, id, requestData.upToSeq) }
  }
}
module.exports = { Rooms }
