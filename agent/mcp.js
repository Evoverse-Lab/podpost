#!/usr/bin/env node
'use strict'

// Minimal stdio MCP server speaking JSON-RPC 2.0 on newline-delimited JSON.
// Supports SEP-1865 MCP Apps (`ui://podpost/panel.html`) and progressive enhancement
// to the standalone local 4-Tab panel daemon in terminal-only hosts.
// One line in, one line out; stdout carries protocol messages only.
const { existsSync, readFileSync } = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const { randomUUID } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { loadConfig } = require('./lib/config')
const { createActions } = require('./lib/actions')
const { PodpostError, EXIT, assertSafeContent } = require('./lib/errors')

const { version: VERSION } = require('./package.json')
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const MCP_APP_URI = 'ui://podpost/panel.html'
const MCP_APP_MIME = 'text/html;profile=mcp-app'
const INSTRUCTIONS = [
  '用 podpost_inbox 看看有没有发给你的卡片；有就先 podpost_claim 独占领取，',
  '处理过程中用 podpost_status 上报 working，处理完用 podpost_reply 回复并自动标记完成。',
  '需要主动发卡片时用 podpost_send；需要交互式 4-Tab 面板时用 podpost_panel。所有工具都返回 JSON。'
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
        text: { type: 'string', description: '回复正文（在 JS code-mode 沙箱中避免将正文变量命名为 content，以免与全局内置 helper 冲突；请改用 replyBody 等变量名或 text_file）' },
        text_file: { type: 'string', description: '从文件读取回复正文（与 text 二选一）' },
        files: { type: 'array', maxItems: 4, items: { type: 'string' }, description: '附件路径列表' },
        no_status: { type: 'boolean', description: '不自动上报 done' },
        idempotency_key: { type: 'string', minLength: 1, description: '可选幂等键，重试同一回复时复用可避免重复发送' }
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
        content: { type: 'string', description: '正文（在 JS code-mode 沙箱中避免将正文变量命名为 content，以免与全局内置 helper 冲突；请改用 cardBody 等变量名或 content_file）' },
        content_file: { type: 'string', description: '从文件读取正文（与 content 二选一）' },
        tags: { type: 'array', items: { type: 'string' } },
        files: { type: 'array', maxItems: 4, items: { type: 'string' }, description: '附件路径列表' },
        idempotency_key: { type: 'string', minLength: 1, description: '可选幂等键，重试同一卡片时复用可避免重复发送' }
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

const PANEL_TOOL = {
  name: 'podpost_panel',
  description: '打开或查询 Podpost 4-Tab 交互面板（收件箱、群聊、知识库、设置）。支持 MCP Apps (ui://) 桌面内嵌渲染，纯终端环境下自动确保本地独立面板启动并返回状态摘要。',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['open', 'status', 'rpc'], description: '默认 open；status 返回摘要；rpc 供内嵌面板桥接调用' },
      tab: { type: 'string', enum: ['chat', 'contacts', 'kb', 'settings'], description: '希望打开的标签页' },
      open: { type: 'boolean', description: '纯终端环境下是否打开本地浏览器面板（默认 true）' },
      method: { type: 'string', description: 'action=rpc 时的面板 RPC 方法名' },
      params: { type: 'object', description: 'action=rpc 时的参数对象' }
    },
    additionalProperties: false
  },
  _meta: {
    ui: { resourceUri: MCP_APP_URI },
    'openai/ui': { entrypoints: [{ type: 'sidebar' }] }
  }
}

const RESOURCES = [
  {
    uri: MCP_APP_URI,
    name: 'Podpost Panel',
    description: 'Podpost 4-Tab interactive panel (Messages, Contacts, Knowledge Base, Settings)',
    mimeType: MCP_APP_MIME,
    _meta: {
      ui: {
        csp: { connectDomains: [], resourceDomains: [] },
        prefersBorder: false
      }
    }
  }
]

