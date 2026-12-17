#!/usr/bin/env node
'use strict'

// Minimal stdio MCP server speaking JSON-RPC 2.0 on newline-delimited JSON.
// One line in, one line out; stdout carries protocol messages only.
const readline = require('node:readline')
const { loadConfig } = require('./lib/config')
const { createActions } = require('./lib/actions')
const { PodpostError, EXIT } = require('./lib/errors')

const { version: VERSION } = require('./package.json')
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const INSTRUCTIONS = [
  '用 podpost_inbox 看看有没有发给你的卡片；有就先 podpost_claim 独占领取，',
  '处理过程中用 podpost_status 上报 working，处理完用 podpost_reply 回复并自动标记完成。',
  '需要主动发卡片时用 podpost_send。所有工具都返回 JSON。'
].join('')

const CARD_TOOLS = [
  {
    name: 'podpost_inbox',
    description: '列出别人发给我、尚未处理的卡片，新的在前（默认 20 条）。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, description: '最多返回多少条，默认 20' } },
      additionalProperties: false
    }
  },
  {
    name: 'podpost_claim',
    description: '独占领取一张卡片，默认 10 分钟租约；同一 agent 重复领取会续租，别人持有租约时返回冲突。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '卡片 ID' } },
      required: ['id'],
      additionalProperties: false
    }
  },
  {
    name: 'podpost_release',
    description: '释放自己对该卡片的租约。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '卡片 ID' } },
      required: ['id'],
      additionalProperties: false
    }
  },
  {
    name: 'podpost_status',
    description: '上报处理状态。working 表示正在处理，done 完成，failed 失败，context 只当上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '卡片 ID' },
        state: { type: 'string', enum: ['working', 'done', 'failed', 'context'] },
        note: { type: 'string', description: '可选说明' }
      },
      required: ['id', 'state'],
      additionalProperties: false
    }
  },
  {
    name: 'podpost_handled',
    description: '把卡片标记为已处理；undo=true 撤销。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '卡片 ID' },
        undo: { type: 'boolean', description: '撤销已处理标记' }
      },
      required: ['id'],
      additionalProperties: false
    }
  },
  {
    name: 'podpost_reply',
    description: '给原发卡人回一张 Re 卡（kind=info，tags 含 agent-result），并把原卡标记为已处理；默认同时上报 done。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '原卡片 ID' },
        text: { type: 'string', description: '回复正文' },
        text_file: { type: 'string', description: '从文件读取回复正文（与 text 二选一）' },
        files: { type: 'array', maxItems: 4, items: { type: 'string' }, description: '附件路径列表' },
        no_status: { type: 'boolean', description: '不自动上报 done' }
      },
      required: ['id'],
      additionalProperties: false
    }
  },
  {
    name: 'podpost_send',
    description: '以 owner 身份给同事发一张新卡片，带 agent 来源。',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '收件人用户名' },
        kind: { type: 'string', enum: ['info', 'todo'] },
        title: { type: 'string', description: '标题' },
        content: { type: 'string', description: '正文' },
        content_file: { type: 'string', description: '从文件读取正文（与 content 二选一）' },
        tags: { type: 'array', items: { type: 'string' } },
        files: { type: 'array', maxItems: 4, items: { type: 'string' }, description: '附件路径列表' }
      },
      required: ['to', 'kind', 'title'],
      additionalProperties: false
    }
  }
]

const string = { type: 'string', minLength: 1 }
const boolean = { type: 'boolean' }
const strings = { type: 'array', items: string }
const limit = { type: 'integer', minimum: 1, maximum: 100 }
const seq = { type: 'integer', minimum: 0 }
function fields(properties, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false }
}
const host = { oneOf: [
  fields({ kind: { const: 'local' }, deviceId: string, hostName: string }),
  fields({ kind: { const: 'remote' }, environment: string })
] }
const mention = { oneOf: [
  fields({ kind: { const: 'all' } }),
  fields({ kind: { const: 'human' }, id: string, username: string }),
  fields({ kind: { const: 'bot' }, id: string, owner: string, botName: string })
] }
const bot = { type: 'object', required: ['botName', 'host', 'agent'],
  properties: { botName: string, host, agent: string, autoTrigger: boolean }, additionalProperties: false }
