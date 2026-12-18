// Security primitives for the local 127.0.0.1 standalone panel daemon:
// strict Host header validation (anti DNS-rebinding), strict Origin & Sec-Fetch-Site checks
// (anti cross-site / CSRF), constant-time token comparison, and HttpOnly SameSite=Strict sessions.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

export const SESSION_COOKIE_NAME = 'podpost_session'

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store'
}

export const PANEL_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ')

export function generateToken(bytes = 32): string {
  return randomBytes(bytes).toString('hex')
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b) return false
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

export function expectedOrigin(port: number): string {
  return `http://127.0.0.1:${port}`
}

/** Strict Host header check: rejects DNS rebinding (`evil.com:<port>`, `localhost:<port>`, etc.). */
export function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (typeof hostHeader !== 'string') return false
  return hostHeader.trim() === `127.0.0.1:${port}`
}

/** Strict Origin check: rejects any cross-origin webpage. */
export function isAllowedOrigin(originHeader: string | undefined, port: number, required: boolean): boolean {
  if (originHeader === undefined || originHeader === '') return !required
  return originHeader.trim() === expectedOrigin(port)
}

/** Rejects browser cross-site / same-site fetch attempts while permitting same-origin and direct local clients. */
export function isAllowedFetchSite(header: string | undefined): boolean {
  if (!header) return true
  const value = header.trim().toLowerCase()
  return value === 'same-origin' || value === 'none'
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {}
  if (!cookieHeader) return cookies
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (key) cookies[key] = val
  }
  return cookies
}

export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()]
  if (Array.isArray(raw)) return raw[0]
  return typeof raw === 'string' ? raw : undefined
}

export type SessionRecord = {
  id: string
  csrfToken: string
  createdAt: number
}

export class SessionRegistry {
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly maxSessions: number

  constructor(maxSessions = 64) {
    this.maxSessions = maxSessions
  }

  create(): SessionRecord {
    if (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value
      if (oldest) this.sessions.delete(oldest)
    }
    const record: SessionRecord = {
      id: generateToken(32),
      csrfToken: generateToken(32),
      createdAt: Date.now()
    }
    this.sessions.set(record.id, record)
    return record
  }

  getFromRequest(req: IncomingMessage): SessionRecord | null {
    const cookies = parseCookies(headerValue(req, 'cookie'))
    const id = cookies[SESSION_COOKIE_NAME]
    if (!id) return null
    for (const [storedId, record] of this.sessions) {
      if (constantTimeEqual(storedId, id)) return record
    }
    return null
  }

  verifyCsrf(req: IncomingMessage): SessionRecord | null {
    const record = this.getFromRequest(req)
    if (!record) return null
    const csrf = headerValue(req, 'x-podpost-csrf') || ''
    return constantTimeEqual(record.csrfToken, csrf) ? record : null
  }

  cookieHeader(record: SessionRecord): string {
    return `${SESSION_COOKIE_NAME}=${record.id}; HttpOnly; SameSite=Strict; Path=/`
  }

  clear(): void {
    this.sessions.clear()
  }
}
