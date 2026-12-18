// Zero-dependency local 127.0.0.1 HTTP + SSE server hosting the real 4-Tab Podpost panel
// and background ContextDesk service (live SSE, native OS notifications, room @Bot router).
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { CompositeAdapter } from '../host/composite-adapter'
import type { HostAdapter, HostAdapterCallbacks } from '../host/types'
import { start, type ContextDesk, type WorkerOptions } from '../worker'
import { defaultPodpostHome, removePanelState, writePanelState, type PanelLockState } from './lock'
import { createStandaloneWorkerRuntime, type StandaloneWorkerRuntime } from './runtime'
import {
  constantTimeEqual,
  generateToken,
  headerValue,
  isAllowedFetchSite,
  isAllowedHost,
  isAllowedOrigin,
  PANEL_CSP,
  SECURITY_HEADERS,
  SessionRegistry
} from './security'

const MAX_RPC_BODY_BYTES = 4 * 1024 * 1024 // 4 MiB (supports chunked 30MB attachment staging)
const SSE_HEARTBEAT_MS = 25_000
const PODPOST_VERSION = '0.5.0'

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#123A4D" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8 H18 A3 3 0 0 1 21 11 V15 A3 3 0 0 1 18 18 H11 L7 21 V18 H6 A3 3 0 0 1 3 15 V11 A3 3 0 0 1 6 8"/><circle cx="8.5" cy="13" r="0.6" fill="#123A4D"/><circle cx="12" cy="13" r="0.6" fill="#123A4D"/><circle cx="15.5" cy="13" r="0.6" fill="#123A4D"/><path d="M9 8 C10.5 6.8 11.6 5 12 2.8 C13 4.6 14.2 6.6 15.5 8"/></svg>`

export type StandaloneServerOptions = {
  port?: number
  podpostHome?: string
  panelHtml?: string
  panelHtmlPath?: string
  token?: string
  writeLock?: boolean
  version?: string
  adapters?: HostAdapter[]
  createAdapters?: (callbacks: HostAdapterCallbacks, storage: OrcaWorkerApi['storage']) => HostAdapter[]
  workerOptions?: WorkerOptions
  log?: (message: string) => void
}