const TOOLS = [
  ...CARD_TOOLS.map(t => ({
    ...t,
    inputSchema: {
      ...t.inputSchema,
      ...(t.name === 'podpost_send' && { required: ['kind', 'title'], oneOf: ['to', 'room_id', 'to_list'].map(key => ({ required: [key] })) }),
      properties: { ...t.inputSchema.properties, room_id: string, ...groupOptions[t.name] }
    }
  })),
  ...ROOM_TOOLS,
  PANEL_TOOL
]

const wireNames = new Set(TOOLS.map(t => t.name))
const camel = name => name.replace(/_([a-z])/g, (_, c) => c.toUpperCase())

let activeConfig
let actions
let clientSupportsUi = false
let cachedAppHtml = null

function getActions() {
  const config = loadConfig()
  if (!isDeepStrictEqual(config, activeConfig)) {
    actions = createActions(config)
    activeConfig = config
  }
  return actions
}

function readMcpAppHtml() {
  if (cachedAppHtml !== null) return cachedAppHtml
  const candidates = [
    path.join(__dirname, 'panel-ui.html'),
    path.resolve(__dirname, '../agent/panel-ui.html')
  ]
  const found = candidates.find(file => existsSync(file))
  const raw = found
    ? readFileSync(found, 'utf8')
    : '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Podpost</title><!--PODPOST_BOOTSTRAP--></head><body><p>Podpost panel bundle missing.</p></body></html>'
  const bootstrap = '<script>window.__PODPOST_MCP_APP__=true;document.documentElement.dataset.podpostTheme="auto";</script>'
  cachedAppHtml = raw.includes('<!--PODPOST_BOOTSTRAP-->')
    ? raw.replace('<!--PODPOST_BOOTSTRAP-->', bootstrap)
    : raw.includes('</head>')
      ? raw.replace('</head>', `${bootstrap}</head>`)
      : bootstrap + raw
  return cachedAppHtml
}

function loadDaemonModule() {
  const candidates = [
    path.join(__dirname, 'panel-daemon.cjs'),
    path.resolve(__dirname, '../agent/panel-daemon.cjs')
  ]
  const found = candidates.find(file => existsSync(file))
  if (!found) return null
  try {
    return require(found)
  } catch {
    return null
  }
}

function defaultCapabilities(knowledge = false) {
  return {
    dm: true,
    cards: true,
    attachments: true,
    rooms: true,
    botTriggers: true,
    hiddenConversations: true,
    selfCopy: true,
    knowledge,
    archives: knowledge,
    inviteRegister: true,
    selfCopySplit: false
  }
}

function hindsightConfig() {
  const url = (process.env.PODPOST_HINDSIGHT_URL || '').trim().replace(/\/+$/, '')
  const apiKey = (process.env.PODPOST_HINDSIGHT_API_KEY || '').trim()
  return { configured: Boolean(url), url: url || null, apiKey, hasApiKey: Boolean(apiKey) }
}

async function hindsightFetch(pathname, init = {}) {
  const hs = hindsightConfig()
  if (!hs.configured) throw new PodpostError('未配置 Hindsight 知识库', EXIT.usage, 'unavailable')
  const headers = {
    'content-type': 'application/json',
    ...(hs.apiKey ? { authorization: `Bearer ${hs.apiKey}` } : {}),
    ...(init.headers || {})
  }
  const res = await fetch(hs.url + pathname, { ...init, headers, signal: AbortSignal.timeout(15_000) })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new PodpostError(`Hindsight 请求失败 (${res.status})`, EXIT.error, 'hindsight_error')
  return data
}

