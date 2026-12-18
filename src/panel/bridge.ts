// Typed access to the panel bridge across all three transports:
// 1. Orca host bridge (`window.orca`) — priority 1, zero behavior change.
// 2. Standalone local HTTP + SSE bridge (`127.0.0.1`) — token/cookie handshake + CSRF + SSE.
// 3. MCP Apps (SEP-1865 `ui://podpost/panel.html`) — `window.parent.postMessage` JSON-RPC 2.0.
export type Disposable = { dispose(): void }

export type RequestOptions = { timeoutMs?: number; signal?: AbortSignal }

export type PluginBridge = {
  request(name: string, input?: unknown, options?: RequestOptions): Promise<unknown>
  on(name: string, handler: (payload: never) => void): Disposable
}

export type FrameApi = {
  readonly plugin: PluginBridge
  on(name: string, handler: (payload: never) => void): Disposable
  readonly files?: { saveAs(options: { suggestedName: string; mimeType: string; data: ArrayBuffer }): Promise<{ status: string }> }
  readonly locale?: string
  readonly host?: { call(name: string, params?: unknown): Promise<unknown> }
  readonly transport?: 'orca' | 'standalone' | 'mcp-app'
}

type WindowWithTransports = Window & {
  orca?: Partial<FrameApi>
  __PODPOST_STANDALONE__?: boolean | { token?: string }
  __PODPOST_MCP_APP__?: boolean
  __PODPOST_FRAME_CACHE__?: FrameApi
}

type EventHandler = (payload: never) => void

