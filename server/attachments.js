'use strict'

const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const { extname, join } = require('node:path')
const { pipeline } = require('node:stream/promises')
const { ensure, identifier } = require('./http')
const { fields, uuid, valid, found } = require('./room-model')

const PART = 512 * 1024
const MAX_FILE = 30_000_000
const DAY = 86400_000
const MIME = new Map(Object.entries({
  png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', pdf: 'application/pdf', zip: 'application/zip', txt: 'text/plain',
  md: 'text/markdown', csv: 'text/csv', json: 'application/json',
}))
const MIME_FORMAT = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/

// Any file type is accepted; the stored type comes from the extension so downloads never trust client MIME.
function metadata({ name, size, mime }) {
  ensure(typeof name === 'string' && name.length && Buffer.byteLength(name) <= 255 &&
    !/[\\/\u0000-\u001f\u007f]/.test(name) && name.isWellFormed(), 400, 'invalid_filename', 'Invalid filename.')
  ensure(Number.isSafeInteger(size) && size >= 0, 400, 'invalid_size', 'Invalid file size.')
  ensure(size <= MAX_FILE, 413, 'file_too_large', 'Maximum file size is 30 MB.')
  ensure(typeof mime === 'string' && MIME_FORMAT.test(mime), 400, 'invalid_mime', 'Expected a type/subtype MIME string.')
  return { name, size, mime: MIME.get(extname(name).slice(1).toLowerCase()) || 'application/octet-stream' }
}

class Attachments {
  constructor(store) { this.store = store }

  put(owner, uploadId, index, data) {
    identifier(uploadId)
    const n = Number(index)
    ensure(/^(0|[1-9][0-9]*)$/.test(index) && Number.isSafeInteger(n) && n * PART < MAX_FILE &&
      data.length > 0 && data.length <= PART && n * PART + data.length <= MAX_FILE,
    400, 'invalid_part', 'Part number or length is invalid.')
    return this.store.write(() => {
      ensure(!this.store.query('SELECT 1 FROM attachments WHERE owner=? AND upload_id=?').get(owner, uploadId),
        409, 'already_committed', 'Upload has already been committed.')
      const result = this.store.query(`INSERT INTO attachment_parts VALUES (?,?,?,?,?)
        ON CONFLICT(owner,upload_id,n) DO UPDATE SET at=excluded.at
        WHERE attachment_parts.bytes=excluded.bytes`).run(owner, uploadId, n, data, Date.now())
      ensure(result.changes, 409, 'part_conflict', 'This part already contains different bytes.')
      return { ok: true }
    })
  }