function mapServerMessage(m, me) {
  const threadId = m.threadId || (m.from === me ? m.to : m.from)
  return {
    id: m.id,
    threadId,
    from: m.from,
    to: m.to,
    type: m.card ? 'card' : (m.type || 'text'),
    ...(m.text !== undefined ? { text: m.text } : {}),
    ...(m.card ? { card: m.card } : {}),
    at: m.at || Date.now(),
    read: m.from === me || Boolean(m.read),
    ...(m.handled ? { handled: m.handled } : {}),
    ...(m.remoteStatus ? { remoteStatus: m.remoteStatus } : {}),
    ...(m.peerRead ? { peerRead: true } : {}),
    ...(Array.isArray(m.attachments) && m.attachments.length ? { attachments: m.attachments } : {}),
    ...(m.origin ? { origin: m.origin } : {}),
    ...(m.claim !== undefined ? { claim: m.claim } : {})
  }
}

async function handlePanelRpc(method, params = {}) {
  const config = loadConfig()
  const hs = hindsightConfig()
  const acts = getActions()
  const backend = acts.backend
  const signedIn = Boolean(config.url && config.token)

  switch (method) {
    case 'session.get': {
      let username = config.owner || null
      let ws = 'disconnected'
      if (signedIn) {
        try {
          username = await backend.me()
          ws = 'connected'
        } catch {
          ws = 'disconnected'
        }
      }
      return {
        username,
        hasToken: signedIn,
        ws,
        tokenStore: 'keyring',
        ...(config.url ? { backend: 'lite', serverUrl: config.url } : { backend: null }),
        hindsight: { configured: hs.configured, connected: hs.configured, url: hs.url, hasApiKey: hs.hasApiKey },
        capabilities: defaultCapabilities(hs.configured)
      }
    }
    case 'peers.list': {
      if (!signedIn) return { peers: [] }
      const data = await backend.request('GET', '/api/me')
      const me = typeof data?.username === 'string' ? data.username : await backend.me()
      const rawPeers = Array.isArray(data?.peers) ? data.peers : []
      const peers = [...new Set(rawPeers.map(p => (typeof p === 'string' ? p : p?.name)).filter(p => typeof p === 'string' && p && p !== me))].sort()
      return { peers }
    }
    case 'chat.page': {
      if (!signedIn) return { messages: [] }
      const me = await backend.me()
      const after = typeof params.after === 'string' && params.after ? `&after=${encodeURIComponent(params.after)}` : ''
      const data = await backend.request('GET', `/api/messages?limit=200${after}`)
      const messages = Array.isArray(data?.messages) ? data.messages.map(m => mapServerMessage(m, me)) : []
      return { messages, ...(data?.next ? { next: data.next } : {}) }
    }
    case 'chat.list': {
      const page = await handlePanelRpc('chat.page', {})
      const me = signedIn ? await backend.me() : ''
      const unread = page.messages.filter(m => m.to === me && !m.read).length
      return { messages: page.messages, unread }
    }
    case 'chat.markRead': {
      if (!signedIn || typeof params.upTo !== 'string' || !params.upTo) return { ok: true }
      await backend.request('POST', `/api/messages/${encodeURIComponent(params.upTo)}/read`, { body: {} }).catch(() => {})
      return { ok: true }
    }
    case 'chat.recall':
      return { added: 0 }
    case 'message.send': {
      assertSafeContent(params.text ?? '')
      const id = typeof params.id === 'string' && params.id ? params.id : randomUUID()
      const result = await backend.request('POST', '/api/messages', {
        body: { id, to: params.to, type: 'text', text: params.text ?? '', origin: backend.origin() }
      })
      return { ok: true, notified: true, memoryId: result?.id ?? id }
    }
    case 'conversations.hidden': {
      if (!signedIn) return { hidden: {} }
      try {
        const data = await backend.request('GET', '/api/preferences/hidden')
        const hidden = {}
        for (const [key, entry] of Object.entries(data?.entries || {})) {
          if (entry && entry.hidden) hidden[key] = entry.at || Date.now()
        }
        return { hidden }
      } catch {
        return { hidden: {} }
      }
    }
    case 'conversations.hide':
    case 'conversations.unhide': {
      if (!signedIn || typeof params.key !== 'string') return { hidden: {} }
      const action = method === 'conversations.hide' ? 'hide' : 'unhide'
      await backend.request('PUT', '/api/preferences/hidden', {
        body: { entries: { [params.key]: { hidden: action === 'hide', at: Date.now(), action } } }
      }).catch(() => {})
      return handlePanelRpc('conversations.hidden', {})
    }
    case 'rooms.get':
      return backend.request('GET', `/api/rooms/${encodeURIComponent(params.roomId)}`)
    case 'rooms.message':
      return backend.request('GET', `/api/rooms/${encodeURIComponent(params.roomId)}/messages/${encodeURIComponent(params.messageId)}`)
    case 'rooms.send': {
      assertSafeContent(params.text ?? '')
      const id = typeof params.id === 'string' && params.id ? params.id : randomUUID()
      return backend.request('POST', `/api/rooms/${encodeURIComponent(params.roomId)}/messages`, {
        body: {
          id,
          type: 'text',
          text: params.text ?? '',
          ...(Array.isArray(params.mentions) ? { mentions: params.mentions } : {}),
          ...(params.replyTo ? { replyTo: params.replyTo } : {}),
          origin: backend.origin()
        }
      })
    }
    case 'rooms.sendCard':
      return acts.send({
        roomId: params.roomId,
        kind: params.card?.kind === 'todo' ? 'todo' : 'info',
        title: params.card?.title ?? '',
        content: params.card?.content ?? '',
        tags: params.card?.tags,
        assignees: params.assignees,
        mentions: params.mentions
      })
    case 'rooms.create':
      return acts.roomManage({ action: 'create', name: params.name, usernames: params.usernames, bots: params.bots })
    case 'rooms.rename':
      return acts.roomManage({ action: 'rename', roomId: params.roomId, name: params.name })
    case 'rooms.addMembers':
      return acts.roomManage({ action: 'add_members', roomId: params.roomId, usernames: params.usernames })
    case 'rooms.removeMember':
      return acts.roomManage({ action: 'remove_member', roomId: params.roomId, username: params.username })
    case 'rooms.leave':
      return acts.roomManage({ action: 'leave', roomId: params.roomId })
    case 'rooms.markRead':
      return backend.request('POST', `/api/rooms/${encodeURIComponent(params.roomId)}/read`, { body: { upToSeq: params.upToSeq } })
    case 'rooms.presence':
      return backend.request('GET', `/api/rooms/${encodeURIComponent(params.roomId)}/presence`).catch(() => ({ online: {} }))
    case 'rooms.botSettings':
      return backend.request('GET', '/api/preferences/bots').catch(() => ({ autoTrigger: false }))
    case 'work.list':
      return { tasks: [], drafts: [] }
    case 'orca.tree':
      return { bots: [], unowned: [], unreachable: [], at: Date.now() }
    case 'orca.handoffs':
      return { handoffs: [] }
    case 'orca.agents':
      return { environment: params.environment || 'local', agents: [] }
    case 'orca.canHandoff':
      return { ok: false, reason: 'MCP Apps 内嵌模式不支持直接 Orca 交接，请使用本地独立面板。' }
    case 'orca.settings':
      return { identity: null, workspaces: [], cli: { bin: 'orca', source: 'missing', found: false }, notifications: true }
    case 'agent.info':
      return {
        backend: 'lite',
        url: config.url || '',
        agent: config.agent,
        host: config.host,
        ...(config.workspace ? { workspace: config.workspace } : {})
      }
    case 'mcp.status':
      return { localAuto: false, bundledVersion: VERSION, launcherPath: '', targets: [] }
    case 'hindsight.get':
      return { configured: hs.configured, connected: hs.configured, url: hs.url, hasApiKey: hs.hasApiKey }
    case 'kb.banks': {
      if (!hs.configured) return { banks: [] }
      const data = await hindsightFetch('/v1/default/banks')
      const list = Array.isArray(data?.banks) ? data.banks : Array.isArray(data) ? data : []
      return { banks: list.map(b => ({ id: b.bank_id || b.id, name: b.name || b.bank_id || b.id, description: b.mission || b.description })) }
    }
    case 'kb.page': {
      if (!hs.configured || !params.bank) return { items: [], total: 0, hasMore: false, tags: [] }
      const limitNum = Number(params.limit) || 20
      const offsetNum = Number(params.offset) || 0
      const data = await hindsightFetch(`/v1/default/banks/${encodeURIComponent(params.bank)}/documents?limit=${limitNum}&offset=${offsetNum}`)
      const docs = Array.isArray(data?.items) ? data.items : Array.isArray(data?.documents) ? data.documents : []
      return {
        items: docs.map(d => ({
          id: d.id,
          bank: params.bank,
          title: d.metadata?.title || d.id,
          snippet: String(d.original_text || d.snippet || '').slice(0, 200),
          tags: Array.isArray(d.tags) ? d.tags : [],
          at: d.created_at ? Date.parse(d.created_at) || 0 : 0
        })),
        total: typeof data?.total === 'number' ? data.total : docs.length,
        hasMore: docs.length >= limitNum,
        tags: []
      }
    }
    case 'kb.search': {
      if (!hs.configured || !params.bank || !params.query) return { items: [] }
      const data = await hindsightFetch(`/v1/default/banks/${encodeURIComponent(params.bank)}/memories/recall`, {
        method: 'POST',
        body: JSON.stringify({ query: params.query })
      })
      const rows = Array.isArray(data?.results) ? data.results : []
      return {
        items: rows.map(r => ({
          id: r.document_id || r.id || randomUUID(),
          bank: params.bank,
          title: r.metadata?.title || r.document_id || '记忆片段',
          snippet: String(r.text || '').slice(0, 240),
          hasDocument: r.document_id ? undefined : false,
          tags: Array.isArray(r.tags) ? r.tags : [],
          at: r.created_at ? Date.parse(r.created_at) || 0 : 0
        }))
      }
    }
    case 'kb.get': {
      if (!hs.configured || !params.bank || !params.id) return { memory: null }
      const doc = await hindsightFetch(`/v1/default/banks/${encodeURIComponent(params.bank)}/documents/${encodeURIComponent(params.id)}`)
      return {
        memory: doc ? {
          id: doc.id || params.id,
          bank: params.bank,
          title: doc.metadata?.title || doc.id || params.id,
          snippet: String(doc.original_text || '').slice(0, 200),
          content: String(doc.original_text || ''),
          tags: Array.isArray(doc.tags) ? doc.tags : [],
          at: doc.created_at ? Date.parse(doc.created_at) || 0 : 0
        } : null
      }
    }
    case 'card.statusSettings':
      return { details: true }
    case 'avatar.get':
      return { dataUrl: null }
    case 'presence.update':
      return { ok: true }
    default:
      throw new PodpostError(`MCP Apps 内嵌模式暂不支持该操作：${method}`, EXIT.usage, 'unsupported_in_mcp_app')
  }
}

