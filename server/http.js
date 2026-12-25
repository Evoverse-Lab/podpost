'use strict'

class ApiError extends Error {
  constructor(status, code, message, details, headers) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
    this.headers = headers
  }
}

function ensure(condition, status, code, message) {
  if (!condition) throw new ApiError(status, code, message)
}

function identifier(value) {
  ensure(typeof value === 'string' && value.length && value.isWellFormed() && !value.includes('\0'),
    400, 'invalid_id', 'Expected a nonempty identifier.')
  return value
}

async function bytes(req, limit) {
  const tooLarge = () => new ApiError(413, 'payload_too_large', 'Request exceeds the size limit.')
  // Drain oversized requests without buffering them or destroying the response socket.
  if (Number(req.headers['content-length']) > limit) {
    req.resume()
    throw tooLarge()
  }
  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) {
      req.resume()
      throw tooLarge()
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

async function json(req) {
  const body = await bytes(req, 1024 * 1024)
  let value
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) } catch {}
  ensure(value && typeof value === 'object' && !Array.isArray(value),
    400, 'invalid_json', 'Expected a UTF-8 JSON object.')
  return value
}

function respond(res, status, payload, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers })
  res.end(JSON.stringify(payload))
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
  ensure(!isSerializedHelperContent(value), 400, SERIALIZED_HELPER_CODE, SERIALIZED_HELPER_MESSAGE)
}

module.exports = {
  ApiError,
  ensure,
  identifier,
  bytes,
  json,
  respond,
  SERIALIZED_HELPER_CODE,
  SERIALIZED_HELPER_MESSAGE,
  isSerializedHelperContent,
  assertSafeContent
}
