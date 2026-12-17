'use strict'

const { once } = require('node:events')
const { ensure } = require('./http')

class Streams {
  constructor(store) {
    this.store = store
    this.clients = new Set()
    store.on('events', owner => {
      for (const client of this.clients) if (client.owner === owner) this.pump(client)
    })
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) {
        if (!client.busy && !client.res.writableNeedDrain) client.res.write(': ping\n\n')
      }
    }, 25_000)
  }

  open(req, res, { owner, hash }) {
    const last = req.headers['last-event-id']
    ensure(last === undefined || (/^\d+$/.test(last) && Number.isSafeInteger(Number(last))),
      400, 'invalid_event_id', 'Invalid Last-Event-ID.')
    const high = this.store.highWater()
    const floor = this.store.query('SELECT expired_through FROM event_replay_floor WHERE owner=?').get(owner)?.expired_through ?? 0
    const reset = last !== undefined && (Number(last) < floor || Number(last) > high)
    const seq = last === undefined || reset ? high : Number(last)
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8',
      'X-Podpost-Event-ID': String(seq),
      'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' })
    res.write(': connected\n\n')
    if (reset) res.write(`id: ${seq}\nevent: stream_reset\ndata: {"reason":"cursor_expired"}\n\n`)
    const client = { owner, hash, res, seq, busy: false, abort: new AbortController() }
    this.clients.add(client)
    res.once('close', () => {
      this.clients.delete(client)
      client.abort.abort()
    })
    this.pump(client)
  }

  async pump(client) {
    if (client.busy) return
    client.busy = true
    const { res, abort } = client
    try {
      while (!res.destroyed && !res.writableEnded) {
        const events = this.store.query('SELECT seq,kind,payload FROM events WHERE owner=? AND seq>? ORDER BY seq LIMIT 16')
          .all(client.owner, client.seq)
        if (!events.length) break
        for (const { seq, kind, payload } of events) {
          client.seq = seq
          const visible = this.visible(client.owner, seq, kind, payload)
          if (!visible) continue
          const writable = res.write(`id: ${seq}\nevent: ${kind}\ndata: ${visible}\n\n`)
          if (!writable) await once(res, 'drain', { signal: abort.signal })
          if (res.destroyed || res.writableEnded) return
        }
      }
    } catch { res.destroy() }
    finally { client.busy = false }
  }

  visible(owner, seq, kind, payload) {
    if (!kind.startsWith('room_') && kind !== 'hidden_updated') return payload
    const data = JSON.parse(payload)
    const membership = id => this.store.query("SELECT joined_after_event_seq FROM room_members WHERE room_id=? AND owner=? AND kind='human'").get(id, owner)
    if (kind === 'hidden_updated') {
      for (const key of Object.keys(data.entries)) {
        if (key.startsWith('room:') && !(membership(key.slice(5))?.joined_after_event_seq < seq)) delete data.entries[key]
      }
      return Object.keys(data.entries).length ? JSON.stringify(data) : null
    }
    const member = membership(data.roomId)
    if (!member) return kind === 'room_updated' && data.removed === true ? payload : null
    if (member.joined_after_event_seq >= seq || data.removed) return null
    if (kind === 'room_trigger' && !this.store.query(`SELECT 1 FROM room_bot_triggers t JOIN room_members m ON m.room_id=t.room_id AND m.id=t.bot_id
      JOIN rooms r ON r.id=t.room_id WHERE t.id=? AND t.owner=? AND r.dissolved_at IS NULL`).get(data.triggerId, owner)) return null
    return payload
  }

  revoke(hash) {
    for (const client of this.clients) if (client.hash === hash) client.res.destroy()
  }

  close() {
    clearInterval(this.heartbeat)
    for (const client of this.clients) client.res.destroy()
  }
}

module.exports = { Streams }
