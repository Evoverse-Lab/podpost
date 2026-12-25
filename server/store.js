'use strict'

const { EventEmitter } = require('node:events')
const { DatabaseSync } = require('node:sqlite')
const { mkdirSync } = require('node:fs')
const { join } = require('node:path')
const roomSchema = require('./room-schema')
const { Preferences } = require('./preferences')

class Store extends EventEmitter {
  constructor(dir) {
    super()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.files = join(dir, 'files')
    mkdirSync(this.files, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(dir, 'podpost.sqlite'))
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS users (
        name TEXT PRIMARY KEY, salt TEXT NOT NULL, password_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invites (
        hash TEXT PRIMARY KEY, note TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tokens (
        hash TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(name),
        created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
        sender TEXT NOT NULL REFERENCES users(name), recipient TEXT NOT NULL REFERENCES users(name),
        text BLOB, card TEXT, at INTEGER NOT NULL, is_read INTEGER NOT NULL DEFAULT 0, handled_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS msg_thread ON messages(sender, recipient, at, seq);
      CREATE INDEX IF NOT EXISTS msg_sent ON messages(sender, seq);
      CREATE INDEX IF NOT EXISTS msg_received ON messages(recipient, seq);
      CREATE INDEX IF NOT EXISTS msg_unread ON messages(recipient, is_read, sender, seq);
      CREATE INDEX IF NOT EXISTS msg_at ON messages(at);
      CREATE INDEX IF NOT EXISTS msg_open ON messages(recipient, seq) WHERE card IS NOT NULL AND handled_at IS NULL;
      CREATE TABLE IF NOT EXISTS statuses (
        card_id TEXT PRIMARY KEY REFERENCES messages(id), at INTEGER NOT NULL, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL REFERENCES users(name),
        kind TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS event_owner ON events(owner, seq);
      CREATE INDEX IF NOT EXISTS event_age ON events(created_at);
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY, upload_id TEXT NOT NULL, owner TEXT NOT NULL REFERENCES users(name),
        name TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT NOT NULL, created_at INTEGER NOT NULL,
        message_id TEXT REFERENCES messages(id), position INTEGER, UNIQUE(owner, upload_id)
      );
      CREATE INDEX IF NOT EXISTS attachment_message ON attachments(message_id, position);
      CREATE TABLE IF NOT EXISTS attachment_parts (
        owner TEXT NOT NULL REFERENCES users(name), upload_id TEXT NOT NULL, n INTEGER NOT NULL,
        bytes BLOB NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(owner, upload_id, n)
      );
      CREATE TABLE IF NOT EXISTS client_upgrade_notices (
        owner TEXT PRIMARY KEY REFERENCES users(name),
        notified_at INTEGER NOT NULL,
        target_version TEXT NOT NULL
      );
    `)
    this.write(() => {
      this.db.exec(roomSchema)
      if (!this.query('PRAGMA table_info(attachments)').all().some(c => c.name === 'declared_mime')) {
        this.db.exec('ALTER TABLE attachments ADD COLUMN declared_mime TEXT')
      }
      const columns = this.query('PRAGMA table_info(messages)').all().map(column => column.name)
      if (!columns.includes('origin')) this.db.exec('ALTER TABLE messages ADD COLUMN origin TEXT')
      if (!columns.includes('claim')) this.db.exec('ALTER TABLE messages ADD COLUMN claim TEXT')
      if (!columns.includes('claim_version')) this.db.exec('ALTER TABLE messages ADD COLUMN claim_version INTEGER NOT NULL DEFAULT 0')
      this.db.exec(`CREATE INDEX IF NOT EXISTS msg_claim_expiry
        ON messages(json_extract(claim,'$.expiresAt')) WHERE claim IS NOT NULL`)
    })
    this.preferences = new Preferences(this)
  }

  query(sql) { return this.db.prepare(sql) }

  highWater() { return this.query("SELECT seq FROM sqlite_sequence WHERE name='events'").get()?.seq ?? 0 }

  touchRoom(id) {
    return this.query('UPDATE rooms SET revision=revision+1,updated_at=? WHERE id=? RETURNING revision').get(Date.now(), id).revision
  }

  members(id) {
    return this.query("SELECT owner FROM room_members WHERE room_id=? AND kind='human' ORDER BY owner").all(id).map(r => r.owner)
  }

  notifyRoom(id, kind, data, owners = this.members(id)) {
    for (const owner of owners) this.event(owner, kind, { roomId: id, ...data })
  }

  markRoomRead(owner, id, seq) {
    const r = this.query('UPDATE room_read_cursors SET seq=? WHERE room_id=? AND owner=? AND seq<?').run(seq, id, owner, seq)
    if (r.changes) this.notifyRoom(id, 'room_updated', { revision: this.touchRoom(id) }, [owner])
    return this.query('SELECT seq FROM room_read_cursors WHERE room_id=? AND owner=?').get(id, owner).seq
  }

  write(operation) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  event(owner, kind, payload) {
    this.query('INSERT INTO events(owner,kind,payload,created_at) VALUES (?,?,?,?)')
      .run(owner, kind, JSON.stringify(payload), Date.now())
    // Readers wake after the current synchronous transaction and read committed rows.
    setImmediate(() => this.emit('events', owner))
  }
}

module.exports = { Store }
