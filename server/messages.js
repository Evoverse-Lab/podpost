'use strict'

const { isDeepStrictEqual } = require('node:util')
const { ApiError, ensure, identifier, assertSafeContent } = require('./http')

const LIMIT = 64 * 1024
const LEASE_MS = 10 * 60_000
const { capabilities } = require('./room-model')

function agentIdentity(input) {
  const { agent, host } = input ?? {}
  ensure(typeof agent === 'string' && agent.trim() && typeof host === 'string' && host.trim(),
    400, 'invalid_agent', 'Expected an agent and host.')
  return { agent, host }
}

function origin(value) {
  if (value === undefined) return null
  const identity = agentIdentity(value)
  ensure(value.workspace === undefined || typeof value.workspace === 'string', 400, 'invalid_origin', 'Invalid workspace.')
  return JSON.stringify({ ...identity, workspace: value.workspace })
}

function activeClaim(row, now) {
  const claim = JSON.parse(row.claim)
  return claim && claim.expiresAt > now ? claim : null
}

function content({ text, card }) {
  if (text !== undefined) {
    ensure(typeof text === 'string', 400, 'invalid_text', 'Expected a text string.')
    ensure(Buffer.byteLength(text) <= LIMIT, 413, 'text_too_large', 'Text exceeds 64 KiB.')
    assertSafeContent(text)
  }
  if (card === undefined) return { text: text ?? null, card: null }
  ensure(card && typeof card.title === 'string' && typeof card.content === 'string' &&
    Array.isArray(card.tags) && card.tags.every(tag => typeof tag === 'string') &&
    (card.kind === undefined || ['info', 'todo'].includes(card.kind)), 400, 'invalid_card', 'Invalid card.')
  assertSafeContent(card.content)
  const serialized = JSON.stringify(card)
  ensure(Buffer.byteLength(serialized) <= LIMIT, 413, 'card_too_large', 'Card exceeds 64 KiB.')
  return { text: text ?? null, card: serialized }
}

class Messages {
  constructor(store, attachments) {
    this.store = store
    this.attachments = attachments
  }

  me(owner) {
    const { unread } = this.store.query('SELECT count(*) unread FROM messages WHERE recipient=? AND is_read=0').get(owner)
    const peers = this.store.query(`SELECT name, max(
      coalesce((SELECT max(at) FROM messages WHERE sender=? AND recipient=name),0),
      coalesce((SELECT max(at) FROM messages WHERE sender=name AND recipient=?),0)
    ) at FROM users WHERE name<>? ORDER BY at DESC,name`).all(owner, owner, owner)
    return { username: owner, unread, peers, capabilities }
  }

  shape(row, owner, attachmentIds) {
    const mine = row.sender === owner
    const message = { id: row.id, threadId: mine ? row.recipient : row.sender, from: row.sender, to: row.recipient,
      type: row.card === null ? 'text' : 'card', at: row.at, read: Boolean(row.is_read) }
    if (row.text !== null) message.text = Buffer.from(row.text).toString('utf8')
    if (row.card !== null) message.card = JSON.parse(row.card)
    if (row.origin !== null) message.origin = JSON.parse(row.origin)
    if (!mine && row.card !== null) {
      const claim = activeClaim(row, Date.now())
      if (row.claim_version) message.claimVersion = row.claim_version
      message.claim = claim && { agent: claim.agent, host: claim.host, expiresAt: claim.expiresAt }
    }
    if (attachmentIds.length) message.attachments = attachmentIds
    if (!mine && row.handled_at !== null) message.handled = { at: row.handled_at }
    if (mine && row.status) message.remoteStatus = JSON.parse(row.status)
    return message
  }

