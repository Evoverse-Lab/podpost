'use strict'

const { readFileSync } = require('node:fs')
const { usageError, assertSafeContent } = require('./errors')
const { LiteBackend } = require('./lite')

const STATES = new Set(['working', 'done', 'failed', 'context'])
const KINDS = new Set(['info', 'todo'])

function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    throw usageError(`无法读取 ${path}：${error.message}`)
  }
}

/** `--text` and `--text-file` are alternatives, exactly as the contract writes them. */
function textValue(values, inlineKey, fileKey, flag) {
  if (values[inlineKey] !== undefined && values[fileKey] !== undefined) {
    throw usageError(`--${flag} 与 --${flag}-file 只能给一个`)
  }
  if (values[inlineKey] !== undefined && typeof values[inlineKey] !== 'string') {
    throw usageError(`--${flag} 必须是文本`)
  }
  if (values[fileKey] !== undefined && typeof values[fileKey] !== 'string') {
    throw usageError(`--${flag}-file 必须是路径`)
  }
  if (values[fileKey] !== undefined) return readText(values[fileKey])
  return values[inlineKey]
}

function requireStringList(value, label) {
  if (value === undefined) return
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item)) {
    throw usageError(`${label} 必须是文本列表`)
  }
}

function requireFiles(files) {
  requireStringList(files, 'files')
  if (files && files.length > 4) throw usageError('一条消息最多 4 个附件')
}

function optionalFlag(value, flag) {
  if (value !== undefined && typeof value !== 'boolean') throw usageError(`${flag} 必须是布尔值`)
  return value === true
}

function requireId(id) {
  if (typeof id !== 'string' || !id) throw usageError('缺少卡片 ID')
  return id
}

/**
 * The one action layer the CLI and the MCP server share. All validation lives
 * here so both entry points agree on exit codes and error text.
 */
function createActions(config, options = {}) {
  const backend = new LiteBackend(config, options.fetchImpl ?? globalThis.fetch)
  const rooms = backend.rooms
  const leaseIdentity = { agent: config.agent, host: config.host }
  return {
    backend,
    rooms(input) { return rooms.list(input) },
    roomMessages(input) { return rooms.messages(input) },
    roomManage(input) { return rooms.manage(input) },
    cardClose(input) {
      optionalFlag(input.reopen, 'reopen')
      optionalFlag(input.archiveOnly, 'archive_only')
      return rooms.close(input)
    },
    inbox({ limit, roomId, includeRooms } = {}) {
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw usageError('--limit 必须是正整数')
      optionalFlag(includeRooms, 'include_rooms')
      if (roomId !== undefined) {
        requireId(roomId)
        if (includeRooms === false) throw usageError('room_id 与 include_rooms=false 冲突')
      }
      if (roomId !== undefined || includeRooms !== false) {
        return rooms.inbox(limit ?? 20, { roomId, includeRooms })
      }
      return backend.inbox(limit ?? 20)
    },
    claim({ id, roomId } = {}) {
      if (roomId !== undefined) return rooms.card('card_claim', roomId, requireId(id), leaseIdentity)
      return backend.claim(requireId(id))
    },
    release({ id, roomId } = {}) {
      if (roomId !== undefined) return rooms.card('card_release', roomId, requireId(id), leaseIdentity)
      return backend.release(requireId(id))
    },
    status({ id, state, note, roomId } = {}) {
      requireId(id)
      if (!STATES.has(state)) throw usageError('--state 必须是 working、done、failed 或 context')
      if (note !== undefined && typeof note !== 'string') throw usageError('--note 必须是文本')
      if (roomId !== undefined) return rooms.status(requireId(roomId), id, state, note)
      return backend.status(id, state, note)
    },
    handled({ id, undo, roomId } = {}) {
      if (roomId !== undefined) return rooms.card('card_mark_handled', roomId, requireId(id), { handled: !optionalFlag(undo, '--undo') })
      return backend.handled(requireId(id), optionalFlag(undo, '--undo'))
    },
    reply({ id, text, textFile, files, noStatus, roomId, idempotencyKey } = {}) {
      requireId(id)
      requireFiles(files)
      const content = textValue({ text, textFile }, 'text', 'textFile', 'text')
      assertSafeContent(content)
      const options = { text: content, files: files ?? [], noStatus: optionalFlag(noStatus, '--no-status'), ...(idempotencyKey !== undefined ? { idempotencyKey } : {}) }
      if (roomId !== undefined) return rooms.reply(requireId(roomId), id, options)
      return backend.reply(id, options)
    },
    send({ to, kind, title, content, contentFile, tags, files, roomId, toList, assignees, mentions, idempotencyKey } = {}) {
      if ([to, roomId, toList].filter(v => v !== undefined).length !== 1) throw usageError('请选择一个目的地 --to、--room-id 或 --to-list')
      if (to !== undefined && (typeof to !== 'string' || !to)) throw usageError('缺少 --to')
      if (to !== undefined && (assignees !== undefined || mentions !== undefined)) throw usageError('负责人和提及需要群目的地')
      if (!KINDS.has(kind)) throw usageError('--kind 必须是 info 或 todo')
      if (typeof title !== 'string' || !title) throw usageError('缺少 --title')
      requireStringList(tags, 'tags')
      requireFiles(files)
      const body = textValue({ content, contentFile }, 'content', 'contentFile', 'content')
      assertSafeContent(body)
      if (to === undefined) return rooms.send({ roomId, toList, assignees, mentions, files: files ?? [], ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        card: { kind, title, content: body ?? '', tags: tags ?? [] } })
      return backend.send({ to, kind, title, content: body ?? '', tags: tags ?? [], files: files ?? [], ...(idempotencyKey !== undefined ? { idempotencyKey } : {}) })
    },
    whoami() {
      return backend.whoami()
    },
    doctor() {
      return backend.doctor()
    }
  }
}

module.exports = { createActions, STATES, KINDS }