export type StandaloneServerHandle = {
  readonly server: Server
  readonly port: number
  readonly url: string
  readonly launchUrl: string
  readonly token: string
  readonly desk: ContextDesk
  readonly runtime: StandaloneWorkerRuntime
  readonly podpostHome: string
  close(): Promise<void>
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    ...extraHeaders
  })
  res.end(text)
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let total = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += buf.length
      if (total > maxBytes) {
        reject(Object.assign(new Error('请求体超过大小限制'), { status: 413, code: 'payload_too_large' }))
        req.destroy()
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function loadDefaultPanelHtml(customPath?: string): string {
  const candidates = [
    ...(customPath ? [customPath] : []),
    join(process.cwd(), 'agent', 'panel-ui.html')
  ]
  for (const file of candidates) {
    if (file && existsSync(file)) return readFileSync(file, 'utf8')
  }
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Podpost</title></head><body><p>Podpost panel bundle not built. Run: node scripts/build-standalone-panel.mjs</p></body></html>'
}

function prepareStandaloneHtml(rawHtml: string): string {
  const bootstrap = [
    '<link rel="manifest" href="/manifest.webmanifest">',
    '<link rel="icon" type="image/svg+xml" href="/icon.svg">',
    '<script>window.__PODPOST_STANDALONE__=true;document.documentElement.dataset.podpostTheme="auto";</script>'
  ].join('\n  ')
  if (rawHtml.includes('<!--PODPOST_BOOTSTRAP-->')) {
    return rawHtml.replace('<!--PODPOST_BOOTSTRAP-->', bootstrap)
  }
  if (rawHtml.includes('</head>')) {
    return rawHtml.replace('</head>', `${bootstrap}</head>`)
  }
  return bootstrap + rawHtml
}

export async function startStandaloneServer(options: StandaloneServerOptions = {}): Promise<StandaloneServerHandle> {
  const podpostHome = options.podpostHome ?? defaultPodpostHome()
  const bootToken = options.token ?? generateToken(32)
  const version = options.version ?? PODPOST_VERSION
  const log = options.log ?? (() => {})
  const sessions = new SessionRegistry()
  const sseClients = new Set<ServerResponse>()
  const panelHtml = prepareStandaloneHtml(options.panelHtml ?? loadDefaultPanelHtml(options.panelHtmlPath))
  let boundPort = options.port ?? 0
  let closed = false

  const broadcast = (name: string, payload: unknown): void => {
    if (!sseClients.size) return
    const frame = `data: ${JSON.stringify({ name, payload })}\n\n`
    for (const res of [...sseClients]) {
      try {
        res.write(frame)
      } catch {
        sseClients.delete(res)
      }
    }
  }

  const runtime = createStandaloneWorkerRuntime({
    podpostHome,
    onEvent: broadcast,
    onLog: log
  })
  runtime.hydrateFromPluginAccount()

  const desk = start(runtime.api, {
    ...options.workerOptions,
    accountHome: podpostHome,
    syncPluginAccount: true,
    createHostAdapter: (callbacks, storage) => {
      const children = options.createAdapters ? options.createAdapters(callbacks, storage) : [...(options.adapters ?? [])]
      return new CompositeAdapter(children, callbacks.log)
    }
  })

  const heartbeat = setInterval(() => {
    for (const res of [...sseClients]) {
      try {
        res.write(': ping\n\n')
      } catch {
        sseClients.delete(res)
      }
    }
  }, SSE_HEARTBEAT_MS)
  heartbeat.unref?.()

  let closePromise: Promise<void> | null = null

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(error => {
      log(`standalone http error: ${String(error)}`)
      if (!res.headersSent) {
        const status = typeof (error as { status?: number })?.status === 'number' ? (error as { status: number }).status : 500
        sendJson(res, status, {
          ok: false,
          code: (error as { code?: string })?.code || 'internal_error',
          message: error instanceof Error ? error.message : String(error)
        })
      }
    })
  })

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const hostHeader = headerValue(req, 'host')
    if (!isAllowedHost(hostHeader, boundPort)) {
      sendJson(res, 403, { ok: false, code: 'forbidden_host', message: 'Host 校验失败（仅允许 127.0.0.1 访问）' })
      return
    }

    const method = (req.method || 'GET').toUpperCase()
    const rawUrl = req.url || '/'
    const parsedUrl = new URL(rawUrl, `http://127.0.0.1:${boundPort}`)
    const pathname = parsedUrl.pathname

    // Reject browser cross-site requests on all API routes.
    const secFetchSite = headerValue(req, 'sec-fetch-site')
    const originHeader = headerValue(req, 'origin')

    if (method === 'OPTIONS') {
      // Never grant cross-origin CORS preflight.
      res.writeHead(403, SECURITY_HEADERS)
      res.end()
      return
    }

    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, pid: process.pid, version })
      return
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Security-Policy': PANEL_CSP,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(panelHtml)
      })
      res.end(panelHtml)
      return
    }

    if (method === 'GET' && pathname === '/manifest.webmanifest') {
      const manifest = JSON.stringify({
        name: 'Podpost',
        short_name: 'Podpost',
        description: 'Podpost local 4-Tab collaboration panel',
        start_url: '/',
        display: 'standalone',
        background_color: '#ffffff',
        theme_color: '#123A4D',
        icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }]
      })
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/manifest+json; charset=utf-8',
        'Content-Length': Buffer.byteLength(manifest)
      })
      res.end(manifest)
      return
    }

    if (method === 'GET' && pathname === '/icon.svg') {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Content-Length': Buffer.byteLength(ICON_SVG)
      })
      res.end(ICON_SVG)
      return
    }

    // All API endpoints below enforce same-origin + fetch-site checks.
    if (!isAllowedFetchSite(secFetchSite)) {
      sendJson(res, 403, { ok: false, code: 'forbidden_cross_site', message: '拒绝跨站请求' })
      return
    }
    if (originHeader !== undefined && !isAllowedOrigin(originHeader, boundPort, true)) {
      sendJson(res, 403, { ok: false, code: 'forbidden_origin', message: '拒绝非同源请求' })
      return
    }

    if (method === 'POST' && pathname === '/api/auth/handshake') {
      const contentType = (headerValue(req, 'content-type') || '').toLowerCase()
      if (!contentType.includes('application/json')) {
        sendJson(res, 415, { ok: false, code: 'invalid_content_type', message: '需要 application/json' })
        return
      }
      const raw = await readBody(req, 16 * 1024)
      let parsed: { token?: unknown } = {}
      try {
        parsed = raw ? (JSON.parse(raw) as { token?: unknown }) : {}
      } catch {
        sendJson(res, 400, { ok: false, code: 'invalid_json', message: 'JSON 格式错误' })
        return
      }
      const token =
        (typeof parsed.token === 'string' && parsed.token.trim()) ||
        (headerValue(req, 'x-podpost-token')?.trim() ?? '')
      if (!constantTimeEqual(token, bootToken)) {
        sendJson(res, 401, { ok: false, code: 'unauthorized', message: '访问令牌无效' })
        return
      }
      const session = sessions.create()
      sendJson(
        res,
        200,
        { ok: true, csrfToken: session.csrfToken },
        { 'Set-Cookie': sessions.cookieHeader(session) }
      )
      return
    }

    if (method === 'POST' && pathname === '/api/auth/session') {
      if (headerValue(req, 'x-podpost-requested-with') !== 'podpost-panel') {
        sendJson(res, 403, { ok: false, code: 'forbidden_csrf', message: '缺少同源请求校验头' })
        return
      }
      const session = sessions.getFromRequest(req)
      if (!session) {
        sendJson(res, 401, { ok: false, code: 'unauthorized', message: '会话未建立或已过期，请通过 podpost panel 重新打开' })
        return
      }
      sendJson(res, 200, { ok: true, csrfToken: session.csrfToken })
      return
    }

    if (method === 'GET' && pathname === '/api/events') {
      const tokenHeader = headerValue(req, 'x-podpost-token')?.trim() ?? ''
      const authorized = Boolean(sessions.getFromRequest(req)) || constantTimeEqual(tokenHeader, bootToken)
      if (!authorized) {
        sendJson(res, 401, { ok: false, code: 'unauthorized', message: 'SSE 未授权' })
        return
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      })
      res.write(': ok\n\n')
      sseClients.add(res)
      req.on('close', () => {
        sseClients.delete(res)
      })
      return
    }

    if (method === 'POST' && pathname === '/api/rpc') {
      const contentType = (headerValue(req, 'content-type') || '').toLowerCase()
      if (!contentType.includes('application/json')) {
        sendJson(res, 415, { ok: false, code: 'invalid_content_type', message: '需要 application/json' })
        return
      }
      const tokenHeader = headerValue(req, 'x-podpost-token')?.trim() ?? ''
      const directTokenAuth = constantTimeEqual(tokenHeader, bootToken)
      if (!directTokenAuth) {
        if (headerValue(req, 'x-podpost-requested-with') !== 'podpost-panel') {
          sendJson(res, 403, { ok: false, code: 'forbidden_csrf', message: '缺少 CSRF 校验头' })
          return
        }
        if (!isAllowedOrigin(originHeader, boundPort, true)) {
          sendJson(res, 403, { ok: false, code: 'forbidden_origin', message: '拒绝非同源 RPC 请求' })
          return
        }
        if (!sessions.verifyCsrf(req)) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', message: 'RPC 会话认证失败' })
          return
        }
      }

      const raw = await readBody(req, MAX_RPC_BODY_BYTES)
      let body: { method?: unknown; params?: unknown }
      try {
        body = JSON.parse(raw) as { method?: unknown; params?: unknown }
      } catch {
        sendJson(res, 400, { ok: false, code: 'invalid_json', message: 'RPC 请求体不是合法 JSON' })
        return
      }
      if (!body || typeof body.method !== 'string' || !body.method.trim()) {
        sendJson(res, 400, { ok: false, code: 'invalid_params', message: '缺少 method' })
        return
      }

      try {
        const result = await runtime.dispatch(body.method.trim(), body.params)
        sendJson(res, 200, { ok: true, result: result ?? null })
      } catch (error) {
        const code = (error as { code?: string })?.code || 'action_failed'
        const message = error instanceof Error ? error.message : String(error)
        sendJson(res, 400, { ok: false, code, message })
      }
      return
    }

    if (method === 'POST' && pathname === '/api/shutdown') {
      const tokenHeader = headerValue(req, 'x-podpost-token')?.trim() ?? ''
      if (!constantTimeEqual(tokenHeader, bootToken)) {
        sendJson(res, 401, { ok: false, code: 'unauthorized', message: '关闭守护进程需要有效访问令牌' })
        return
      }
      sendJson(res, 200, { ok: true, stopping: true })
      setImmediate(() => {
        void close()
      })
      return
    }

    sendJson(res, 404, { ok: false, code: 'not_found', message: 'Not Found' })
  }

  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    closed = true
    closePromise = (async () => {
      clearInterval(heartbeat)
      for (const client of [...sseClients]) {
        try {
          client.end()
        } catch {
          // ignore
        }
      }
      sseClients.clear()
      sessions.clear()
      desk.dispose()
      if (options.writeLock !== false) {
        removePanelState(podpostHome, process.pid)
      }
      await new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    })()
    return closePromise
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      const addr = server.address() as AddressInfo | null
      if (!addr || typeof addr === 'string') {
        reject(new Error('无法获取本地监听端口'))
        return
      }
      boundPort = addr.port
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(options.port ?? 0, '127.0.0.1')
  })

  const url = `http://127.0.0.1:${boundPort}`
  const launchUrl = `${url}/#token=${bootToken}`
  const state: PanelLockState = {
    pid: process.pid,
    port: boundPort,
    url,
    token: bootToken,
    startedAt: Date.now(),
    version
  }
  if (options.writeLock !== false && !closed) {
    writePanelState(podpostHome, state)
  }

  return {
    server,
    port: boundPort,
    url,
    launchUrl,
    token: bootToken,
    desk,
    runtime,
    podpostHome,
    close
  }
}