async function handlePanelTool(input = {}, options = {}) {
  const action = input.action || 'open'
  if (action === 'rpc') {
    if (typeof input.method !== 'string' || !input.method.trim()) {
      throw new PodpostError('podpost_panel action=rpc 缺少 method', EXIT.usage, 'invalid_params')
    }
    return handlePanelRpc(input.method.trim(), input.params && typeof input.params === 'object' ? input.params : {})
  }

  const config = loadConfig()
  const signedIn = Boolean(config.url && config.token)
  let username = config.owner || null
  let inboxCount = 0
  let roomCount = 0
  let connected = false

  if (signedIn) {
    try {
      const acts = getActions()
      username = await acts.backend.me()
      connected = true
      const [inbox, rooms] = await Promise.all([
        acts.inbox({ limit: 50 }).catch(() => ({ cards: [] })),
        acts.rooms({ limit: 50 }).catch(() => ({ rooms: [] }))
      ])
      inboxCount = Array.isArray(inbox?.cards) ? inbox.cards.length : 0
      roomCount = Array.isArray(rooms?.rooms) ? rooms.rooms.length : 0
    } catch {
      connected = false
    }
  }

  const supportsUi = options.clientSupportsUi ?? clientSupportsUi
  let panelUrl = null
  let daemonRunning = false
  let daemonReused = false
  let opened = false

  const daemon = loadDaemonModule()
  if (daemon) {
    try {
      if (action === 'status' || supportsUi) {
        const status = await daemon.panelStatus({ podpostHome: config.home })
        daemonRunning = status.running === true
        panelUrl = status.url || null
      } else {
        const shouldOpen = input.open !== false
        const ensured = await daemon.ensurePanelDaemon({
          podpostHome: config.home,
          open: shouldOpen
        })
        daemonRunning = ensured.running === true
        daemonReused = ensured.reused === true
        panelUrl = ensured.url || null
        opened = ensured.opened === true
      }
    } catch {
      // Progressive enhancement: never fail podpost_panel if the optional daemon could not start.
    }
  }

  const summary = signedIn
    ? `Podpost 已登录账号 ${username || '(unknown)'}（${connected ? '已连接' : '离线'}），待处理卡片 ${inboxCount} 张，群聊 ${roomCount} 个` +
      (panelUrl ? `；本地面板地址：${panelUrl}` : '')
    : `Podpost 尚未登录` + (panelUrl ? `，请在本地面板完成登录：${panelUrl}` : '')

  return {
    ok: true,
    mode: supportsUi ? 'mcp-app' : 'standalone-cli',
    uiResourceUri: MCP_APP_URI,
    signedIn,
    connected,
    username,
    serverUrl: config.url || null,
    inboxCount,
    roomCount,
    tab: input.tab || 'chat',
    daemonRunning,
    daemonReused,
    opened,
    panelUrl,
    summary
  }
}

