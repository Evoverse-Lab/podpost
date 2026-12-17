'use strict'

const { createHash, randomBytes, scrypt, timingSafeEqual } = require('node:crypto')
const { promisify } = require('node:util')
const { ensure } = require('./http')

const derive = promisify(scrypt)
const digest = value => createHash('sha256').update(value).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
const usernameOK = value => typeof value === 'string' && /^[a-z0-9_-]{3,32}$/.test(value)

class Accounts {
  constructor(store) { this.store = store }

  invite(note) {
    const invite = secret()
    this.store.query('INSERT INTO invites VALUES (?,?,?)').run(digest(invite), note, Date.now())
    return invite
  }

  async register({ username, password, invite }) {
    ensure(usernameOK(username), 400, 'invalid_username', 'Use 3–32 lowercase letters, digits, underscores or hyphens.')
    ensure(typeof password === 'string' && [...password].length >= 8, 400, 'weak_password', 'Use at least 8 characters.')
    const hash = digest(typeof invite === 'string' ? invite : '')
    const checkInvite = valid => ensure(valid, 400, 'invalid_invite', 'Invalid or used invitation.')
    checkInvite(this.store.query('SELECT 1 FROM invites WHERE hash=?').get(hash))
    const salt = randomBytes(16).toString('hex')
    const key = await derive(password, salt, 64)
    return this.store.write(() => {
      checkInvite(this.store.query('DELETE FROM invites WHERE hash=?').run(hash).changes)
      ensure(!this.store.query('SELECT 1 FROM users WHERE name=?').get(username),
        409, 'username_taken', 'Username is already in use.')
      this.store.query('INSERT INTO users VALUES (?,?,?)').run(username, salt, key.toString('hex'))
      return { ok: true }
    })
  }

  async login({ username, password }) {
    const row = usernameOK(username) && this.store.query('SELECT * FROM users WHERE name=?').get(username)
    const key = await derive(typeof password === 'string' ? password : '', row?.salt || '0'.repeat(32), 64)
    ensure(row && typeof password === 'string' && timingSafeEqual(key, Buffer.from(row.password_hash, 'hex')),
      401, 'invalid_credentials', 'Invalid username or password.')
    const token = secret()
    const now = Date.now()
    this.store.query('INSERT INTO tokens VALUES (?,?,?,?)').run(digest(token), username, now, now)
    return { token, username }
  }

  authenticate(req) {
    const match = /^Bearer ([\w-]{43})$/i.exec(req.headers.authorization || '')
    const hash = match && digest(match[1])
    const row = hash && this.store.query('UPDATE tokens SET last_used_at=? WHERE hash=? RETURNING owner')
      .get(Date.now(), hash)
    ensure(row, 401, 'unauthorized', 'A valid bearer token is required.')
    return { owner: row.owner, hash }
  }

  logout(hash) {
    this.store.query('DELETE FROM tokens WHERE hash=?').run(hash)
    return { ok: true }
  }
}

module.exports = { Accounts }
