'use strict'

const { fields, valid, word, found, human, integer, uuid } = require('./room-model')
const rank = { message: 0, hide: 1, unhide: 2 }
const entry = (action, at) => ({ hidden: action === 'hide', action, at })

class Preferences {
  constructor(store) {
    this.store = store
  }
  snapshot(owner) {
    const rows = this.store
      .query(
        `SELECT p.* FROM hidden_preferences p WHERE owner=? AND
      (conversation_key LIKE 'dm:%' OR EXISTS (SELECT 1 FROM room_members m WHERE
      m.room_id=substr(p.conversation_key,6) AND m.owner=p.owner AND m.kind='human'))`
      )
      .all(owner)
    return { entries: Object.fromEntries(rows.map(row => [row.conversation_key, entry(row.action, row.at)])) }
  }
  current(owner, key) {
    return this.store
      .query('SELECT action,at FROM hidden_preferences WHERE owner=? AND conversation_key=?')
      .get(owner, key)
  }
  save(owner, key, value) {
    this.store
      .query('INSERT OR REPLACE INTO hidden_preferences VALUES(?,?,?,?)')
      .run(owner, key, value.action, value.at)
  }
  arrived(owner, key, at) {
    const old = this.current(owner, key)
    if (!old || old.action !== 'hide' || at <= old.at) return
    const value = entry('message', at)
    this.save(owner, key, value)
    this.store.event(owner, 'hidden_updated', { entries: { [key]: value } })
  }
  put(owner, body) {
    fields(body, 'entries')
    valid(body.entries && typeof body.entries === 'object' && !Array.isArray(body.entries))
    const changed = {}
    for (const [key, update] of Object.entries(body.entries)) {
      fields(update, 'action at hidden')
      valid(
        word(key, 512) &&
          typeof update.action === 'string' &&
          Object.hasOwn(rank, update.action) &&
          integer(update.at) &&
          update.hidden === (update.action === 'hide')
      )
      const dm = key.startsWith('dm:')
      const id = key.slice(dm ? 3 : 5)
      if (dm) found(id !== owner && this.store.query('SELECT 1 FROM users WHERE name=?').get(id))
      else {
        valid(key.startsWith('room:') && uuid(id))
        found(this.store.query('SELECT 1 FROM room_members WHERE room_id=? AND id=?').get(id, human(owner)))
      }
      let value = update
      if (update.hidden) {
        const last = dm
          ? this.store.query('SELECT max(at) at FROM messages WHERE sender=? AND recipient=?').get(id, owner)
          : this.store
              .query("SELECT max(at) at FROM room_messages WHERE room_id=? AND author<>? AND type<>'system'")
              .get(id, owner)
        if (last.at > update.at) value = entry('message', last.at)
      }
      const prior = this.current(owner, key)
      if (prior && (prior.at > value.at || (prior.at === value.at && rank[prior.action] >= rank[value.action])))
        continue
      this.save(owner, key, value)
      changed[key] = value
      if (update.hidden) this.markRead(owner, id, dm, update.at)
    }
    if (Object.keys(changed).length) this.store.event(owner, 'hidden_updated', { entries: changed })
    return this.snapshot(owner)
  }
  markRead(owner, id, dm, at) {
    if (dm) {
      const last = this.store
        .query('SELECT id FROM messages WHERE recipient=? AND sender=? AND at<=? ORDER BY seq DESC LIMIT 1')
        .get(owner, id, at)
      const r = this.store
        .query('UPDATE messages SET is_read=1 WHERE recipient=? AND sender=? AND at<=? AND is_read=0')
        .run(owner, id, at)
      if (r.changes)
        this.store.event(id, 'read_receipt', { threadId: owner, by: owner, upTo: last.id, at: Date.now() })
    } else {
      const { seq } = this.store
        .query('SELECT coalesce(max(seq),0) seq FROM room_messages WHERE room_id=? AND at<=?')
        .get(id, at)
      this.store.markRoomRead(owner, id, seq)
    }
  }
}
module.exports = { Preferences }
