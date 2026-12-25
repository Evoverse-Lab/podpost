// The lite server client: one plain HTTP API (JSON in, JSON out) plus the SSE stream
// that pushes new messages, read receipts and card status. The panel has no network,
// so every call runs here in the worker.
import type {
  BackendCapabilities,
  CardClaim,
  CardStatus,
  ClientVersionPolicy,
  HiddenPreferenceSnapshot,
  MessageOrigin,
  PresenceBot,
  RoomPresence,
  SharedCard,
  WsState
} from './protocol'
import { createHash } from 'node:crypto'
import { FILE_LIMIT, NETWORK_PART, validId, type AttachmentSpec } from './attachment-types'
import { normalizeEndpoint } from './backend'
import { CLIENT_VERSION } from './client-version'

/** A fetch response, narrowed to what this client reads (plain fetch satisfies it). */
export type ResponseLike = {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
  body?: AsyncIterable<Uint8Array> | null
}
export type FetchLike = (
  url: string,
  init: {
    method: string
    headers: Record<string, string>
    body?: string | Uint8Array
    signal?: AbortSignal
    redirect?: RequestRedirect
  }
) => Promise<ResponseLike>

export const defaultFetch: FetchLike = (url, init) =>
  fetch(url, init as RequestInit) as unknown as Promise<ResponseLike>

/** One message as the server stores it. */
export type ServerMessage = {
  id: string
  threadId: string
  from: string
  to: string
  type: 'text' | 'card' | 'system'
  text?: string
  card?: SharedCard
  /** Attachment ids; the panel resolves each name and size through `attachmentInfo`. */
  attachments?: string[]
  at: number
  read: boolean
  /** Present on the recipient's copy once they marked the card handled. */
  handled?: { at: number }
  origin?: MessageOrigin
  claim?: CardClaim | null
  claimVersion?: number
  remoteStatus?: CardStatus
}

export type ServerPeer = { name: string; at: number }
export type ServerMe = {
  username: string
  unread: number
  peers: (ServerPeer | string)[]
  capabilities?: BackendCapabilities
  clientVersionPolicy?: ClientVersionPolicy
}
export type AuthAnswer = { token: string; username: string }

export class ServerError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    readonly retryAfterMs?: number
  ) {
    super(message)
    this.name = 'ServerError'
  }
}

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json' }
const RETRIES = 3

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now())
  return undefined
}

export class LiteClient {
  private readonly base: string
  private readonly clientVersion: string | null

  constructor(
    server: string,
    private readonly token: string | null,
    private readonly fetchImpl: FetchLike = defaultFetch,
    private readonly owner?: string,
    clientVersion: string | null = CLIENT_VERSION
  ) {
    this.base = normalizeEndpoint(server)
    this.clientVersion = clientVersion
  }

  get server(): string {
    return this.base
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { raw?: Uint8Array; contentType?: string; retry?: boolean; timeoutMs?: number } = {}
  ): Promise<T> {
    const run = async (): Promise<T> => {
      const headers: Record<string, string> = { accept: 'application/json' }
      if (this.clientVersion) headers['x-podpost-client-version'] = this.clientVersion
      if (this.token) headers.authorization = `Bearer ${this.token}`
      let payload: string | Uint8Array | undefined
      if (options.raw) {
        headers['content-type'] = options.contentType ?? 'application/octet-stream'
        payload = options.raw
      } else if (body !== undefined) {
        Object.assign(headers, JSON_HEADERS)
        payload = JSON.stringify(body)
      }
      let response: ResponseLike
      try {
        response = await this.fetchImpl(`${this.base}${path}`, {
          method,
          headers,
          redirect: 'error',
          ...(payload === undefined ? {} : { body: payload }),
          signal: AbortSignal.timeout(options.timeoutMs ?? 20_000)
        })
      } catch {
        throw new ServerError('无法连接 Lite 服务器', undefined, 'network')
      }
      const text = await response.text()
      if (!response.ok) {
        let message = `服务器返回 HTTP ${response.status}`
        let code = response.status === 404 ? 'not_found'
          : response.status === 401 ? 'unauthorized'
          : response.status === 426 ? 'upgrade_required'
          : response.status === 429 ? 'rate_limited'
          : 'unavailable'
        try {
          const parsed = JSON.parse(text) as { error?: unknown; message?: unknown }
          if (typeof parsed.message === 'string' && parsed.message.trim()) message = parsed.message
          if (typeof parsed.error === 'string' && parsed.error.trim()) code = parsed.error
        } catch {
          // A proxy or a crash may answer plain text; keep the HTTP status message.
        }
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
        throw new ServerError(message, response.status, code, retryAfterMs)
      }
      if (!text.trim()) return undefined as T
      try {
        return JSON.parse(text) as T
      } catch {
        throw new ServerError('服务器返回了无法解析的内容', response.status)
      }
    }
    return options.retry === false ? run() : retryTransient(run)
  }

