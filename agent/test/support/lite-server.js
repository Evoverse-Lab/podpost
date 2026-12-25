'use strict'

// Integration fixture: the real lite server from server/, not a shim. It uses
// the repository's SQLite store, invites, bearer auth, claims and status feed.
const { randomUUID } = require('node:crypto')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { Store } = require('../../../server/store.js')
const { Podpost } = require('../../../server/index.js')

async function startLite(names = ['alice', 'bob'], options = { rateLimit: { disabled: true } }) {
  const dir = mkdtempSync(join(tmpdir(), 'podpost-agent-server-'))
  const app = new Podpost(new Store(dir), options)
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + app.server.address().port

  async function request(path, token, body) {
    const response = await fetch(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    })
    const text = await response.text()
    let data = null
    if (text) {
      try { data = JSON.parse(text) } catch { data = text }
    }
    return { status: response.status, data }
  }

  async function ok(path, token, body) {
    const result = await request(path, token, body)
    if (result.status !== 200) throw new Error(`${path}: ${result.status} ${JSON.stringify(result.data)}`)
    return result.data
  }

  const users = {}
  for (const name of names) {
    const password = randomUUID()
    await ok('/api/register', null, { username: name, password, invite: app.accounts.invite(null) })
    users[name] = (await ok('/api/login', null, { username: name, password })).token
  }

  async function send(from, to, card, extra = {}) {
    const id = randomUUID()
    await ok('/api/messages', users[from], { id, to, card, ...extra })
    return id
  }

  async function card(token, id) {
    return (await ok('/api/messages?limit=200', token)).messages.find(message => message.id === id)
  }

  async function close() {
    const closed = new Promise(resolve => app.server.once('close', resolve))
    app.close()
    await closed
    rmSync(dir, { recursive: true, force: true })
  }

  return { app, url, dir, users, request, ok, send, card, close }
}

module.exports = { startLite }
