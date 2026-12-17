// Why a handoff failed, when its own text says so: the target model refused, or the
// upstream API answered with an error. Pure rules so the panel and the bridge agree.
import type { FailureKind } from './protocol'

/** A refusal from the model provider's safety layer. */
const POLICY: RegExp[] = [
  /\bsafeguards?\s+flagged\b/i,
  /\bflagged\s+this\s+message\b/i,
  /\bDetails:\s*'\[[a-z][\w-]*\]'/i,
  /\b(?:content|usage)\s+polic(?:y|ies)\b/i
]

/** An answer from the API itself, not from the agent. */
const API: RegExp[] = [
  /\bAPI\s+Error\b/i,
  /\boverloaded_error\b/i,
  /\brate_limit(?:_error)?\b/i,
  /\bModelError\b/,
  /\binsufficient_quota\b/i,
  /\b(?:api|server|authentication|permission|invalid_request|service_unavailable|internal_server)_error\b/i,
  /\bHTTP\s*(?:429|500|502|503|504|529)\b/i,
  /^\s*(?:429|500|502|503|504|529)\b/m
]

/** A reply body is only an error when it opens like one; a result may quote one. */
const STRONG_START: RegExp[] = [
  /^(?:API\s+Error|ModelError)\b/i,
  /^(?:overloaded_error|rate_limit|insufficient_quota|api_error|server_error)\b/i,
  /^(?:rate_limit|authentication|permission|invalid_request|service_unavailable|internal_server)_error(?=\s*:|$)/i,
  /^safeguards?\s+flagged\b/i,
  /^Details:\s*'\[/i,
  /^(?:Your\s+)?request\s+violates\b/i,
  /^(?:HTTP\s*)?(?:429|500|502|503|504|529)\b/i
]

/** Longer replies are results: a real error body is a few lines at most. */
const MAX_ERROR_REPLY = 1200
/** Enough of the body to hold the whole error and its Details line. */
const HEAD_LINES = 3

/** `policy` wins over `api`: a refusal often arrives wrapped in `API Error: …`. */
export function classifyFailure(text: unknown): FailureKind {
  if (typeof text !== 'string') return 'other'
  const body = text.trim()
  if (!body) return 'other'
  if (POLICY.some((rule) => rule.test(body))) return 'policy'
  if (API.some((rule) => rule.test(body))) return 'api'
  return 'other'
}

/** A bot reply or worker report that is really the model's own error, not a result. */
export function replyFailure(text: unknown): FailureKind {
  if (typeof text !== 'string') return 'other'
  const body = text.trim()
  if (!body || Array.from(body).length > MAX_ERROR_REPLY) return 'other'
  // Orca prefixes a provider error when the bot's turn ends without an answer.
  const report = body.replace(/^[^\r\n]{1,160}['’]s turn failed:\s*/i, '')
  const first = report.split('\n', 1)[0] ?? ''
  if (!STRONG_START.some((rule) => rule.test(first))) return 'other'
  return classifyFailure(report.split('\n').slice(0, HEAD_LINES).join(' '))
}

/** The conclusion a card shows; a plain failure keeps its own error line. */
export function failureLabel(kind: FailureKind | undefined): string {
  return kind === 'policy' ? '目标模型拒绝处理' : kind === 'api' ? '接口错误' : ''
}

/** The raw error, one line and bounded, for a fold under the conclusion. */
export function summarizeFailure(text: unknown, limit = 240): string {
  const flat = (typeof text === 'string' ? text : text == null ? '' : String(text)).replace(/\s+/g, ' ').trim()
  const chars = Array.from(flat)
  return chars.length > limit ? `${chars.slice(0, Math.max(1, limit - 1)).join('').trimEnd()}…` : flat
}
