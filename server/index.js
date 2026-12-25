'use strict'

const { createServer } = require('node:http')
const { readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { Store } = require('./store')
const { Accounts } = require('./accounts')
const { Messages } = require('./messages')
const { Attachments, PART } = require('./attachments')
const { Streams } = require('./stream')
const { capabilities } = require('./room-model')
const { Rooms } = require('./rooms')
const { roomRequest } = require('./room-http')
const { ApiError, bytes, json, respond } = require('./http')
const { ClientVersionPolicyManager, SenderRateLimiter } = require('./policy')

class Podpost {
  constructor(store, options = {}) {
    this.store = store
    this.accounts = new Accounts(store)
    this.attachments = new Attachments(store)
    this.messages = new Messages(store, this.attachments)
    this.rateLimiter = new SenderRateLimiter(options.rateLimit)
    this.versionPolicy = new ClientVersionPolicyManager(store, options.versionPolicy)
    this.clean(true)
    this.streams = new Streams(store)
    this.roomTimer = setInterval(() => {
      const { bots } = new Rooms(this.store, this.attachments, null)
      this.store.write(() => { bots.expirePresence(); bots.settle() })
    }, 30000)
    this.cleaner = setInterval(() => this.clean(), 3600_000)
    this.home = readFileSync(join(__dirname, 'index.html'))
    this.server = createServer((req, res) => this.serve(req, res))
  }

  clean(startup = false) {
    this.attachments.clean(startup)
    this.messages.cleanClaims()
  }

  async serve(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    try {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost')
      const get = req.method === 'GET'
      const post = req.method === 'POST'
      let result
      if (get && pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        return res.end(this.home)
      }
      if (get && pathname === '/api/health') {
        const clientVersionPolicy = this.versionPolicy.publicPolicy()
        result = { ok: true, api: 2, capabilities, ...(clientVersionPolicy ? { clientVersionPolicy } : {}) }
      }
      else if (post && pathname === '/api/register') result = await this.accounts.register(await json(req))
      else if (post && pathname === '/api/login') result = await this.accounts.login(await json(req))
      else {
        if (!pathname.startsWith('/api/')) throw new ApiError(404, 'not_found', 'Unknown path.')
        const session = this.accounts.authenticate(req)
        const { owner, hash } = session
        const [, , resource, encodedId, action, n, ...extra] = pathname.split('/')
        let id
        try { id = decodeURIComponent(encodedId ?? '') } catch { throw new ApiError(400, 'invalid_id', 'Invalid URL encoding.') }
        if (['rooms','preferences','presence','triggers'].includes(resource)) {
          result = await roomRequest(this, owner, req, pathname, searchParams)
        } else if (post && pathname === '/api/logout') {
          result = this.accounts.logout(hash)
          this.streams.revoke(hash)
        } else if (get && pathname === '/api/me') {
          const clientVersionPolicy = this.versionPolicy.publicPolicy()
          result = { ...this.messages.me(owner), ...(clientVersionPolicy ? { clientVersionPolicy } : {}) }
        }
        else if (get && pathname === '/api/messages') result = this.messages.page(owner, searchParams)
        else if (post && pathname === '/api/messages') {
          this.versionPolicy.enforceSendMinimum(req)
          const body = await json(req)
          const existing = typeof body?.id === 'string'
            ? this.store.query('SELECT 1 FROM messages WHERE id=?').get(body.id)
            : null
          if (!existing) this.rateLimiter.consume(owner)
          result = this.messages.send(owner, body)
        }
        else if (post && pathname === '/api/status') result = this.messages.status(owner, await json(req))
        else if (get && pathname === '/api/stream') {
          const opened = this.streams.open(req, res, session)
          this.versionPolicy.maybeNotifyLegacy(owner, req)
          return opened
        }
        else if (post && pathname === '/api/attachments/commit') result = this.attachments.commit(owner, await json(req))
        else if (resource === 'messages' && post && n === undefined && action === 'read') result = this.messages.read(owner, id)
        else if (resource === 'messages' && post && n === undefined && ['handled', 'claim', 'release'].includes(action)) {
          result = this.messages[action](owner, id, await json(req))
        } else if (resource === 'attachments' && post && action === 'parts' && n !== undefined && !extra.length) {
          result = this.attachments.put(owner, id, n, await bytes(req, PART))
        } else if (resource === 'attachments' && get && action === 'info' && n === undefined) {
          result = this.attachments.info(owner, id)
        } else if (resource === 'attachments' && get && action === 'parts' && n !== undefined && !extra.length) {
          return await this.attachments.download(res, owner, id, n)
        } else if (resource === 'attachments' && get && id && action === undefined) {
          return await this.attachments.download(res, owner, id)
        } else throw new ApiError(404, 'not_found', 'Unknown endpoint.')
      }
      respond(res, 200, result)
    } catch (error) {
      if (res.destroyed || res.headersSent) return res.destroy()
      if (error instanceof ApiError) return respond(res, error.status, { error: error.code, message: error.message, ...error.details }, error.headers)
      console.error('Request failed:', error.code || error.name)
      respond(res, 500, { error: 'internal_error', message: 'Internal server error.' })
    }
  }

  close() {
    clearInterval(this.roomTimer)
    clearInterval(this.cleaner)
    this.streams.close()
    this.server.close(() => this.store.db.close())
  }
}

function main() {
  process.umask(0o077)
  const args = process.argv.slice(2)
  if (args.length && !(args[0] === 'invite' && (args.length === 1 || (args.length === 3 && args[1] === '--note')))) {
    throw new Error('Usage: node server/index.js [invite [--note description]]')
  }
  const store = new Store(resolve(process.env.DATA_DIR || './data'))
  if (args.length) {
    try { console.log(new Accounts(store).invite(args[2] ?? null)) } finally { store.db.close() }
    return
  }
  const port = Number(process.env.PORT ?? 8177)
  const publicUrl = process.env.PUBLIC_URL ? new URL(process.env.PUBLIC_URL).origin : null
  const app = new Podpost(store)
  app.server.listen(port, () => console.log('Podpost listening on', publicUrl ?? 'port ' + app.server.address().port))
  const close = () => {
    process.off('SIGINT', close)
    process.off('SIGTERM', close)
    app.close()
  }
  process.on('SIGINT', close)
  process.on('SIGTERM', close)
}

if (require.main === module) main()
module.exports = { Podpost }