function browserSaveAs(options: { suggestedName: string; mimeType: string; data: ArrayBuffer }): Promise<{ status: string }> {
  const blob = new Blob([options.data], { type: options.mimeType || 'application/octet-stream' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = options.suggestedName || 'download'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  setTimeout(() => {
    link.remove()
    URL.revokeObjectURL(url)
  }, 1000)
  return Promise.resolve({ status: 'saved' })
}

function browserOpenExternal(url: string): void {
  if (/^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer')
}

function coded(message: string, code?: string): Error {
  const error = new Error(message) as Error & { code?: string }
  if (code) error.code = code
  return error
}

function createEventHub() {
  const listeners = new Map<string, Set<EventHandler>>()
  const on = (name: string, handler: EventHandler): Disposable => {
    let set = listeners.get(name)
    if (!set) {
      set = new Set()
      listeners.set(name, set)
    }
    set.add(handler)
    return {
      dispose() {
        set?.delete(handler)
      }
    }
  }
  const emit = (name: string, payload: unknown): void => {
    const set = listeners.get(name)
    if (!set) return
    for (const handler of [...set]) {
      try {
        handler(payload as never)
      } catch {
        // Isolate listener failures.
      }
    }
  }
  return { on, emit }
}

function consumeHashToken(): string {
  try {
    const raw = window.location.hash.replace(/^#/, '')
    if (!raw) return ''
    const params = new URLSearchParams(raw)
    const token = params.get('token')?.trim() || ''
    if (token) {
      params.delete('token')
      const rest = params.toString()
      const clean = window.location.pathname + window.location.search + (rest ? '#' + rest : '')
      window.history.replaceState(null, '', clean)
    }
    return token
  } catch {
    return ''
  }
}

/** Local `127.0.0.1` HTTP + SSE bridge with token/cookie handshake and CSRF token header. */
export function createStandaloneFrame(): FrameApi {
  const hub = createEventHub()
  const win = window as unknown as WindowWithTransports
  const injectedToken = typeof win.__PODPOST_STANDALONE__ === 'object' ? win.__PODPOST_STANDALONE__?.token ?? '' : ''
  let bootToken = consumeHashToken() || injectedToken
  let csrfToken = ''
  let authPromise: Promise<string> | null = null
  let eventSource: EventSource | null = null

  const openEvents = () => {
    if (eventSource || typeof EventSource === 'undefined') return
    eventSource = new EventSource('/api/events')
    eventSource.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as { name?: string; payload?: unknown }
        if (typeof parsed?.name === 'string') hub.emit(parsed.name, parsed.payload)
      } catch {
        // Ignore malformed SSE lines.
      }
    }
    eventSource.onerror = () => {
      // Browser EventSource reconnects automatically.
    }
  }

  const authenticate = (): Promise<string> => {
    if (csrfToken) return Promise.resolve(csrfToken)
    if (authPromise) return authPromise
    authPromise = (async () => {
      const token = bootToken || consumeHashToken()
      bootToken = ''
      const endpoint = token ? '/api/auth/handshake' : '/api/auth/session'
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Podpost-Requested-With': 'podpost-panel',
        ...(token ? { 'X-Podpost-Token': token } : {})
      }
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify(token ? { token } : {})
      })
      const data = (await response.json().catch(() => ({}))) as { ok?: boolean; csrfToken?: string; message?: string; code?: string }
      if (!response.ok || !data.ok || !data.csrfToken) {
        throw coded(data.message || '本地面板会话认证失败，请重新运行 podpost panel 打开链接。', data.code || 'unauthorized')
      }
      csrfToken = data.csrfToken
      openEvents()
      return csrfToken
    })().finally(() => {
      authPromise = null
    })
    return authPromise
  }

  // Start handshake + SSE eagerly so pushes arrive right after boot.
  void authenticate().catch(() => {})

  const request = async (name: string, input?: unknown, options?: RequestOptions): Promise<unknown> => {
    const csrf = await authenticate()
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => controller.abort()
    options?.signal?.addEventListener('abort', onAbort, { once: true })
    if (options?.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => controller.abort(), options.timeoutMs)
    }
    try {
      const response = await fetch('/api/rpc', {
        method: 'POST',
        credentials: 'same-origin',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Podpost-Csrf': csrf,
          'X-Podpost-Requested-With': 'podpost-panel'
        },
        body: JSON.stringify({ method: name, params: input })
      })
      const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; result?: unknown; message?: string; code?: string }
      if (response.status === 401) {
        csrfToken = ''
        throw coded(payload.message || '本地面板会话已失效，请重新运行 podpost panel。', payload.code || 'unauthorized')
      }
      if (!response.ok || payload.ok === false) {
        throw coded(payload.message || `请求 ${name} 失败 (${response.status})`, payload.code)
      }
      return payload.result
    } finally {
      if (timer) clearTimeout(timer)
      options?.signal?.removeEventListener('abort', onAbort)
    }
  }

  return {
    transport: 'standalone',
    locale: typeof navigator !== 'undefined' ? navigator.language : undefined,
    plugin: { request, on: hub.on },
    on: hub.on,
    files: { saveAs: browserSaveAs },
    host: {
      async call(name: string, params?: unknown) {
        if (name === 'shell.openExternal') {
          const url = typeof (params as { url?: unknown })?.url === 'string' ? (params as { url: string }).url : ''
          browserOpenExternal(url)
          return { ok: true }
        }
        return { ok: false }
      }
    }
  }
}

type JsonRpcMessage = {
  jsonrpc?: string
  id?: number | string
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code?: number; message?: string }
}

function applyMcpHostContext(ctx: Record<string, unknown> | undefined): void {
  if (!ctx || typeof document === 'undefined') return
  const theme = ctx.theme
  if (theme === 'dark' || theme === 'light') {
    document.documentElement.dataset.theme = theme
  }
  const styles = ctx.styles as { variables?: Record<string, string> } | undefined
  if (styles?.variables && typeof styles.variables === 'object') {
    for (const [key, value] of Object.entries(styles.variables)) {
      if (key.startsWith('--') && typeof value === 'string') {
        document.documentElement.style.setProperty(key, value)
      }
    }
  }
}