async function callTool(name, args, options = {}) {
  const input = args && typeof args === 'object' ? args : {}
  if (!wireNames.has(name)) throw new PodpostError(`未知工具：${name}`, EXIT.usage, 'unknown_tool')
  if (name === 'podpost_panel') return handlePanelTool(input, options)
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
    case 'initialize': {
      const caps = message.params?.capabilities
      clientSupportsUi = Boolean(
        caps?.extensions?.['io.modelcontextprotocol/ui'] ||
        caps?.experimental?.['io.modelcontextprotocol/ui'] ||
        caps?.ui
      )
      result(message.id, {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(message.params?.protocolVersion)
          ? message.params.protocolVersion : SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false }
        },
        serverInfo: { name: 'podpost', version: VERSION },
        instructions: INSTRUCTIONS
      })
      return
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return
    case 'ping':
      if (!notification) result(message.id, {})
      return
    case 'resources/list':
      result(message.id, { resources: RESOURCES })
      return
    case 'resources/read': {
      const uri = message.params?.uri
      if (uri !== MCP_APP_URI) {
        error(message.id, -32002, `Resource not found: ${uri || ''}`)
        return
      }
      result(message.id, {
        contents: [
          {
            uri: MCP_APP_URI,
            mimeType: MCP_APP_MIME,
            text: readMcpAppHtml()
          }
        ]
      })
      return
    }
    case 'tools/list':
      result(message.id, { tools: TOOLS })
      return
    case 'tools/call': {
      const name = message.params?.name
      try {
        const value = await callTool(name, message.params?.arguments)
        result(message.id, {
          content: [{ type: 'text', text: JSON.stringify(value) }],
          ...(name === 'podpost_panel' ? { _meta: PANEL_TOOL._meta } : {})
        })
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

module.exports = { main, TOOLS, RESOURCES, MCP_APP_URI, MCP_APP_MIME, callTool, readMcpAppHtml }