  async health(): Promise<{ ok: true; api: number; capabilities?: BackendCapabilities; clientVersionPolicy?: ClientVersionPolicy }> {
    const answer = await this.request<{
      ok?: unknown
      api?: unknown
      capabilities?: BackendCapabilities
      clientVersionPolicy?: ClientVersionPolicy
    }>('GET', '/api/health', undefined, { retry: false })
    if (answer?.ok !== true) throw new ServerError('这不是 Podpost Lite 服务器')
    return {
      ok: true,
      api: typeof answer.api === 'number' ? answer.api : 1,
      ...(answer.capabilities && { capabilities: answer.capabilities }),
      ...(answer.clientVersionPolicy && { clientVersionPolicy: answer.clientVersionPolicy })
    }
  }

  register(input: { invite: string; username: string; password: string }): Promise<{ ok: true }> {
    return this.request('POST', '/api/register', input, { retry: false })
  }

  login(input: { username: string; password: string }): Promise<AuthAnswer> {
    return this.request('POST', '/api/login', input, { retry: false })
  }

  stream(handlers: StreamHandlers, retry?: ServerStreamRetryOptions) {
    if (!this.token) throw new ServerError('Lite 未登录', 401, 'unauthorized')
    return new ServerStream(this.base, this.token, this.fetchImpl, handlers, retry, this.clientVersion)
  }

  async listPeers(me?: string | null) {
    const result = await this.me()
    return [...new Set(result.peers.map(peer => typeof peer === 'string' ? peer : peer.name))]
      .filter(name => name && name !== (me ?? result.username)).sort()
  }

  logout(): Promise<{ ok: true }> {
    return this.request('POST', '/api/logout', {}, { retry: false, timeoutMs: 5000 })
  }

  me(): Promise<ServerMe> {
    return this.request('GET', '/api/me')
  }

  messages(after?: string, limit = 50): Promise<{ messages: ServerMessage[]; next?: string }> {
    const query = new URLSearchParams({ limit: String(limit) })
    if (after) query.set('after', after)
    return this.request('GET', `/api/messages?${query.toString()}`)
  }

  sendMessage(input: {
    id: string
    to: string
    text?: string
    card?: SharedCard
    /** Committed attachment ids, in display order. */
    files?: { id: string }[]
    origin?: MessageOrigin
  }): Promise<{ ok: true; id: string; attachments?: AttachmentMetadata[] }> {
    // OutboxService owns exponential backoff + Retry-After scheduling for DM sends.
    return this.request('POST', '/api/messages', input, { retry: false })
  }

  markRead(id: string): Promise<{ ok: true }> {
    return this.request('POST', `/api/messages/${encodeURIComponent(id)}/read`, {})
  }

  setHandled(id: string, handled: boolean): Promise<{ ok: true }> {
    return this.request('POST', `/api/messages/${encodeURIComponent(id)}/handled`, { handled })
  }

  postStatus(input: {
    cardId: string
    state: CardStatus['state']
    agent?: string
    workspaceName?: string
    host?: string
    at: number
  }): Promise<{ ok: true }> {
    return this.request('POST', '/api/status', input)
  }