  page(owner, params) {
    const open = params.get('inbox') === 'open'
    const requested = Number(params.get('limit') ?? (open ? 20 : 50))
    const limit = open ? Math.min(requested, 100) : requested
    ensure(Number.isSafeInteger(requested) && requested > 0,
      400, 'invalid_limit', 'Limit must be a positive integer.')
    const scope = open ? 'm.recipient=? AND m.card IS NOT NULL AND m.handled_at IS NULL' : '(m.sender=? OR m.recipient=?)'
    const args = open ? [owner] : [owner, owner]
    let cursorFilter = ''
    if (params.has('after')) {
      const cursor = this.store.query('SELECT seq FROM messages WHERE id=? AND (sender=? OR recipient=?)')
        .get(params.get('after'), owner, owner)
      ensure(cursor, 400, 'invalid_cursor', 'Unknown message cursor.')
      cursorFilter = open ? ' AND m.seq<?' : ' AND m.seq>?'
      args.push(cursor.seq)
    }
    const rows = this.store.query(`SELECT m.*,s.payload status,
      (SELECT json_group_array(id ORDER BY position) FROM attachments WHERE message_id=m.id) attachment_ids
      FROM messages m
      LEFT JOIN statuses s ON s.card_id=m.id WHERE ${scope}${cursorFilter}
      ORDER BY m.seq ${open ? 'DESC' : 'ASC'} LIMIT ?`).all(...args, limit + 1)
    const more = rows.length > limit
    if (more) rows.pop()
    const messages = rows.map(row => this.shape(row, owner, JSON.parse(row.attachment_ids)))
    return more ? { messages, next: messages.at(-1).id } : { messages }
  }

  send(owner, input) {
    const id = identifier(input.id)
    return this.store.write(() => {
      const previous = this.store.query('SELECT sender,recipient,CAST(text AS BLOB) text,card,origin FROM messages WHERE id=?').get(id)
      if (previous) ensure(previous.sender === owner, 409, 'id_conflict', 'Message ID is already in use.')
      const { to } = input
      const { text, card } = content(input)
      const body = text === null ? null : Buffer.from(text, 'utf8')
      const type = card === null ? 'text' : 'card'
      const source = origin(input.origin)
      const files = input.files === undefined ? [] : input.files
      ensure(Array.isArray(files), 400, 'invalid_files', 'Expected a list of attachment references.')
      let attachments
      if (previous) {
        attachments = this.attachments.list(id)
        const sameText = previous.text === null ? body === null : body !== null && body.equals(previous.text)
        ensure(previous.recipient === to && (input.type === undefined || input.type === type) && sameText &&
          isDeepStrictEqual(JSON.parse(previous.card), JSON.parse(card)) &&
          isDeepStrictEqual(JSON.parse(previous.origin), JSON.parse(source)) &&
          isDeepStrictEqual(attachments.map(file => file.id), files.map(file => file?.id)),
        409, 'id_conflict', 'Message ID is already bound to a different payload.')
      } else {
        ensure(typeof to === 'string' && to !== owner && this.store.query('SELECT 1 FROM users WHERE name=?').get(to),
          400, 'invalid_recipient', 'Expected another registered user.')
        ensure(input.type === undefined || input.type === type, 400, 'invalid_type', 'Message type does not match its content.')
        ensure(text || card || files.length, 400, 'empty_message', 'Message is empty.')
        // seq is also the pagination and receipt order, including tied timestamps and clock regressions.
        const { at } = this.store.query('SELECT max(?,coalesce(max(at),0)) at FROM messages').get(Date.now())
        // SQLite TEXT results in Node 24 truncate at NUL. Bind the UTF-8 bytes as a BLOB.
        const row = this.store.query('INSERT INTO messages(id,sender,recipient,text,card,at,origin) VALUES (?,?,?,?,?,?,?) RETURNING *')
          .get(id, owner, to, body, card, at, source)
        attachments = this.attachments.bind(owner, id, files)
        const ids = attachments.map(file => file.id)
        this.store.event(to, 'new_message', this.shape(row, to, ids))
        this.store.event(owner, 'new_message', this.shape(row, owner, ids))
        this.store.preferences.arrived(to, 'dm:' + owner, row.at)
      }
      return attachments.length ? { ok: true, id, attachments } : { ok: true, id }
    })
  }

  receivedCard(owner, id) {
    const row = this.store.query('SELECT * FROM messages WHERE id=?').get(identifier(id))
    ensure(row, 404, 'message_not_found', 'Unknown message.')
    ensure(row.recipient === owner, 403, 'forbidden', 'Only the recipient can update this message.')
    ensure(row.card !== null, 400, 'not_card', 'Expected a card message.')
    return row
  }

  claimableCard(owner, id) {
    const row = this.store.query('SELECT sender,handled_at,claim FROM messages WHERE id=? AND recipient=? AND card IS NOT NULL')
      .get(identifier(id), owner)
    ensure(row, 404, 'message_not_found', 'Unknown card.')
    return row
  }