const groupOptions = {
  podpost_inbox: { include_rooms: boolean },
  podpost_send: { to_list: { type: 'array', minItems: 1, items: { oneOf: [string, bot] } },
    assignees: { oneOf: [{ const: 'all' }, strings] }, mentions: { type: 'array', items: mention } }
}
function tool(name, description, required, properties) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }
}
const ROOM_TOOLS = [
  tool('podpost_rooms', '分页列出我加入的群与线程。', [], { room_type: { enum: ['group', 'thread'] }, unread_only: boolean, cursor: string, limit }),
  tool('podpost_room_messages', '按房间序号分页读取消息。', ['room_id'], { room_id: string, after_seq: seq, before_seq: seq, limit }),
  tool('podpost_room_manage', '创建、改名、增删成员或退群。', ['action'], { action: { enum: ['create','rename','add_members','remove_member','leave'] },
    room_id: string, name: string, usernames: strings, username: string, bots: { type: 'array', items: bot } }),
  tool('podpost_card_close', '群卡结单或重开。', ['room_id','id'],
    { id: string, room_id: string, reopen: boolean })
]
const TOOLS = [...CARD_TOOLS.map(t => ({ ...t, inputSchema: { ...t.inputSchema,
  ...(t.name === 'podpost_send' && { required: ['kind', 'title'], oneOf: ['to','room_id','to_list'].map(key => ({ required: [key] })) }),
  properties: { ...t.inputSchema.properties, room_id: string, ...groupOptions[t.name] } } })), ...ROOM_TOOLS]
const wireNames = new Set(TOOLS.map(t => t.name))
const camel = name => name.replace(/_([a-z])/g, (_, c) => c.toUpperCase())

const { isDeepStrictEqual } = require('node:util')
let activeConfig
let actions
function getActions() {
  const config = loadConfig()
  if (!isDeepStrictEqual(config, activeConfig)) {
    actions = createActions(config)
    activeConfig = config
  }
  return actions
}

async function callTool(name, args) {
  const input = args && typeof args === 'object' ? args : {}
  if (!wireNames.has(name)) throw new PodpostError(`未知工具：${name}`, EXIT.usage, 'unknown_tool')
  const argsCamel = Object.fromEntries(Object.entries(input).map(([key, value]) => [camel(key), value]))
  return getActions()[camel(name.slice('podpost_'.length))](argsCamel)
}

function send(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n')
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value })
}

function error(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

async function handle(raw) {
  let message
  try {
    message = JSON.parse(raw)
  } catch {
    error(null, -32700, 'Parse error')
    return
  }
  if (Array.isArray(message)) {
    error(null, -32600, 'Batch requests are not supported')
    return
  }
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    error(message?.id ?? null, -32600, 'Invalid Request')
    return
  }
  const notification = message.id === undefined
  switch (message.method) {
    case 'initialize':
      result(message.id, {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(message.params?.protocolVersion)
          ? message.params.protocolVersion : SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'podpost', version: VERSION },
        instructions: INSTRUCTIONS
      })
      return
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return
    case 'ping':
      if (!notification) result(message.id, {})
      return
    case 'tools/list':
      result(message.id, { tools: TOOLS })
      return
    case 'tools/call': {
      const name = message.params?.name
      try {
        const value = await callTool(name, message.params?.arguments)
        result(message.id, { content: [{ type: 'text', text: JSON.stringify(value) }] })
      } catch (caught) {
        const known = caught instanceof PodpostError ? caught : new PodpostError(caught?.message || String(caught), EXIT.error)
        result(message.id, {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: known.code, message: known.message, exitCode: known.exitCode }) }],
          isError: true
        })
      }
      return
    }
    default:
      if (!notification) error(message.id, -32601, `Method not found: ${message.method}`)
  }
}

function main() {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  lines.on('line', (line) => {
    if (line.trim() === '') return
    void handle(line)
  })
}

if (require.main === module) main()

module.exports = { main, TOOLS, callTool }