  /** One raw 512 KiB part of an upload the client identified. */
  async uploadPart(uploadId: string, part: number, bytes: Uint8Array): Promise<void> {
    if (!validId(uploadId) || !Number.isInteger(part) || part < 0) throw new ServerError('附件分片无效')
    await this.request('POST', `/api/attachments/${uploadId}/parts/${part}`, undefined, {
      raw: bytes,
      contentType: 'application/octet-stream',
      timeoutMs: 60_000
    })
  }

  async commitAttachment(file: AttachmentSpec, binding?: { roomId: string; messageId: string }): Promise<AttachmentMetadata> {
    const { id: uploadId, name, size, mime } = file
    const meta = await this.request<AttachmentMetadata>('POST', '/api/attachments/commit', {
      uploadId, name, size, mime, ...binding
    }, { timeoutMs: 60_000 })
    if (!validId(meta.id)) throw new ServerError('服务器返回的附件无效')
    return meta
  }

  attachmentInfo(id: string): Promise<Omit<AttachmentMetadata, 'id'>> {
    return this.request('GET', `/api/attachments/${encodeURIComponent(id)}/info`)
  }

  async attachmentHash(id: string, size: number): Promise<string> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` }
    if (this.clientVersion) headers['x-podpost-client-version'] = this.clientVersion
    const response = await this.fetchImpl(`${this.base}/api/attachments/${encodeURIComponent(id)}`, {
      method: 'GET', headers,
      redirect: 'error', signal: AbortSignal.timeout(120_000)
    })
    if (!response.ok || !response.body) throw new ServerError('附件不可用', response.status, 'not_found')
    const hash = createHash('sha256')
    let received = 0
    for await (const bytes of response.body) {
      received += bytes.length
      if (received > size) break
      hash.update(bytes)
    }
    if (received !== size || size > FILE_LIMIT) throw new ServerError('服务器返回的附件大小不符')
    return hash.digest('hex')
  }

  async attachmentPart(id: string, part: number, legacyDm = false): Promise<Buffer> {
    if (!validId(id)) throw new ServerError('附件无效')
    const headers: Record<string, string> = { accept: 'application/octet-stream' }
    if (this.clientVersion) headers['x-podpost-client-version'] = this.clientVersion
    if (this.token) headers.authorization = `Bearer ${this.token}`
    const args = { method: 'GET', headers, redirect: 'error' as const, signal: AbortSignal.timeout(60_000) }
    const path = `${this.base}/api/attachments/${id}`
    let response = await this.fetchImpl(`${path}/parts/${part}`, args)
    let offset = 0
    if (response.status === 404 && legacyDm) {
      response = await this.fetchImpl(path, args)
      offset = part * NETWORK_PART
    }
    if (!response.ok || !response.body) throw new ServerError('附件不可用', response.status, 'not_found')
    const chunks: Buffer[] = []
    let position = 0
    for await (const chunk of response.body) {
      const start = Math.max(0, offset - position)
      const end = Math.min(chunk.length, offset + NETWORK_PART - position)
      if (end > start) chunks.push(Buffer.from(chunk.subarray(start, end)))
      position += chunk.length
      if (position >= offset + NETWORK_PART) break
    }
    return Buffer.concat(chunks)
  }

  setStatus(_to: string, event: CardStatus) { return this.postStatus(event) }
  claim(id: string, identity: { agent: string; host: string }) {
    return this.request<{ ok: true; claim: CardClaim }>('POST', `/api/messages/${encodeURIComponent(id)}/claim`, identity)
  }
  release(id: string, identity: { agent: string; host: string }) {
    return this.request<{ ok: true }>('POST', `/api/messages/${encodeURIComponent(id)}/release`, identity)
  }

  hidden() { return this.request<HiddenPreferenceSnapshot>('GET', '/api/preferences/hidden') }
  mergeHidden(input: HiddenPreferenceSnapshot) { return this.request<HiddenPreferenceSnapshot>('PUT', '/api/preferences/hidden', input) }
  reportPresence(deviceId: string, bots: PresenceBot[]) { return this.request('POST', '/api/presence', { deviceId, bots }) }
  presence(roomId: string) { return this.request<RoomPresence>('GET', `/api/rooms/${encodeURIComponent(roomId)}/presence`) }

  /** Maps the action vocabulary shared with RoomService onto the frozen REST paths. */
  room<T>({ action, roomId, cardId, triggerId, ...fields }: RoomOperation): Promise<T> {
    const id = encodeURIComponent(roomId ?? '')
    const room = `/api/rooms/${id}`
    const trigger = `/api/triggers/${encodeURIComponent(triggerId ?? '')}`
    const card = `${room}/cards/${encodeURIComponent(cardId ?? '')}`
    const query = (values: Record<string, unknown>) => {
      const params = new URLSearchParams()
      for (const [key, value] of Object.entries(values)) if (value != null) params.set(key, String(value))
      return params.size ? '?' + params : ''
    }
    switch (action) {
      case 'room_create': return this.request('POST', '/api/rooms', { roomId, ...fields })
      case 'room_list': return this.request('GET', '/api/rooms' + query(fields))
      case 'room_get': return this.request('GET', room)
      case 'room_rename':
      case 'bot_config': return this.request('PATCH', room, fields)
      case 'room_convert_to_group': return this.request('PATCH', room, { convert: true })
      case 'room_dissolve': return this.request('DELETE', room)
      case 'member_add':
      case 'bot_add': return this.request('POST', room + '/members', fields)
      case 'member_remove':
      case 'member_leave':
      case 'bot_remove': {
        const member = action === 'bot_remove' ? fields.botId : 'user:' + (action === 'member_leave' ? this.owner : fields.username)
        return this.request('DELETE', room + '/members/' + encodeURIComponent(String(member)))
      }
      case 'message_send': return this.request('POST', room + '/messages', { ...fields, ...(triggerId && { triggerId }) }, { retry: false })
      case 'message_list': return this.request('GET', room + '/messages' + query(fields))
      case 'message_get': return this.request('GET', room + '/messages/' + encodeURIComponent(String(fields.messageId)))
      case 'read_mark': return this.request('POST', room + '/read', fields)
      case 'card_mark_handled': return this.request('POST', card + '/handled', fields)
      case 'card_close':
      case 'card_reopen':
      case 'card_status':
      case 'card_claim':
      case 'card_release': return this.request('POST', card + '/status', { action: action.slice(5), ...fields })
      case 'bot_settings_get': return this.request('GET', '/api/preferences/bots')
      case 'bot_settings_set': return this.request('PUT', '/api/preferences/bots', fields)
      case 'bot_trigger_list': return this.request('GET', '/api/triggers/pending' + query({ roomId, ...fields }))
      case 'bot_trigger_approve':
      case 'bot_trigger_reject':
      case 'bot_trigger_claim':
      case 'bot_trigger_start':
      case 'bot_trigger_renew':
      case 'bot_trigger_finish': return this.request('POST', trigger + '/' + action.slice(12), fields)
      default: throw new ServerError('Lite 不支持此群操作', 400, 'invalid_params')
    }
  }
}

type AttachmentMetadata = { id: string; name: string; mime: string; size: number }
type RoomOperation = Record<string, unknown> & { action: string; roomId?: string; cardId?: string; triggerId?: string }

/** Network failures and 5xx are worth another try; 4xx (including 426) are not. */
export function retryable(error: unknown): boolean {
  if (!(error instanceof ServerError)) return true
  if (error.code === 'network') return true
  return error.status === 429 || (error.status !== undefined && error.status >= 500)
}

export async function retryTransient<T>(run: () => Promise<T>, attempts = RETRIES): Promise<T> {
  let last: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await run()
    } catch (error) {
      last = error
      if (!retryable(error) || attempt === attempts - 1) throw error
      const base = 300 * 2 ** attempt
      const wait = error instanceof ServerError && error.retryAfterMs !== undefined
        ? Math.min(Math.max(base, error.retryAfterMs), 5_000)
        : base
      await new Promise(resolve => setTimeout(resolve, wait))
    }
  }
  throw last
}

// ---------------------------------------------------------------------------
// SSE: parse `id:`/`event:`/`data:` frames and keep the connection alive.

export type SseEvent = { id?: string; event: string; data: string }

/** One complete SSE block (no trailing blank line) to an event, or null for a comment. */
export function parseSseBlock(block: string): SseEvent | null {
  let id: string | undefined
  let event = 'message'
  const data: string[] = []
  for (const line of block.split(/\r?\n/)) {
    if (line === '' || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'id') id = value
    else if (field === 'event') event = value || 'message'
    else if (field === 'data') data.push(value)
  }
  if (!data.length) return null
  return { ...(id !== undefined ? { id } : {}), event, data: data.join('\n') }
}

/** Incremental SSE parser: feeds decoded chunks and returns every completed event. */
export class SseParser {
  private buffer = ''

  push(chunk: string): { events: SseEvent[]; heartbeat: boolean } {
    this.buffer += chunk
    const events: SseEvent[] = []
    let heartbeat = false
    for (;;) {
      const boundary = /\r?\n\r?\n/.exec(this.buffer)
      if (!boundary) {
        if (this.buffer.length > 1024 * 1024) throw new ServerError('Lite SSE 帧过大')
        break
      }
      const block = this.buffer.slice(0, boundary.index)
      this.buffer = this.buffer.slice(boundary.index + boundary[0].length)
      const event = parseSseBlock(block)
      if (event) events.push(event)
      else if (block.includes(': ping')) heartbeat = true
    }
    return { events, heartbeat }
  }
}

export type StreamHandlers = {
  onEvent: (event: SseEvent) => void | Promise<unknown>
  /** Called when `onEvent` throws; transport stays alive and triggers background reconciliation. */
  onEventError?: (event: SseEvent, error: unknown) => void
  loadCursor?: () => Promise<string | null>
  saveCursor?: (id: string) => Promise<void>
  onState: (state: WsState) => void
  log: (message: string) => void
  onUnauthorized?: () => void
}

export type ServerStreamRetryOptions = {
  initial?: number
  max?: number
  /** How long a connection must stay healthy before resetting backoff attempts (default 10s). */
  healthyMs?: number
  /** Coalescing window for best-effort cursor writes (default 50ms). */
  cursorFlushMs?: number
}

/** Reconnecting SSE reader with transport-level fault isolation from storage and event handlers. */
export class ServerStream {
  private stopped = true
  private attempts = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private controller: AbortController | null = null
  private cursorTimer: ReturnType<typeof setTimeout> | null = null
  private pendingCursor: string | null = null
  private flushingCursor = false
  /** Last server sequence, replayed by the server on reconnect. */
  lastId: string | null = null

  constructor(
    private readonly base: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike,
    private readonly handlers: StreamHandlers,
    /** Test seam: shorten reconnect delays and healthy window. */
    private readonly retry: ServerStreamRetryOptions = {},
    private readonly clientVersion: string | null = CLIENT_VERSION
  ) {}

  connect(): void {
    if (!this.stopped) return
    this.stopped = false
    this.attempts = 0
    void this.open()
  }

  close(): void {
    this.stopped = true
    this.clearTimer()
    this.flushCursorNow()
    this.controller?.abort()
    this.controller = null
    this.handlers.onState('disconnected')
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private schedule(): void {
    if (this.stopped || this.timer) return
    const initial = this.retry.initial ?? 1000
    const max = this.retry.max ?? 30_000
    const delay = Math.min(initial * 2 ** this.attempts, max)
    this.attempts += 1
    this.timer = setTimeout(() => {
      this.timer = null
      void this.open()
    }, delay)
    this.timer.unref?.()
  }

  private async open(): Promise<void> {
    if (this.stopped) return
    this.clearTimer()
    this.handlers.onState('connecting')
    const controller = new AbortController()
    this.controller = controller
    let heartbeat: ReturnType<typeof setTimeout> | undefined
    let healthyTimer: ReturnType<typeof setTimeout> | undefined
    const watch = () => {
      clearTimeout(heartbeat)
      heartbeat = setTimeout(() => controller.abort(), 65_000)
      heartbeat.unref?.()
    }
    watch()
    const headers: Record<string, string> = { accept: 'text/event-stream' }
    if (this.clientVersion) headers['x-podpost-client-version'] = this.clientVersion
    if (this.token) headers.authorization = `Bearer ${this.token}`
    try {
      if (this.lastId === null) {
        this.lastId = await this.handlers.loadCursor?.().catch(error => {
          this.handlers.log(`warn SSE loadCursor failed: ${String(error)}`)
          return null
        }) ?? null
      }
      if (controller !== this.controller) return
      if (this.lastId) headers['last-event-id'] = this.lastId
      const response = await this.fetchImpl(`${this.base}/api/stream`, { method: 'GET', headers, signal: controller.signal, redirect: 'error' })
      if (controller !== this.controller || this.stopped) return
      if (response.status === 401) {
        this.close()
        this.handlers.onUnauthorized?.()
        return
      }
      if (!response.ok) throw new ServerError(`实时连接失败（HTTP ${response.status}）`, response.status)
      const baseline = response.headers.get('x-podpost-event-id')
      if (!this.lastId && baseline) this.checkpoint(baseline)
      if (controller !== this.controller) return
      // Only reset backoff attempts after the stream stays healthy for `healthyMs` (default 10s),
      // or after a heartbeat ping lands cleanly. Immediate HTTP 200 disconnects must keep backing off.
      const healthyMs = this.retry.healthyMs ?? 10_000
      healthyTimer = setTimeout(() => {
        if (controller === this.controller && !this.stopped) this.attempts = 0
      }, healthyMs)
      healthyTimer.unref?.()
      this.handlers.onState('connected')
      if (response.body) {
        const decoder = new TextDecoder()
        const parser = new SseParser()
        for await (const chunk of response.body) {
          if (controller !== this.controller || this.stopped) return
          watch()
          const parsed = parser.push(decoder.decode(chunk, { stream: true }))
          if (parsed.heartbeat) this.attempts = 0
          for (const event of parsed.events) {
            if (controller !== this.controller) return
            if (event.event !== 'stream_reset' && event.id && this.lastId && Number(event.id) <= Number(this.lastId)) continue
            try {
              await this.handlers.onEvent(event)
            } catch (eventError) {
              // Isolate business/storage handler failures from the SSE transport socket.
              this.handlers.log(`warn Lite SSE 事件处理异常 (${event.event}): ${String(eventError)}`)
              try {
                this.handlers.onEventError?.(event, eventError)
              } catch { /* Never let error hook kill the socket. */ }
            }
            // Advance in-memory cursor regardless of downstream handler failure so a poison event
            // cannot force a tight replay loop.
            if (event.id && controller === this.controller) this.checkpoint(event.id)
          }
        }
      }
    } catch {
      if (controller !== this.controller || this.stopped) return
      this.handlers.log('Lite SSE 连接中断，将重试')
    } finally {
      clearTimeout(heartbeat)
      clearTimeout(healthyTimer)
      if (controller === this.controller) this.controller = null
    }
    if (this.stopped) return
    this.handlers.onState('disconnected')
    this.schedule()
  }

  /** Updates in-memory `lastId` immediately, then schedules best-effort debounced cursor persistence. */
  private checkpoint(id: string): void {
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) return
    this.lastId = id
    if (!this.handlers.saveCursor) return
    this.pendingCursor = id
    const flushMs = this.retry.cursorFlushMs ?? 50
    if (flushMs <= 0) {
      this.flushCursorNow()
      return
    }
    if (!this.cursorTimer) {
      this.cursorTimer = setTimeout(() => {
        this.cursorTimer = null
        this.flushCursorNow()
      }, flushMs)
      this.cursorTimer.unref?.()
    }
  }

  private flushCursorNow(): void {
    if (this.cursorTimer) {
      clearTimeout(this.cursorTimer)
      this.cursorTimer = null
    }
    if (this.flushingCursor || !this.pendingCursor || !this.handlers.saveCursor) return
    const target = this.pendingCursor
    this.pendingCursor = null
    this.flushingCursor = true
    void this.handlers.saveCursor(target)
      .catch(error => this.handlers.log(`warn SSE saveCursor(${target}) failed: ${String(error)}`))
      .finally(() => {
        this.flushingCursor = false
        if (this.pendingCursor && this.pendingCursor !== target) this.flushCursorNow()
      })
  }
}