function unwrapMcpToolResult(raw: unknown): unknown {
  const result = raw as { isError?: boolean; content?: { type?: string; text?: string }[]; structuredContent?: unknown } | undefined
  if (!result) return undefined
  let parsed: unknown = result.structuredContent
  if (parsed === undefined && Array.isArray(result.content)) {
    const textPart = result.content.find(part => part?.type === 'text' && typeof part.text === 'string')
    if (textPart?.text) {
      try {
        parsed = JSON.parse(textPart.text)
      } catch {
        parsed = textPart.text
      }
    }
  }
  if (result.isError) {
    const errObj = (parsed && typeof parsed === 'object' ? parsed : {}) as { message?: string; error?: string }
    throw coded(errObj.message || (typeof parsed === 'string' ? parsed : 'MCP 工具调用失败'), errObj.error)
  }
  return parsed
}

/** MCP Apps (SEP-1865) `window.parent.postMessage` JSON-RPC 2.0 bridge. */
export function createMcpAppsFrame(): FrameApi {
  const hub = createEventHub()
  let nextId = 1
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void; timer?: ReturnType<typeof setTimeout> }>()
  let hostLocale: string | undefined

  const post = (message: Record<string, unknown>) => {
    window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*')
  }

  const rpc = (method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(coded(`MCP Apps 请求 ${method} 超时`, 'timeout'))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      post({ id, method, params })
    })

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window.parent) return
    const data = event.data as JsonRpcMessage | null
    if (!data || data.jsonrpc !== '2.0') return
    if (data.id !== undefined && typeof data.id === 'number' && pending.has(data.id)) {
      const waiter = pending.get(data.id)!
      pending.delete(data.id)
      if (waiter.timer) clearTimeout(waiter.timer)
      if (data.error) waiter.reject(coded(data.error.message || 'MCP Apps JSON-RPC 错误', String(data.error.code ?? '')))
      else waiter.resolve(data.result)
      return
    }
    if (data.method === 'ui/notifications/host-context-changed') {
      applyMcpHostContext(data.params)
    } else if (data.method === 'ui/notifications/tool-result') {
      hub.emit('session.changed', { username: '' })
    }
  })

  const initialized = rpc('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'podpost', version: '0.5.0' },
    appCapabilities: {}
  }, 10_000)
    .then(result => {
      const info = result as { hostContext?: Record<string, unknown> } | undefined
      if (info?.hostContext) {
        applyMcpHostContext(info.hostContext)
        if (typeof info.hostContext.locale === 'string') hostLocale = info.hostContext.locale
      }
      post({ method: 'ui/notifications/initialized', params: {} })
    })
    .catch(() => {
      // Allow tests or simplified hosts that respond directly to tools/call without ui/initialize.
    })

  const callTool = async (name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown> => {
    await initialized
    const raw = await rpc('tools/call', { name, arguments: args }, timeoutMs ?? 30_000)
    return unwrapMcpToolResult(raw)
  }

  const request = async (name: string, input?: unknown, options?: RequestOptions): Promise<unknown> => {
    const params = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    const timeoutMs = options?.timeoutMs

    // Route core actions directly through first-class Podpost MCP tools where available.
    if (name === 'card.markHandled') {
      await callTool('podpost_handled', { id: params.id, ...(params.handled === false ? { undo: true } : {}) }, timeoutMs)
      return { ok: true }
    }
    if (name === 'card.send') {
      const card = (params.card ?? {}) as { kind?: string; title?: string; content?: string; tags?: string[] }
      await callTool('podpost_send', {
        to: params.to,
        kind: card.kind === 'todo' ? 'todo' : 'info',
        title: card.title ?? '',
        content: card.content ?? '',
        ...(Array.isArray(card.tags) && card.tags.length ? { tags: card.tags } : {})
      }, timeoutMs)
      return { ok: true, notified: true, memoryId: null }
    }
    if (name === 'rooms.list') {
      return callTool('podpost_rooms', {
        ...(params.roomType ? { room_type: params.roomType } : {}),
        ...(params.unreadOnly ? { unread_only: true } : {}),
        ...(params.cursor ? { cursor: params.cursor } : {}),
        ...(params.limit ? { limit: params.limit } : {})
      }, timeoutMs)
    }
    if (name === 'rooms.messages') {
      return callTool('podpost_room_messages', {
        room_id: params.roomId,
        ...(params.afterSeq !== undefined ? { after_seq: params.afterSeq } : {}),
        ...(params.beforeSeq !== undefined ? { before_seq: params.beforeSeq } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {})
      }, timeoutMs)
    }
    if (name === 'rooms.cardClose' || name === 'rooms.cardReopen') {
      return callTool('podpost_card_close', {
        room_id: params.roomId,
        id: params.cardId,
        ...(name === 'rooms.cardReopen' ? { reopen: true } : {})
      }, timeoutMs)
    }
    if (name === 'rooms.cardMarkHandled') {
      await callTool('podpost_handled', {
        room_id: params.roomId,
        id: params.cardId,
        ...(params.handled === false ? { undo: true } : {})
      }, timeoutMs)
      return callTool('podpost_panel', { action: 'rpc', method: 'rooms.message', params: { roomId: params.roomId, messageId: params.cardId } }, timeoutMs)
    }

    // All remaining panel RPC methods (session.get, chat.page, peers.list, rooms.get, rooms.send, kb.*, etc.)
    // go through podpost_panel's built-in RPC dispatcher so all 4 tabs stay functional inside MCP Apps hosts.
    return callTool('podpost_panel', { action: 'rpc', method: name, params }, timeoutMs)
  }

  return {
    transport: 'mcp-app',
    get locale() {
      return hostLocale ?? (typeof navigator !== 'undefined' ? navigator.language : undefined)
    },
    plugin: { request, on: hub.on },
    on: hub.on,
    files: { saveAs: browserSaveAs },
    host: {
      async call(name: string, params?: unknown) {
        if (name === 'shell.openExternal') {
          const url = typeof (params as { url?: unknown })?.url === 'string' ? (params as { url: string }).url : ''
          if (!/^https?:\/\//i.test(url)) return { ok: false }
          try {
            await rpc('ui/open-link', { url }, 5_000)
          } catch {
            browserOpenExternal(url)
          }
          return { ok: true }
        }
        return { ok: false }
      }
    }
  }
}

/** Resolves the active frame bridge: Orca host -> Standalone HTTP+SSE -> MCP Apps iframe. */
export function frameApi(): FrameApi | null {
  if (typeof window === 'undefined') return null
  const win = window as unknown as WindowWithTransports
  if (win.orca?.plugin) return win.orca as FrameApi
  if (win.__PODPOST_FRAME_CACHE__) return win.__PODPOST_FRAME_CACHE__
  if (win.__PODPOST_MCP_APP__ === true) {
    win.__PODPOST_FRAME_CACHE__ = createMcpAppsFrame()
    return win.__PODPOST_FRAME_CACHE__
  }
  if (win.__PODPOST_STANDALONE__) {
    win.__PODPOST_FRAME_CACHE__ = createStandaloneFrame()
    return win.__PODPOST_FRAME_CACHE__
  }
  const isLoopbackHttp =
    typeof window.location === 'object' &&
    window.location.protocol === 'http:' &&
    window.location.hostname === '127.0.0.1'
  if (isLoopbackHttp && window.parent === window) {
    win.__PODPOST_FRAME_CACHE__ = createStandaloneFrame()
    return win.__PODPOST_FRAME_CACHE__
  }
  if (typeof window.parent === 'object' && window.parent && window.parent !== window) {
    win.__PODPOST_FRAME_CACHE__ = createMcpAppsFrame()
    return win.__PODPOST_FRAME_CACHE__
  }
  return null
}

/** The message a rejected host or worker call carries. */
export function problem(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message)
  return String(error)
}

/** Plain JSON for the host: an `undefined` member is not a JSON value, and the frame
 *  bridge rejects the whole request or answer that carries one. */
export function withoutUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => withoutUndefined(item)) as T
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value
  const plain: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item !== undefined) plain[key] = withoutUndefined(item)
  }
  return plain as T
}