  commit(owner, input) {
    fields(input, 'uploadId name size mime', 'roomId messageId')
    const { roomId, messageId } = input
    valid((roomId === undefined && messageId === undefined) || (uuid(roomId) && uuid(messageId)))
    const uploadId = identifier(input.uploadId)
    const { name, size, mime } = metadata(input)
    let created
    try {
      return this.store.write(() => {
        if (roomId && this.store.query('SELECT 1 FROM rooms WHERE id=?').get(roomId)) this.checkRoom(owner, roomId)
        const previous = this.store.query('SELECT id,name,size,mime,declared_mime FROM attachments WHERE owner=? AND upload_id=?')
          .get(owner, uploadId)
        if (previous) {
          const binding = this.binding(previous.id)
          ensure(previous.name === name && previous.size === size && previous.mime === mime &&
            (previous.declared_mime === null || previous.declared_mime === input.mime) &&
            binding?.room_id === roomId && binding?.target_message_id === messageId,
            409, 'upload_conflict', 'Upload metadata has changed.')
          return { id: previous.id, name, size, mime }
        }
        const id = randomUUID()
        const path = join(this.store.files, id)
        const fd = fs.openSync(path, 'wx', 0o600)
        created = path
        try {
          let offset = 0
          const parts = this.store.query('SELECT n,bytes FROM attachment_parts WHERE owner=? AND upload_id=? ORDER BY n')
          for (const part of parts.iterate(owner, uploadId)) {
            ensure(part.n * PART === offset && part.bytes.length === Math.min(PART, size - offset),
              409, 'incomplete_upload', 'Part sequence or size is incorrect.')
            fs.writeFileSync(fd, part.bytes)
            offset += part.bytes.length
          }
          ensure(offset === size, 409, 'incomplete_upload', 'Missing upload parts.')
          fs.fsyncSync(fd)
        } finally { fs.closeSync(fd) }
        // Persist the directory entry before SQLite publishes its metadata.
        const dir = fs.openSync(this.store.files, 'r')
        try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) }
        this.store.query('INSERT INTO attachments(id,upload_id,owner,name,size,mime,created_at,declared_mime) VALUES (?,?,?,?,?,?,?,?)')
          .run(id, uploadId, owner, name, size, mime, Date.now(), input.mime)
        this.store.query('DELETE FROM attachment_parts WHERE owner=? AND upload_id=?').run(owner, uploadId)
        if (roomId) this.store.query('INSERT INTO room_attachment_bindings(attachment_id,room_id,target_message_id) VALUES(?,?,?)').run(id, roomId, messageId)
        return { id, name, size, mime }
      })
    } catch (error) {
      if (created) fs.rmSync(created, { force: true })
      throw error
    }
  }

  bind(owner, messageId, files) {
    ensure(Array.isArray(files), 400, 'invalid_files', 'Expected a list of attachment references.')
    return files.map((file, position) => {
      const id = identifier(file?.id)
      const row = this.store.query('SELECT * FROM attachments WHERE id=?').get(id)
      ensure(row, 404, 'attachment_not_found', 'Unknown attachment.')
      ensure(row.owner === owner, 403, 'forbidden', 'Attachment belongs to another user.')
      ensure(!row.message_id && !this.binding(id), 409, 'attachment_bound', 'Attachment is already bound.')
      this.store.query('UPDATE attachments SET message_id=?,position=? WHERE id=?').run(messageId, position, id)
      return { id, name: row.name, size: row.size, mime: row.mime }
    })
  }

  binding(id) { return this.store.query('SELECT * FROM room_attachment_bindings WHERE attachment_id=?').get(id) }

  checkRoom(owner, roomId) {
    found(this.store.query(`SELECT 1 FROM room_members m JOIN rooms r ON m.room_id=r.id
      WHERE r.id=? AND r.dissolved_at IS NULL AND m.owner=? AND m.kind='human'`).get(roomId, owner))
  }

  bindRoom(owner, roomId, messageId, ids) {
    valid(Array.isArray(ids) && ids.length <= 4 && ids.every(uuid) && new Set(ids).size === ids.length)
    let total = 0
    for (const [position, id] of ids.entries()) {
      const file = this.store.query('SELECT owner,size FROM attachments WHERE id=?').get(id)
      const binding = this.binding(id)
      found(file?.owner === owner && binding?.room_id === roomId && binding.target_message_id === messageId)
      ensure(!binding.bound_message_id, 409, 'attachment_bound', 'Attachment is already bound.')
      total += file.size
      ensure(total <= MAX_FILE, 413, 'file_too_large', 'Attachments exceed 30 MB.')
      this.store.query('UPDATE room_attachment_bindings SET bound_message_id=?, position=? WHERE attachment_id=?').run(messageId, position, id)
    }
  }

  list(messageId) {
    return this.store.query('SELECT id,name,size,mime FROM attachments WHERE message_id=? ORDER BY position').all(messageId)
  }

  info(owner, id) {
    const row = this.store.query(`SELECT a.owner,m.recipient,a.name,a.size,a.mime FROM attachments a
      LEFT JOIN messages m ON m.id=a.message_id WHERE a.id=?`).get(identifier(id))
    ensure(row, 404, 'attachment_not_found', 'Unknown attachment.')
    const binding = this.binding(id)
    if (binding) {
      found(binding.bound_message_id)
      this.checkRoom(owner, binding.room_id)
    } else ensure(owner === row.owner || owner === row.recipient, 403, 'forbidden', 'Attachment is private.')
    return { name: row.name, size: row.size, mime: row.mime }
  }

  async download(res, owner, id, part) {
    const { name, size, mime } = this.info(owner, id)
    if (part !== undefined) {
      const start = Number(part) * PART
      found(/^(0|[1-9]\d*)$/.test(part) && Number.isSafeInteger(start) && start < size)
      const end = Math.min(start + PART, size) - 1
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': end - start + 1 })
      return pipeline(fs.createReadStream(join(this.store.files, id), { start, end }), res)
    }
    const fd = fs.openSync(join(this.store.files, id), 'r')
    const fallback = name.replace(/[^a-zA-Z0-9._ -]/g, '_')
    const encoded = encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))
    res.writeHead(200, {
      'Content-Type': mime, 'Content-Length': size, 'Content-Security-Policy': "sandbox; default-src 'none'",
      'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
    })
    await pipeline(fs.createReadStream(null, { fd }), res)
  }

  clean(startup = false) {
    const cutoff = Date.now() - DAY
    const expired = this.store.write(() => {
      this.store.query(`DELETE FROM attachment_parts WHERE (owner,upload_id) IN
        (SELECT owner,upload_id FROM attachment_parts GROUP BY owner,upload_id HAVING MAX(at)<?)`).run(cutoff)
      const expiredAt = Date.now() - 7 * DAY
      this.store.query(`INSERT INTO event_replay_floor SELECT owner,max(seq) FROM events WHERE created_at<? GROUP BY owner
        ON CONFLICT(owner) DO UPDATE SET expired_through=max(expired_through,excluded.expired_through)`).run(expiredAt)
      this.store.query('DELETE FROM events WHERE created_at<?').run(expiredAt)
      return this.store.query(`DELETE FROM attachments WHERE message_id IS NULL AND created_at<? AND NOT EXISTS
        (SELECT 1 FROM room_attachment_bindings b WHERE b.attachment_id=attachments.id AND b.bound_message_id IS NOT NULL) RETURNING id`).all(cutoff)
    })
    for (const { id } of expired) fs.rmSync(join(this.store.files, id), { force: true })
    // Recover files left by a process death during commit or expiry.
    if (startup) {
      for (const file of fs.readdirSync(this.store.files)) {
        if (/^[0-9a-f-]{36}$/.test(file) && !this.store.query('SELECT 1 FROM attachments WHERE id=?').get(file)) {
          fs.rmSync(join(this.store.files, file))
        }
      }
    }
  }
}

module.exports = { Attachments, PART }
