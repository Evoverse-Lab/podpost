'use strict'

const { randomUUID, createHash, randomBytes } = require('node:crypto')
const { ensure } = require('./http')
const {
  valid,
  found,
  state,
  word,
  uuid,
  fields,
  signature,
  limit,
  parseCursor,
  keyPage
} = require('./room-model')
const statuses = 'pending pending_approval claimed running done failed rejected expired'.split(' ')
function replyId(id) {
  const ns = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex')
  const bytes = createHash('sha1')
    .update(ns)
    .update('podpost:lite:trigger-reply:' + id)
    .digest()
  bytes[6] = (bytes[6] & 15) | 80
  bytes[8] = (bytes[8] & 63) | 128
  const s = bytes.subarray(0, 16).toString('hex')
  return [s.slice(0, 8), s.slice(8, 12), s.slice(12, 16), s.slice(16, 20), s.slice(20)].join('-')
}
const errorDigest = s => createHash('sha256').update(s).digest('hex')
class RoomBots {
  constructor(rooms) {
    this.rooms = rooms
  }
  settings(requestData) {
    if (requestData !== undefined) {
      fields(requestData, 'autoTrigger')
      valid(typeof requestData.autoTrigger === 'boolean')
      this.rooms
        .sql('INSERT OR REPLACE INTO room_bot_settings VALUES(?,?)')
        .run(this.rooms.owner, Number(requestData.autoTrigger))
    }
    const row = this.rooms.sql('SELECT auto_trigger FROM room_bot_settings WHERE owner=?').get(this.rooms.owner)
    return { autoTrigger: row ? !!row.auto_trigger : true }
  }
  presence(id) {
    const online = Object.create(null)
    const registered = new Map(
      this.rooms
        .members(id)
        .filter(member => member.kind === 'bot')
        .map(member => [member.id, member])
    )
    const devices = this.rooms
      .sql(
        `SELECT d.owner,d.device_id,d.bots FROM room_presence_devices d
      JOIN room_members m ON m.owner=d.owner AND m.kind='human'
      WHERE m.room_id=? ORDER BY d.owner,d.device_id`
      )
      .all(id)
    for (const device of devices) {
      const entry = (online[device.owner] ??= { devices: 0, bots: new Set() })
      entry.devices++
      for (const advertised of JSON.parse(device.bots)) {
        const bot = registered.get('bot:' + device.owner + ':' + advertised.hostKey)
        if (
          bot &&
          bot.botName === advertised.name &&
          bot.agent === advertised.agent &&
          (bot.host.kind !== 'local' || bot.host.deviceId === device.device_id)
        )
          entry.bots.add(advertised.hostKey)
      }
    }
    for (const entry of Object.values(online)) entry.bots = [...entry.bots].sort()
    return { online }
  }
  presenceChange(owners, mutate) {
    const rooms = new Map()
    for (const owner of owners)
      for (const { id } of this.rooms
        .sql(
          `SELECT r.id FROM rooms r JOIN room_members m ON m.room_id=r.id
      WHERE m.kind='human' AND m.owner=? AND r.dissolved_at IS NULL`
        )
        .all(owner)) {
        if (!rooms.has(id)) rooms.set(id, signature(this.presence(id)))
      }
    mutate()
    for (const [id, before] of rooms)
      if (before !== signature(this.presence(id))) this.rooms.store.notifyRoom(id, 'room_presence', {})
  }
  heartbeat(requestData) {
    const rooms = this.rooms
    fields(requestData, 'deviceId bots')
    valid(word(requestData.deviceId, 128) && Array.isArray(requestData.bots) && requestData.bots.length <= 100)
    for (const b of requestData.bots) {
      fields(b, 'name hostKey agent')
      valid(word(b.name) && word(b.hostKey) && word(b.agent))
    }
    valid(new Set(requestData.bots.map(b => b.hostKey)).size === requestData.bots.length)
    const expiresAt = rooms.now + 90000
    this.presenceChange([rooms.owner], () =>
      rooms
        .sql('INSERT OR REPLACE INTO room_presence_devices VALUES(?,?,?,?)')
        .run(rooms.owner, requestData.deviceId, JSON.stringify(requestData.bots), expiresAt)
    )
    return { ok: true, expiresAt }
  }
  expirePresence() {
    const owners = this.rooms
      .sql('SELECT DISTINCT owner FROM room_presence_devices WHERE expires_at<=?')
      .all(this.rooms.now)
    if (owners.length)
      this.presenceChange(
        owners.map(x => x.owner),
        () => this.rooms.sql('DELETE FROM room_presence_devices WHERE expires_at<=?').run(this.rooms.now)
      )
  }
  create(roomId, messageId, bot) {
    const rooms = this.rooms
    const { n } = rooms
      .sql(
        'SELECT count(*) n FROM room_bot_triggers WHERE room_id=? AND bot_id=? AND automatic=1 AND created_at>?'
      )
      .get(roomId, bot.id, rooms.now - 60000)
    const automatic = (bot.autoTrigger || bot.owner === rooms.owner) && n < 5
    const id = randomUUID()
    rooms
      .sql(
        `INSERT INTO room_bot_triggers(id,room_id,message_id,bot_id,owner,requested_by,status,created_at,updated_at,window_start,automatic,reply_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        id,
        roomId,
        messageId,
        bot.id,
        bot.owner,
        rooms.owner,
        automatic ? 'pending' : 'pending_approval',
        rooms.now,
        rooms.now,
        rooms.now,
        Number(automatic),
        replyId(id)
      )
    rooms.store.notifyRoom(roomId, 'room_trigger', { triggerId: id }, [bot.owner])
  }
  view(trigger) {
    const result = {
      id: trigger.id,
      roomId: trigger.room_id,
      messageId: trigger.message_id,
      botId: trigger.bot_id,
      owner: trigger.owner,
      requestedBy: trigger.requested_by,
      status: trigger.status,
      createdAt: trigger.created_at,
      updatedAt: trigger.updated_at
    }
    if (trigger.claimed_by_device) result.claimedByDevice = trigger.claimed_by_device
    if (trigger.lease_until !== null) result.leaseUntil = trigger.lease_until
    if (trigger.reply_message_id) result.replyMessageId = trigger.reply_message_id
    if (trigger.error)
      result.error = trigger.error.startsWith('error:') ? 'Agent execution failed.' : trigger.error
    return result
  }
  trigger(id) {
    const rooms = this.rooms
    valid(uuid(id))
    const trigger = rooms
      .sql(
        `SELECT t.* FROM room_bot_triggers t JOIN room_members b ON b.room_id=t.room_id AND b.id=t.bot_id AND b.owner=t.owner
      JOIN room_members m ON m.room_id=t.room_id AND m.kind='human' AND m.owner=t.owner JOIN rooms r ON r.id=t.room_id
      WHERE t.id=? AND t.owner=? AND r.dissolved_at IS NULL`
      )
      .get(id, rooms.owner)
    found(trigger)
    return trigger
  }
  change(trigger, values) {
    const rooms = this.rooms
    const assign = Object.keys(values)
      .map(k => k + '=?')
      .join(',')
    rooms
      .sql('UPDATE room_bot_triggers SET ' + assign + ',updated_at=? WHERE id=?')
      .run(...Object.values(values), rooms.now, trigger.id)
    rooms.store.touchRoom(trigger.room_id)
    rooms.store.notifyRoom(trigger.room_id, 'room_trigger', { triggerId: trigger.id }, [trigger.owner])
  }
  replied(id, messageId) {
    this.change(this.trigger(id), { reply_message_id: messageId })
  }
  invalidate(id, botId) {
    const rows = this.rooms
      .sql(
        `SELECT * FROM room_bot_triggers WHERE room_id=? AND (? IS NULL OR bot_id=?)
      AND status IN ('pending','pending_approval','claimed','running','expired')`
      )
      .all(id, botId ?? null, botId ?? null)
    for (const trigger of rows)
      this.change(trigger, {
        status: 'failed',
        error: 'Membership ended.',
        claimed_by_device: null,
        lease_until: null,
        lease_token: null,
        attempt_id: null
      })
  }
  settle() {
    const rooms = this.rooms
    const due = rooms
      .sql(
        `SELECT * FROM room_bot_triggers WHERE (status='pending' AND window_start<=?) OR
      (status='claimed' AND lease_until<=?) OR (status='running' AND lease_until<=? AND (reply_message_id IS NOT NULL OR started_at<=?))`
      )
      .all(rooms.now - 600000, rooms.now, rooms.now, rooms.now - 1800000)
    for (const trigger of due) {
      if (trigger.status === 'running') {
        if (trigger.reply_message_id) this.change(trigger, { status: 'done', lease_until: null })
        else {
          this.change(trigger, { status: 'failed', lease_until: null, error: 'Agent timed out.' })
          if (rooms.sql('SELECT 1 FROM room_card_state WHERE card_id=?').get(trigger.message_id)) {
            const data = {
              cardId: trigger.message_id,
              participantId: trigger.bot_id,
              by: trigger.owner,
              state: 'stalled',
              at: rooms.now
            }
            rooms
              .sql('INSERT OR REPLACE INTO room_card_statuses VALUES(?,?,?)')
              .run(trigger.message_id, trigger.bot_id, JSON.stringify(data))
            rooms.store.notifyRoom(trigger.room_id, 'room_card_state', { cardId: trigger.message_id })
          }
        }
      } else
        this.change(trigger, {
          status: trigger.window_start + 600000 <= rooms.now ? 'expired' : 'pending',
          lease_token: null,
          lease_until: null,
          attempt_id: null,
          claimed_by_device: null
        })
    }
  }
  list(requestData) {
    const rooms = this.rooms
    fields(requestData, '', 'cursor limit roomId status')
    if (requestData.roomId !== undefined) rooms.room(requestData.roomId)
    if (requestData.status !== undefined) valid(statuses.includes(requestData.status))
    const scope = signature(['triggers', rooms.owner, requestData.roomId ?? '', requestData.status ?? ''])
    const pos = parseCursor(requestData.cursor, scope)
    const rows = rooms
      .sql(
        `SELECT t.* FROM room_bot_triggers t JOIN room_members b ON b.room_id=t.room_id AND b.id=t.bot_id
      JOIN room_members m ON m.room_id=t.room_id AND m.kind='human' AND m.owner=t.owner JOIN rooms r ON r.id=t.room_id
      WHERE r.dissolved_at IS NULL AND t.owner=? AND (? IS NULL OR t.room_id=?) AND (? IS NULL OR t.status=?)
      AND (? IS NULL OR (t.created_at,t.id)>(?,?)) ORDER BY t.created_at,t.id`
      )
      .iterate(
        rooms.owner,
        requestData.roomId ?? null,
        requestData.roomId ?? null,
        requestData.status ?? null,
        requestData.status ?? null,
        pos?.[0] ?? null,
        pos?.[0] ?? null,
        pos?.[1] ?? null
      )
    return keyPage(rows, trigger => this.view(trigger), 'triggers', scope, limit(requestData))
  }
  holder(trigger, device, token, terminal = false) {
    ensure(
      trigger.claimed_by_device === device &&
        trigger.lease_token === token &&
        (terminal || trigger.lease_until > this.rooms.now),
      409,
      'lease_lost',
      'Trigger lease is no longer valid.'
    )
  }
  action(id, action, requestData) {
    const rooms = this.rooms,
      trigger = this.trigger(id)
    const result = (extra = {}) => ({ ...extra, trigger: this.view(this.trigger(id)) })
    if (action === 'approve' || action === 'reject') {
      fields(requestData)
      const target = action === 'approve' ? 'pending' : 'rejected'
      if (trigger.status !== target) {
        state(['pending_approval', 'expired'].includes(trigger.status))
        this.change(trigger, { status: target, window_start: rooms.now })
      }
      return result()
    }
    if (action === 'claim') {
      fields(requestData, 'deviceId attemptId')
      valid(word(requestData.deviceId, 128) && word(requestData.attemptId, 128))
      const bot = rooms.member(trigger.room_id, trigger.bot_id)
      if (bot.host.kind === 'local' && bot.host.deviceId !== requestData.deviceId)
        return result({ granted: false })
      if (
        trigger.status === 'claimed' &&
        trigger.claimed_by_device === requestData.deviceId &&
        trigger.attempt_id === requestData.attemptId
      )
        return result({ granted: true, leaseToken: trigger.lease_token, replyId: trigger.reply_id })
      if (trigger.status !== 'pending') return result({ granted: false })
      const token = randomBytes(32).toString('base64url')
      this.change(trigger, {
        status: 'claimed',
        lease_token: token,
        claimed_by_device: requestData.deviceId,
        attempt_id: requestData.attemptId,
        lease_until: rooms.now + 300000
      })
      return result({ granted: true, leaseToken: token, replyId: trigger.reply_id })
    }
    valid(['start', 'renew', 'finish'].includes(action))
    const done = requestData.status === 'done'
    fields(
      requestData,
      'deviceId leaseToken' + (action === 'finish' ? ' status ' + (done ? 'replyMessageId' : 'error') : '')
    )
    valid(word(requestData.deviceId, 128) && word(requestData.leaseToken))
    if (action === 'finish')
      valid(
        done ? uuid(requestData.replyMessageId) : requestData.status === 'failed' && word(requestData.error, 4096)
      )
    const terminal = ['done', 'failed'].includes(trigger.status)
    this.holder(trigger, requestData.deviceId, requestData.leaseToken, action === 'finish' && terminal)
    if (action === 'finish') {
      const error = done ? null : 'error:' + errorDigest(requestData.error)
      state(done ? trigger.reply_message_id === requestData.replyMessageId : !trigger.reply_message_id)
      if (terminal) state(trigger.status === requestData.status && trigger.error === error)
      else {
        state(trigger.status === 'running')
        this.change(trigger, { status: requestData.status, error, lease_until: null })
      }
      return result()
    }
    state(trigger.status === 'claimed' || trigger.status === 'running')
    if (action === 'renew') {
      this.change(trigger, { lease_until: rooms.now + 300000 })
      return result()
    }
    if (trigger.status === 'claimed') this.change(trigger, { status: 'running', started_at: rooms.now })
    return result({ started: trigger.status === 'claimed' })
  }
}
module.exports = { RoomBots }
