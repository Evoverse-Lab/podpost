'use strict'

// Exit codes are part of the agent contract (docs/agent-api.md):
// 0 success, 2 bad arguments, 3 card not found, 4 conflict, 5 auth failure.
const EXIT = Object.freeze({ ok: 0, error: 1, usage: 2, missing: 3, conflict: 4, auth: 5 })

class PodpostError extends Error {
  constructor(message, exitCode = EXIT.error, code = 'error') {
    super(message)
    this.name = 'PodpostError'
    this.exitCode = exitCode
    this.code = code
  }
}

const usageError = (message) => new PodpostError(message, EXIT.usage, 'invalid_params')
const missingError = (message) => new PodpostError(message, EXIT.missing, 'not_found')
const conflictError = (message) => new PodpostError(message, EXIT.conflict, 'conflict')
const authError = (message) => new PodpostError(message, EXIT.auth, 'unauthorized')

/** Maps a lite server error response onto the CLI exit codes. */
function httpError(status, payload) {
  const code = typeof payload?.error === 'string' ? payload.error : `http_${status}`
  const message = typeof payload?.message === 'string' && payload.message ? payload.message : `服务端返回 HTTP ${status}`
  if (status === 401 || status === 403) return new PodpostError(message, EXIT.auth, code)
  if (status === 404 || code === 'message_not_found') return new PodpostError(message, EXIT.missing, code)
  if (status === 409 || code === 'id_conflict' || /claim/.test(code)) return new PodpostError(message, EXIT.conflict, code)
  if (status >= 400 && status < 500) return new PodpostError(message, EXIT.usage, code)
  return new PodpostError(message, EXIT.error, code)
}

const SERIALIZED_HELPER_CODE = 'serialized_helper_content'
const SERIALIZED_HELPER_MESSAGE =
  'Rejected: card content appears to be the serialized runtime helper function content(value) instead of actual message text. Assign your text to a different variable name (for example, cardBody) or use content_file, then retry.'

function isSingleFunctionBlock(source, openBraceIndex) {
  let depth = 0
  let quote = null
  let lineComment = false
  let blockComment = false
  for (let i = openBraceIndex; i < source.length; i++) {
    const ch = source[i]
    const next = source[i + 1]
    if (lineComment) {
      if (ch === '\n' || ch === '\r') lineComment = false
      continue
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false
        i++
      }
      continue
    }
    if (quote) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '/' && next === '/') {
      lineComment = true
      i++
      continue
    }
    if (ch === '/' && next === '*') {
      blockComment = true
      i++
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) return i === source.length - 1
      if (depth < 0) return false
    }
  }
  return false
}

function isSerializedHelperContent(value) {
  if (typeof value !== 'string') return false
  let body = value.trim()
  while (body.startsWith('@')) {
    const match = /^@[^\s@,;，；:：]+(?:[ \t]*[,，:：])?\s+/.exec(body)
    if (!match) break
    body = body.slice(match[0].length)
  }
  const header = /^function\s+content\s*\(\s*value\s*\)\s*\{/.exec(body)
  if (!header || !body.endsWith('}')) return false
  if (!/\biteratorKey\b/.test(body) || !/\bemitBlock\b/.test(body)) return false
  return isSingleFunctionBlock(body, header[0].length - 1)
}

function assertSafeContent(value) {
  if (isSerializedHelperContent(value)) {
    throw new PodpostError(SERIALIZED_HELPER_MESSAGE, EXIT.usage, SERIALIZED_HELPER_CODE)
  }
}

module.exports = {
  EXIT,
  PodpostError,
  usageError,
  missingError,
  conflictError,
  authError,
  httpError,
  SERIALIZED_HELPER_CODE,
  SERIALIZED_HELPER_MESSAGE,
  isSerializedHelperContent,
  assertSafeContent
}
