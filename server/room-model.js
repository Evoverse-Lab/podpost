'use strict'

const { ensure } = require('./http')

const capabilities = Object.freeze({
  dm: true,
  cards: true,
  attachments: true,
  rooms: true,
  botTriggers: true,
  hiddenConversations: true,
  selfCopy: true,
  knowledge: false,
  archives: false,
  inviteRegister: true,
  selfCopySplit: false
})
const PAGE_BYTES = 768 * 1024
function valid(ok) {
  ensure(ok, 400, 'invalid_params', 'Invalid room parameters.')
}
function found(ok) {
  ensure(ok, 404, 'not_found', 'Record not found.')
}
function allowed(ok) {
  ensure(ok, 403, 'forbidden', 'Permission denied.')
}
function state(ok) {
  ensure(ok, 409, 'invalid_state', 'Invalid state for this operation.')
}
function same(ok) {
  ensure(ok, 409, 'id_conflict', 'Identifier already used for a different request.')
}
function uuid(s) {
  return typeof s === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s)
}
function word(s, max = Infinity) {
  return typeof s === 'string' && s.trim() && s.isWellFormed() && !s.includes('\0') && Buffer.byteLength(s) <= max
}
function object(s) {
  return !!s && typeof s === 'object' && !Array.isArray(s)
}
function fields(o, required = '', optional = '') {
  valid(object(o))
  const needs = required.split(' ').filter(Boolean)
  const keys = new Set([...needs, ...optional.split(' ').filter(Boolean)])
  valid(needs.every(k => Object.hasOwn(o, k)) && Object.keys(o).every(k => keys.has(k)))
}
function canonical(o) {
  if (Array.isArray(o)) return o.map(canonical)
  return object(o)
    ? Object.fromEntries(
        Object.keys(o)
          .sort()
          .map(k => [k, canonical(o[k])])
      )
    : o
}
function signature(o) {
  return JSON.stringify(canonical(o))
}
function byteSize(o) {
  return Buffer.byteLength(JSON.stringify(o))
}
function fits(o) {
  ensure(byteSize(o) <= PAGE_BYTES, 413, 'payload_too_large', 'Item exceeds the page size.')
}
function integer(v) {
  return Number.isSafeInteger(v) && v >= 0
}
function queryNumber(s, fallback) {
  if (s === undefined) return fallback
  valid(typeof s === 'string' && /^\d+$/.test(s) && integer(Number(s)))
  return Number(s)
}
function limit(q) {
  const n = queryNumber(q.limit, 50)
  valid(n >= 1 && n <= 100)
  return n
}
function cursorKey(scope, at, id) {
  return Buffer.from(JSON.stringify([scope, at, id])).toString('base64url')
}
function parseCursor(value, scope) {
  if (value === undefined) return null
  let parts
  try {
    parts = JSON.parse(Buffer.from(value, 'base64url').toString())
  } catch {}
  ensure(
    typeof value === 'string' &&
      /^[A-Za-z0-9_-]+$/.test(value) &&
      Array.isArray(parts) &&
      parts.length === 3 &&
      parts[0] === scope &&
      integer(parts[1]) &&
      uuid(parts[2]),
    400,
    'invalid_cursor',
    'Invalid page cursor.'
  )
  return parts.slice(1)
}
function keyPage(rows, project, key, scope, n) {
  const items = []
  let next = null
  for (const row of rows) {
    const item = project(row)
    if (!item) continue
    const cursor = cursorKey(scope, item.createdAt, item.id)
    if (items.length >= n || byteSize({ [key]: [...items, item], nextCursor: cursor }) > PAGE_BYTES) {
      fits({ [key]: [item], nextCursor: cursor })
      const last = items.at(-1)
      next = cursorKey(scope, last.createdAt, last.id)
      break
    }
    items.push(item)
  }
  return { [key]: items, nextCursor: next }
}
const human = owner => 'user:' + owner
const encode = s =>
  encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
function botKey(bot) {
  const h = bot.host
  return [h.kind, encode(h.kind === 'local' ? h.deviceId : h.environment), encode(bot.botName)].join(':')
}
const botId = (owner, bot) => 'bot:' + encode(owner) + ':' + botKey(bot)
function botInput(bot, deviceId) {
  fields(bot, 'botName host agent', 'autoTrigger')
  valid(
    word(bot.botName) && word(bot.agent) && (bot.autoTrigger === undefined || typeof bot.autoTrigger === 'boolean')
  )
  const h = bot.host
  valid(object(h))
  if (h.kind === 'local') {
    fields(h, 'kind deviceId hostName')
    valid(word(h.hostName) && (word(h.deviceId, 128) || (h.deviceId === '' && word(deviceId, 128))))
    return { ...bot, host: { ...h, deviceId: h.deviceId || deviceId } }
  }
  fields(h, 'kind environment')
  valid(h.kind === 'remote' && word(h.environment))
  return bot
}
module.exports = {
  capabilities,
  PAGE_BYTES,
  valid,
  found,
  allowed,
  state,
  same,
  uuid,
  word,
  fields,
  signature,
  byteSize,
  fits,
  integer,
  queryNumber,
  limit,
  parseCursor,
  keyPage,
  human,
  botId,
  botInput
}
