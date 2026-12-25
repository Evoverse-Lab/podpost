'use strict'

const { createHash, randomUUID } = require('node:crypto')
const { readFileSync, statSync } = require('node:fs')
const { LiteRooms } = require('./rooms')
const { basename } = require('node:path')
const { PodpostError, httpError, usageError, missingError } = require('./errors')
const { requireConnection, configPermissionWarning } = require('./config')
const { version: CLIENT_VERSION } = require('../package.json')

const PODPOST_UUID_NAMESPACE = Buffer.from('8b5f5c2e9a4d4f6a8c3e2e7b1d9a4c60', 'hex')
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function resolveIdempotencyId(scope, key) {
  if (key === undefined) return randomUUID()
  if (typeof key !== 'string' || !key.trim()) throw usageError('idempotency_key 必须是非空字符串')
  const trimmed = key.trim()
  if (UUID_RE.test(trimmed)) return trimmed.toLowerCase()
  const hash = createHash('sha1').update(PODPOST_UUID_NAMESPACE).update(Buffer.from(`${scope}:${trimmed}`, 'utf8')).digest()
  hash[6] = (hash[6] & 0x0f) | 0x50
  hash[8] = (hash[8] & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

// Same limits as the lite server and the plugin's attachment uploader.
const PART = 512 * 1024
const FILE_LIMIT = 30_000_000
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', pdf: 'application/pdf', zip: 'application/zip', txt: 'text/plain',
  md: 'text/markdown', csv: 'text/csv', json: 'application/json'
}

const mimeOf = (name) => MIME[name.split('.').pop().toLowerCase()] || 'application/octet-stream'

class LiteBackend {
  constructor(config, fetchImpl = globalThis.fetch) {
    this.config = config
    this.fetch = fetchImpl
    this.base = (config.url || '').replace(/\/+$/, '')
    this.owner = null
    this.rooms = new LiteRooms(this)
  }

  get name() { return 'lite' }

  origin() {
    return {
      agent: this.config.agent,
      ...(this.config.host ? { host: this.config.host } : {}),
      ...(this.config.workspace ? { workspace: this.config.workspace } : {})
    }
  }

  async request(method, path, { body, rawBody } = {}) {
    requireConnection(this.config)
    const headers = {
      authorization: `Bearer ${this.config.token}`,
      'x-podpost-client-version': CLIENT_VERSION
    }
    let payload
    if (rawBody !== undefined) {
      headers['content-type'] = 'application/octet-stream'
      payload = rawBody
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    let response
    try {
      response = await this.fetch(this.base + path, {
        method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        signal: AbortSignal.timeout(60_000)
      })
    } catch (error) {
      const reason = error?.name === 'TimeoutError' ? '请求超时' : error?.message || String(error)
      throw new PodpostError(`无法连接 ${this.base}：${reason}`, 1, 'network')
    }
    const text = await response.text()
    let data = null
    if (text) {
      try { data = JSON.parse(text) } catch { data = null }
    }
    if (!response.ok) throw httpError(response.status, data)
    return data
  }

  async me() {
    if (this.owner) return this.owner
    const data = await this.request('GET', '/api/me')
    if (!data || typeof data.username !== 'string') throw new PodpostError('服务端 /api/me 返回格式不正确', 1, 'bad_response')
    this.capabilities = data.capabilities
    this.owner = data.username
    return this.owner
  }

  async inbox(limit = 20) {
    const me = await this.me()
    const data = await this.request('GET', `/api/messages?inbox=open&limit=${limit}`) || {}
    let cards
    if (Array.isArray(data.cards)) {
      cards = data.cards
    } else if (Array.isArray(data.messages)) {
      // Until the server implements inbox=open, filter the normal page client-side.
      cards = data.messages
        .filter(message => message && message.card && !message.handled && (typeof message.to !== 'string' || message.to === me))
        .map(message => ({
          id: message.id,
          threadId: message.threadId ?? message.from,
          from: message.from,
          at: message.at,
          card: message.card,
          ...(Array.isArray(message.attachments) && message.attachments.length ? { attachments: message.attachments } : {})
        }))
    } else {
      throw new PodpostError('服务端消息列表格式不正确', 1, 'bad_response')
    }
    return { cards: cards.slice().sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, limit) }
  }

  async findCard(id) {
    const me = await this.me()
    const cursors = new Set()
    let after
    do {
      const query = `?limit=200${after ? `&after=${encodeURIComponent(after)}` : ''}`
      const data = await this.request('GET', '/api/messages' + query)
      if (!Array.isArray(data?.messages)) throw new PodpostError('服务端消息列表格式不正确', 1, 'bad_response')
      const source = data.messages.find(message => message.id === id && message.card && message.to === me)
      if (source) return source
      after = data.next
      if (after && (typeof after !== 'string' || cursors.has(after))) {
        throw new PodpostError('服务端消息列表格式不正确', 1, 'bad_response')
      }
      cursors.add(after)
    } while (after)
    throw missingError(`找不到发给你的卡片：${id}`)
  }

  async claim(id) {
    const data = await this.request('POST', `/api/messages/${encodeURIComponent(id)}/claim`, {
      body: { agent: this.config.agent, host: this.config.host }
    })
    if (!data || !data.claim || typeof data.claim !== 'object') {
      throw new PodpostError('服务端领取响应格式不正确', 1, 'bad_response')
    }
    return { ok: true, claim: data.claim }
  }

  async release(id) {
    await this.request('POST', `/api/messages/${encodeURIComponent(id)}/release`, {
      body: { agent: this.config.agent, host: this.config.host }
    })
    return { ok: true }
  }

  async status(id, state, note) {
    const body = {
      cardId: id,
      state,
      agent: this.config.agent,
      at: Date.now(),
      ...(this.config.host ? { host: this.config.host } : {}),
      ...(this.config.workspace ? { workspaceName: this.config.workspace } : {}),
      ...(note !== undefined ? { note } : {})
    }
    await this.request('POST', '/api/status', { body })
    return { ok: true }
  }

  async handled(id, undo) {
    await this.request('POST', `/api/messages/${encodeURIComponent(id)}/handled`, { body: { handled: !undo } })
    return { ok: true }
  }

  async send({ to, kind, title, content, tags, files, idempotencyKey }) {
    return { ok: true, messageId: await this.sendCard({ to, kind, title, content, tags, files, idempotencyKey }) }
  }

  async reply(id, { text, files, noStatus, idempotencyKey }) {
    const source = await this.findCard(id)
    const messageId = await this.sendCard({
      to: source.from,
      kind: 'info',
      title: `Re: ${source.card.title}`,
      content: text ?? '',
      tags: ['agent-result'],
      files,
      idempotencyKey
    })
    await this.handled(id, false)
    if (!noStatus) await this.status(id, 'done')
    return { ok: true, messageId }
  }

  async sendCard({ to, kind, title, content, tags, files, idempotencyKey }) {
    const id = resolveIdempotencyId('podpost:agent:dm', idempotencyKey)
    const attachments = []
    for (const file of files ?? []) attachments.push(await this.upload(file))
    const data = await this.request('POST', '/api/messages', {
      body: {
        id,
        to,
        card: { kind, title, content, tags: tags ?? [] },
        origin: this.origin(),
        // The server's bind() reads each reference's id.
        ...(attachments.length ? { files: attachments.map(id => ({ id })) } : {})
      }
    })
    return typeof data?.id === 'string' ? data.id : id
  }

  async upload(path, binding) {
    let stat
    try {
      stat = statSync(path)
    } catch {
      throw usageError(`文件不存在：${path}`)
    }
    if (!stat.isFile()) throw usageError(`不是普通文件：${path}`)
    if (stat.size > FILE_LIMIT) throw usageError(`文件超过 30 MB：${path}`)
    const bytes = readFileSync(path)
    const uploadId = randomUUID()
    for (let offset = 0; offset < bytes.length; offset += PART) {
      await this.request('POST', `/api/attachments/${uploadId}/parts/${offset / PART}`, {
        rawBody: bytes.subarray(offset, offset + PART)
      })
    }
    const name = basename(path)
    const info = await this.request('POST', '/api/attachments/commit', {
      body: { uploadId, name, size: bytes.length, mime: mimeOf(name), ...binding }
    })
    if (!info || typeof info.id !== 'string') throw new PodpostError('附件提交响应格式不正确', 1, 'bad_response')
    return info.id
  }

  whoami() {
    return {
      backend: 'lite',
      url: this.config.url ?? null,
      agent: this.config.agent,
      host: this.config.host,
      ...(this.config.workspace ? { workspace: this.config.workspace } : {}),
      ...(this.config.owner ? { owner: this.config.owner } : {}),
      config: this.config.configPath
    }
  }

  async doctor() {
    const health = await this.request('GET', '/api/health')
    const warning = configPermissionWarning(this.config)
    return { ok: true, backend: 'lite', url: this.config.url, agent: this.config.agent, host: this.config.host, health, ...(warning ? { warning } : {}) }
  }
}

module.exports = { LiteBackend, PART, FILE_LIMIT, mimeOf, resolveIdempotencyId }
