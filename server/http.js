'use strict'

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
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

function respond(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

module.exports = { ApiError, ensure, identifier, bytes, json, respond }