  updateClaim(owner, id, claim) {
    const row = this.store.query('UPDATE messages SET claim=?, claim_version=claim_version+1 WHERE id=? RETURNING *')
      .get(claim ? JSON.stringify(claim) : null, id)
    const ids = this.attachments.list(id).map(file => file.id)
    this.store.event(owner, 'card_status', { cardId: id, message: this.shape(row, owner, ids) })
  }

  claim(owner, id, input) {
    return this.store.write(() => {
      const row = this.claimableCard(owner, id)
      ensure(row.handled_at === null, 409, 'already_handled', 'Card has already been handled.')
      const { agent, host } = agentIdentity(input)
      const at = Date.now()
      const current = activeClaim(row, at)
      if (current && (current.agent !== agent || current.host !== host)) {
        throw new ApiError(409, 'claimed', 'Card has an active lease.', { claim: current })
      }
      const claim = { agent, host, at, expiresAt: at + LEASE_MS }
      this.updateClaim(owner, id, claim)
      this.publishStatus(row.sender, { cardId: id, by: owner, state: 'working', agent, host, at }, true)
      return { ok: true, claim }
    })
  }

  release(owner, id, input) {
    return this.store.write(() => {
      const row = this.claimableCard(owner, id)
      const { agent, host } = agentIdentity(input)
      const current = activeClaim(row, Date.now())
      if (current?.agent === agent && current.host === host) {
        this.updateClaim(owner, id, null)
      }
      return { ok: true }
    })
  }

  cleanClaims() {
    this.store.query("UPDATE messages SET claim=NULL WHERE claim IS NOT NULL AND json_extract(claim,'$.expiresAt')<=?")
      .run(Date.now())
  }

  read(owner, id) {
    const cleanId = identifier(id)
    if (cleanId.startsWith('podpost-upgrade:')) return { ok: true }
    return this.store.write(() => {
      const anchor = this.store.query('SELECT sender,recipient,seq FROM messages WHERE id=?').get(cleanId)
      ensure(anchor, 404, 'message_not_found', 'Unknown message.')
      ensure(anchor.sender === owner || anchor.recipient === owner, 403, 'forbidden', 'Message is private.')
      const peer = anchor.sender === owner ? anchor.recipient : anchor.sender
      const { changes } = this.store.query(`UPDATE messages SET is_read=1
        WHERE sender=? AND recipient=? AND seq<=? AND is_read=0`).run(peer, owner, anchor.seq)
      if (changes) this.store.event(peer, 'read_receipt', { threadId: owner, by: owner, upTo: cleanId, at: Date.now() })
      return { ok: true }
    })
  }

  handled(owner, id, { handled }) {
    ensure(typeof handled === 'boolean', 400, 'invalid_handled', 'Expected a boolean.')
    const cleanId = identifier(id)
    if (cleanId.startsWith('podpost-upgrade:')) return { ok: true }
    return this.store.write(() => {
      this.receivedCard(owner, cleanId)
      this.store.query('UPDATE messages SET handled_at=CASE WHEN ? THEN coalesce(handled_at,?) END WHERE id=?')
        .run(Number(handled), Date.now(), cleanId)
      return { ok: true }
    })
  }

  publishStatus(sender, status, announceClaim = false) {
    const { changes } = this.store.query(`INSERT INTO statuses VALUES (?,?,?) ON CONFLICT(card_id)
      DO UPDATE SET at=excluded.at,payload=excluded.payload WHERE excluded.at >= statuses.at AND excluded.payload<>statuses.payload`)
      .run(status.cardId, status.at, JSON.stringify(status))
    if (changes || announceClaim) this.store.event(sender, 'card_status', status)
  }

  status(owner, { cardId, state, at, agent, workspaceName, host, note }) {
    ensure(typeof state === 'string' && state.length && Number.isSafeInteger(at) && at >= 0,
      400, 'invalid_status', 'Expected a state and millisecond timestamp.')
    const status = { cardId, by: owner, state, at }
    ensure(note === undefined || (typeof note === 'string' && [...note].length <= 500),
      400, 'invalid_status', 'Note must be a string of up to 500 characters.')
    for (const [key, value] of Object.entries({ agent, workspaceName, host, note })) {
      ensure(value === undefined || typeof value === 'string', 400, 'invalid_status', 'Invalid status detail.')
      if (value !== undefined) status[key] = value
    }
    return this.store.write(() => {
      const { sender } = this.receivedCard(owner, cardId)
      this.publishStatus(sender, status)
      return { ok: true }
    })
  }
}

module.exports = { Messages }
