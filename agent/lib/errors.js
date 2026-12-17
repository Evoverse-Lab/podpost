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

module.exports = { EXIT, PodpostError, usageError, missingError, conflictError, authError, httpError }
