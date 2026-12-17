// NODE_PATH may point to an external install of esbuild and puppeteer-core.
// node --test verification/groups-ui.browser.cjs (set CHROME_BIN to override Chrome).
const { before, after, test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { resolve, join } = require('node:path')
const { mkdir } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const screenshots = process.env.PODPOST_SCREENSHOTS || join(tmpdir(), 'ui-settings-after')
const mcpScreenshots = process.env.PODPOST_MCP_SCREENSHOTS || screenshots
const chatScreenshots = process.env.PODPOST_CHAT_SCREENSHOTS || screenshots
// PODPOST_PUBLIC_SCREENSHOTS=docs/screenshots node --test --test-name-pattern='public screenshots' verification/groups-ui.browser.cjs
const publicScreenshots = process.env.PODPOST_PUBLIC_SCREENSHOTS
const widths = (process.env.PODPOST_WIDTHS || '280,320,480').split(',').map(Number)
const { pathToFileURL } = require('node:url')
const { build, stop } = require('esbuild')
const puppeteer = require('puppeteer-core')

let browser, bundle, catalogs
const exampleAgents = [
  { id: 'claude', name: 'Claude' }, { id: 'claude-agent-teams', name: 'Claude Agent Teams' },
  { id: 'codex', name: 'Codex' }, { id: 'antigravity', name: 'Antigravity', default: true },
  { id: 'kimi', name: 'Kimi' }
]
const installed = environment => JSON.parse(execFileSync('orca', ['agent', 'installed', '--environment', environment, '--json'], { encoding: 'utf8' })).result.agents
before(async () => {
  await Promise.all([screenshots, mcpScreenshots, chatScreenshots, publicScreenshots].filter(Boolean).map(dir => mkdir(dir, { recursive: true })))
  // Public captures always use the self-contained example catalog.
  const liveEnvironment = publicScreenshots ? undefined : process.env.PODPOST_AGENT_ENV
  const local = liveEnvironment ? installed('local') : exampleAgents
  const remote = liveEnvironment ? installed(liveEnvironment) : local
  catalogs = { local, remoteEnvironment: liveEnvironment || 'dev-linux-a', remote: remote.map(({ id, name }) => ({ id, name })) }
  try {
    bundle = (await build({ stdin: { contents: "import { App } from './src/panel/app'; window.app = new App({ plugin: window.bridge, locale: window.panelLocale, host: { call: async (name, input) => window.hostCalls.push({ name, input }) } }); window.app.start()", resolveDir: process.cwd() }, bundle: true, write: false })).outputFiles[0].text
  } finally { await stop() }
  browser = await puppeteer.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' })
})
after(async () => { await browser?.close() })

// Only the bridge is replaced. All page navigation, rendering, state, attachment
// staging and mouse/keyboard behavior go through the application's usual entry points.
function installBridge(theme, catalogs, showcase = false, locale = 'zh', compact = false) {
  window.panelLocale = locale
  const en = locale === 'en'
  const example = (zh, english) => en ? english : zh
  const localHost = example('工作站', 'workstation')
  const owner = 'alice', events = {}, rooms = new Map(), logs = new Map(), triggers = new Map()
  const now = Date.now(), botNode = { name: 'Triage', agent: 'codex', host: { kind: 'local' }, projects: [], self: false }
  const guideAttachment = {
    id: '5658d148-789d-4eec-8877-49c0f9b351db',
    name: 'api-examples.md',
    text: '# API examples\n\nSee the sample integration at https://podpost.example.com/docs.\n'
  }
  const project = (name, host) => ({ id: name, name, workspaces: [{
    name, host, selector: 'id:folder:' + name, branch: null, path: '/example/workspaces/' + name, kind: 'folder',
    agents: [{ agent: 'codex', state: 'working', title: '审阅会话', terminalId: 'term-' + name, handle: 'orca_session_id:' + name, worker: false }]
  }] })
  botNode.projects.push(project(example('本机工作区', 'Local Workspace'), botNode.host))
  let work = { drafts: [], tasks: [] }
  const mcpLocal = { environmentId: 'local', name: '本机', isLocal: true, auto: true, bundledVersion: '0.4.1', installedVersion: '0.4.1',
    restartHint: 'restart', node: { path: '/example/tools/node/bin/node', version: 'v22.15.0' }, state: 'ready', account: 'synced',
    entries: [
      { id: 'codex', kind: 'agent', label: 'Codex', state: 'managed', managedByPodpost: true },
      { id: 'claude', kind: 'agent', label: 'Claude', state: 'managed', managedByPodpost: true },
      { id: 'agy', kind: 'agent', label: 'Antigravity', state: 'manual', manualHint: '请在 Antigravity 的 MCP 设置中添加 ~/.podpost/mcp/mcp.js，再重启 Agent。' },
      { id: 'gemini', kind: 'agent', label: 'Gemini', state: 'existing' },
      { id: 'Triage', kind: 'bot', label: 'Triage', state: 'inherited' },
      { id: 'Index', kind: 'bot', label: 'Index', state: 'manual', canToggle: true, managedByPodpost: false }
    ] }
  const mcpRemote = { environmentId: 'host-docs', name: 'dev-linux-a', sshAlias: 'dev-linux-a', isLocal: false, auto: false,
    bundledVersion: '0.4.1', state: 'needs_consent', account: 'absent', entries: [] }
  const mcpOther = { ...mcpRemote, environmentId: 'host-build', name: 'gpu-node-b', sshAlias: 'gpu-node-b' }
  const mcpState = { bundledVersion: '0.4.1', launcherPath: '~/.podpost/mcp/mcp.js', localAuto: true,
    targets: [mcpLocal, mcpRemote, mcpOther] }
  if (showcase) {
    mcpLocal.entries = [
      ...catalogs.local.map(({ id, name }) => ({ id, kind: 'agent', label: name, state: 'managed', managedByPodpost: true })),
      ...mcpLocal.entries.filter(entry => entry.kind === 'bot')
    ]
    mcpState.targets = [mcpLocal, mcpRemote]
  }
  if (compact) {
    mcpLocal.auto = mcpState.localAuto = false
    mcpLocal.account = 'absent'
    delete mcpLocal.installedVersion
    for (const entry of mcpLocal.entries.filter(entry => entry.kind === 'agent')) {
      entry.state = 'needs_consent'
      delete entry.managedByPodpost
    }
    delete mcpLocal.restartHint
    mcpState.targets = [mcpLocal]
  }
  const consent = new Map()
  const mcpReply = () => structuredClone(mcpState)
  const publishMcp = () => events['mcp.changed'](mcpReply())
  window.showLegacyMcp = () => {
    Object.assign(mcpRemote, { auto: false, installedVersion: '0.3.0', account: 'synced', state: 'ready' })
    publishMcp()
  }
  window.mcpConflict = () => {
    const agent = mcpLocal.entries.find(entry => entry.id === 'agy')
    if (agent.state === 'conflict') {
      agent.state = 'manual'
      delete agent.detail
      delete agent.errorKind
      delete agent.configPath
    } else {
      agent.state = 'conflict'
      agent.detail = '未找到待注册的工作目录。'
      agent.errorKind = 'dir_missing'
      agent.configPath = '/example/config/agents/long-configuration-directory/MCP/podpost/configuration.json'
    }
    publishMcp()
  }
  const consume = (input, mode) => {
    const checked = consent.get(input.consentId)
    if (!checked || checked.environmentId !== input.environmentId || checked.sshAlias !== input.sshAlias || checked.mode !== mode)
      throw Error('授权预览已失效')
    consent.delete(input.consentId)
  }
  let autoTrigger = true, statusDetails = true, notifications = true, loggedIn = false
  let backend = null, serverUrl
  const emptyHindsight = { configured: false, connected: false, url: null, hasApiKey: false }
  let hindsight = { ...emptyHindsight }, hindsightKey = ''
  const capabilities = configured => ({
    dm: !!configured, cards: !!configured, attachments: !!configured, rooms: !!configured, botTriggers: !!configured,
    hiddenConversations: !!configured, selfCopy: !!configured, inviteRegister: !!configured, selfCopySplit: false,
    knowledge: hindsight.configured, archives: hindsight.configured
  })
  const probe = input => {
    if (input.url === 'http://localhost:8889') return { ok: false, error: '无法连接示例 Hindsight 服务' }
    const reuse = input.useSavedApiKey || input.keepSavedApiKey
    if (reuse && (!hindsightKey || input.url.replace(/\/+$/, '') !== hindsight.url)) throw Error('没有可沿用的 API Key')
    if (reuse && input.apiKey) throw Error('密钥选项冲突')
    return { ok: true, bankCount: window.archiveBanks.length }
  }
  let tokenUnavailable = false
  let diagnosticsState = {}
  const sessionState = () => ({
    username: loggedIn ? owner : null, hasToken: tokenUnavailable ? null : loggedIn, tokenStore: 'keyring',
    ws: loggedIn && !tokenUnavailable ? 'connected' : 'disconnected',
    backend, serverUrl, hindsight: { ...hindsight }, capabilities: capabilities(backend),
    tokenError: tokenUnavailable ? '系统钥匙串需要授权：' + 'CredentialAccessDenied'.repeat(6) : undefined,
    ...diagnosticsState
  })
  window.tokenAvailability = available => {
    tokenUnavailable = !available
    events['session.changed']({ username: owner })
  }
  window.connectionDiagnostics = () => {
    diagnosticsState = { tokenStore: 'plaintext', syncError: 'HTTP 403 同步文件无法写入' }
    dmMessages[0].sendState = 'failed'
    events['session.changed']({ username: owner })
  }
  const identities = [
    { selector: 'id:folder:home', name: example('本机工作区', 'Local Workspace'), botHome: true },
    { selector: 'id:folder:secondary', name: example('第二工作区', 'Secondary Workspace'), botHome: false }
  ]
  let workspace = identities[0].selector
  let cliPath = '/example/tools/orca/desktop-distribution/Resources/binaries/orca'
  const diagnostics = { ok: true, command: cliPath + ' status --json', output: JSON.stringify({ path: cliPath }) }
  const kbBank = { id: en ? 'eng-architecture' : 'project:docs', name: example('项目文档', 'Engineering Architecture'), canWrite: false }
  const kbSample = { id: 'qa-details', bank: kbBank.id, title: example('知识库全文验收', 'API Integration Notes'), snippet: example('一行简短摘要', 'Shared patterns for API clients'), at: now, tags: [] }
  const kbContent = '文档完整正文，保证交接内容有全文。'.repeat(550) + '\n最后一段也必须保留。'
  const kbExamples = [
    [example('API 接入指南', 'API Integration Guide'), example('请求头、分页参数与错误处理。', 'Headers, pagination and error handling.'), 'API'],
    [example('版本发布清单', 'Release Checklist'), example('冒烟测试、回滚条件与发布监控。', 'Smoke tests, rollback and monitoring.'), example('发布', 'Release')],
    [example('事件流与重连', 'Event Streams and Reconnects'), example('断线后续传，避免重复处理消息。', 'Resume streams without duplicate events.'), example('架构', 'Architecture')],
    [example('附件存储约定', 'Attachment Storage'), example('上传限制与临时下载链接。', 'Upload limits and expiring download links.'), 'API'],
    [example('本地开发环境', 'Local Development'), example('启动服务、创建账号并运行回归测试。', 'Start the server and seed test accounts.'), example('开发', 'Development')]
  ].map(([title, snippet, tag], i) => ({ ...kbSample, id: 'example-doc-' + i, title, snippet,
    at: now - (i + 1) * 86_400_000, tags: [tag] }))
  window.showKbFixture = () => {
    archiveBanks.push(kbBank)
    window.kbFullContent = kbContent
  }
  const hidden = {}
  const dm = { id: 'dm1', from: 'chen', to: owner, threadId: 'chen', type: 'text', text: example('验收清单我已经更新好了。', 'The release checklist is up to date.'), read: false, at: now - 30000 }
  const publishHidden = () => events['conversations.changed']({ hidden: { ...hidden } })
  window.receiveDm = () => {
    delete hidden['dm:chen']
    publishHidden()
    dm.at = Date.now()
    dm.read = false
    events['chat.changed']({ messages: [structuredClone(dm)] })
  }
  const dmMessages = compact ? [] : [dm]
  const publishDm = () => events['chat.changed']({ messages: structuredClone(dmMessages) })
  window.addFailedMessage = () => {
    dmMessages.push({ ...dm, id: 'send-failed', from: owner, to: 'chen', at: Date.now(), sendState: 'failed', text: '发送失败的消息' })
    publishDm()
  }
  window.removeFailedMessage = () => {
    dmMessages.splice(dmMessages.findIndex(message => message.id === 'send-failed'), 1)
    publishDm()
  }
  window.addIncomingCard = () => {
    dmMessages.push({ ...dm, id: 'dm-source', type: 'card', at: Date.now(), card: { kind: 'todo', title: '复核变更', content: '请核对清单', tags: [] } })
    publishDm()
  }
  window.deliverReply = () => { dmMessages.at(-1).sendState = 'sent'; publishDm() }
  window.botConnection = state => events['ws.status']({ state })
  window.directoryFailure = ''
  window.addReview = () => {
    work.drafts.push({ id: 'draft1', version: 1, to: 'bob', agent: 'codex', request: '复核', at: now,
      card: { kind: 'info', title: '接入文档', content: '请确认', tags: [] } })
    events['work.changed']({ owner })
  }
  document.documentElement.classList.add(theme)
  window.calls = []
  window.hostCalls = []
  window.archiveBanks = [en ? { id: 'incident-postmortems', name: 'Incident Postmortems' } : { id: 'legacy', name: '旧库' }]
  window.archiveWritable = { id: 'project:review', name: example('接口评审归档 · 项目资料与协作记录', 'API Review Archive'), canWrite: true }
  const human = username => ({ kind: 'human', id: 'user:' + username, username, role: username === owner ? 'creator' : 'member', joinedAt: now, addedBy: owner })
  function member(bot, by = owner) {
    const host = bot.host.kind === 'local' ? { kind: 'local', deviceId: 'workstation', hostName: localHost } : bot.host
    const key = host.kind === 'local' ? 'local:' + host.deviceId : 'remote:' + host.environment
    return { ...bot, host, id: 'bot:' + by + ':' + key + ':' + bot.botName, kind: 'bot', owner: by, autoTrigger, joinedAt: now, addedBy: by }
  }
  const cardMessage = (room, data, from) => ({
    id: data.id, roomId: room.id, type: 'card', senderKind: 'human', from, at: Date.now(), seq: 1, triggerDepth: 0,
    mentions: data.mentions ?? [], card: { ...data.card, assignees: data.assignees ?? 'all' },
    cardState: { close: { status: 'open' }, statuses: [] }
  })
  const add = (room, m) => {
    m.seq = ++room.lastSeq
    room.lastMessageAt = m.at
    room.preview = m.card?.title || m.text
    if (m.card) room.lastCardTitle = m.card.title
    room.revision++
    logs.get(room.id).push(m)
    return m
  }
  const create = data => {
    const room = { id: data.roomId, roomType: data.roomType, name: data.name || data.rootCard.card.title, createdBy: owner, createdAt: now,
      updatedAt: now, lastMessageAt: 0, revision: 1, lastSeq: 0, preview: '', members: [human(owner), ...data.usernames.map(human), ...(data.bots ?? []).map(b => member(b))],
      myReadSeq: 0, unreadCount: 0, hasUnreadMention: false, hasPendingCard: false }
    rooms.set(room.id, room)
    logs.set(room.id, [])
    if (data.rootCard) {
      add(room, cardMessage(room, data.rootCard, owner))
      room.rootCardId = data.rootCard.id
      room.rootCardStatus = 'open'
    }
    return room
  }
  const external = create({ roomId: crypto.randomUUID(), roomType: 'group', name: showcase ? example('核心工程组', 'Core Engineering') : '验收讨论', usernames: ['bob', 'chen'] })
  external.hasCards = true
  window.appendRoomText = (count, url) => {
    for (let i = 0; i < count; i++) add(external, { id: 'history-' + external.lastSeq, roomId: external.id,
      senderKind: 'human', type: 'text', from: 'bob', at: Date.now(), text: url ? '确认链接 ' + url : '历史消息 · ' + external.lastSeq })
    events['room.messages.changed']({ owner, roomId: external.id })
  }
  external.createdBy = 'bob'
  external.members.forEach(m => m.role = m.username === 'bob' ? 'creator' : 'member')
  external.members.push(member({ botName: 'Triage', host: botNode.host, agent: 'codex' }), member({ botName: 'Build', agent: 'claude', host: { kind: 'remote', environment: 'gpu-node-b' } }, 'bob'))
  external.unreadCount = 1
  external.hasUnreadMention = external.hasPendingCard = true
  const ticket = add(external, cardMessage(external, { id: crypto.randomUUID(), card: { kind: 'todo', title: '开工验收卡', content: '请核对接口字段和返回示例，确认后我会更新接入文档。', tags: [] },
    assignees: [external.members[3].id] }, 'bob'))
  ticket.cardState.statuses = [{ by: 'bob', state: 'working', agent: 'codex', participantId: 'user:bob', at: now, cardId: ticket.id },
    { by: 'alice', state: 'done', agent: 'Triage', participantId: external.members[3].id, at: now, cardId: ticket.id }]
  add(external, { id: 'meeting-complete', roomId: external.id, from: 'bob', senderKind: 'human',
    type: 'text', text: compact ? example('晨会纪要已就绪', 'Standup notes ready') : example('周一晨会已完成', 'Monday standup notes are ready'), at: now, mentions: [] })
  for (const [n, status] of ['pending_approval', 'expired', 'pending_approval'].entries()) {
    const t = { id: crypto.randomUUID(), roomId: external.id, messageId: ticket.id, botId: external.members[3].id, owner, requestedBy: 'bob', status, createdAt: now - 601000 - n, updatedAt: now }
    triggers.set(t.id, t)
  }
  const thread = create({ roomId: crypto.randomUUID(), roomType: 'thread', usernames: ['bob', 'chen'],
    rootCard: { id: crypto.randomUUID(), card: { kind: 'todo', title: example('发布清单', 'Auth Latency Triage'), content: example('核对更新说明', 'Check the login traces'), tags: [] } } })
  add(thread, { id: crypto.randomUUID(), type: 'text', roomId: thread.id, text: example('更新说明已就绪', 'Trace samples are ready'), at: now - 12000, from: 'bob' })
  window.showChatDesign = () => {
    const room = create({ roomId: 'redesign', roomType: 'group', name: example('研发协作群', 'Release Pipeline'),
      usernames: compact ? ['chen', 'bob'] : ['chen', 'bob', 'lin', 'mei'] })
    const bots = [
      [example('代码审阅', 'Review Bot'), 'codex', compact ? owner : 'bob'],
      [example('流程检查', 'Build Bot'), 'antigravity', compact ? owner : 'chen'],
      [example('提案助手', 'Plan Bot'), 'claude', 'lin'], [example('资料整理', 'Docs Bot'), 'kimi', 'mei']
    ].slice(0, compact ? 2 : 4)
      .map(([botName, agent, by]) => member({ botName, agent, host: { kind: 'remote', environment: 'dev-linux-a' } }, by))
    room.members.push(...bots)
    const begin = Date.now() - 8 * 60_000
    const post = (id, from, minutes, text, more = {}) => add(room, {
      id, roomId: room.id, from, senderKind: 'human', type: 'text', at: begin + minutes * 60_000, text, ...more
    })
    if (compact) {
      const bot = bots[1]
      post('design-own', owner, 0, example('@流程检查 请核查发布包。', '@Build Bot Check the release ZIP.'), {
        mentions: [{ kind: 'bot', id: bot.id, botName: bot.botName, owner }]
      })
      const reply = cardMessage(room, { id: 'design-card', card: {
        kind: 'info', title: example('发布检查通过', 'Release checks passed'),
        content: example('400/400 项单测通过，ZIP 校验和一致。', '400/400 tests passed. ZIP verified.'), tags: []
      } }, bot.owner)
      add(room, { ...reply, at: begin + 30000, replyTo: 'design-own', senderKind: 'bot', senderBotId: bot.id, triggerDepth: 1 })
      post('design-ack', 'bob', 0.8, example('收到，可以发布。', 'Ready to publish.'))
    } else {
      post('design-system', owner, 0, example('群聊已创建', 'Group created'), { type: 'system' })
      post('design-opener', 'chen', 0, example('@代码审阅 麻烦看一下接口变更，我已经把范围写进评审文档了。', '@Review Bot Can you check the API changes? The scope is in the review doc.'))
      post('design-link', 'chen', 0.2, example('文档在这里（https://podpost.example.com/guide_(v2)）', 'Review doc: https://podpost.example.com/guide_(v2)'))
      post('design-codex', bots[0].owner, 0.3, example('看过了，两个边界场景需要补测试。', 'Reviewed. Two edge cases still need tests.'), { senderKind: 'bot', senderBotId: bots[0].id, replyTo: 'design-opener' })
      post('design-own', owner, 0.6, example('收到。@流程检查 帮忙确认发布顺序。', '@Build Bot Please confirm the release order.'))
      post('design-agy', bots[1].owner, 6.5, example('我把依赖检查放在首位，之后再同步文档。', 'Dependency checks go first. I’ll update the runbook.'), { senderKind: 'bot', senderBotId: bots[1].id, replyTo: 'design-own' })
      post('design-claude', bots[2].owner, 6.7, example('@chen 我整理了待确认项，方便一起复核。', '@chen I’ve pulled together the items to verify.'), { senderKind: 'bot', senderBotId: bots[2].id })
      post('design-kimi', bots[3].owner, 7, example('资料已归档，会议纪要也一起更新了。', 'Archived the review notes and updated the changelog.'), { senderKind: 'bot', senderBotId: bots[3].id })
      if (!showcase) post('design-legacy', owner, 7.2, '上一轮的结果已保留。', { senderKind: 'bot', senderBotId: 'removed-bot' })
      add(room, cardMessage(room, { id: 'design-card', card: {
        kind: 'todo', title: example('上线前复核', 'Review Before Release'), content: example('@chen 请核对回滚步骤和冒烟测试结果。', '@chen Verify the rollback steps and smoke test results.'), tags: []
      }, assignees: ['user:' + owner] }, 'bob'))
      room.hasPendingCard = true
    }
    const direct = { from: 'bob', to: owner, threadId: 'bob', type: 'text', at: begin, read: true }
    if (!compact) dmMessages.push(
      { ...direct, id: 'design-dm-1', text: example('群里的评审意见我看到了。', 'I saw the feedback in Release Pipeline.') },
      { ...direct, id: 'design-dm-2', at: begin + 1000, text: example('我来补接口文档。', 'I’ll update the API guide.') }
    )
    dmMessages.push(
      { ...direct, id: 'design-dm-3', from: owner, to: 'bob', at: begin + 3000,
        text: compact ? example('可以把接口示例发给我吗？', 'Can you share the API examples?') : example('好，等你一起过一遍。', 'Great, let’s review it together.'),
        sendState: 'sent', peerRead: true },
      { ...direct, id: 'design-dm-4', at: begin + 6000, type: 'card', ...(compact ? { attachments: [guideAttachment.id] } : {}), card: {
        kind: 'info', title: example('文档更新记录', 'API Guide Updated'),
        content: compact ? example('接口示例已补齐。', 'The API examples are ready.') : example('接口示例已补齐，可以开始联调。', 'Examples are ready. You can start integration testing.'),
        tags: ['re:design-dm-3']
      } }
    )
    publishDm()
    events['rooms.changed']({ owner })
  }
  window.removeDemoRoom = () => { rooms.delete('lite-group'); events['rooms.changed']({ owner }) }
  window.switchAssignees = value => { ticket.card.assignees = value; events['room.messages.changed']({ owner, roomId: external.id }) }
  window.changePresence = online => events['room.presence.changed']({ owner, roomId: external.id, presence: { online } })
  window.bridge = { on(name, handler) { events[name] = handler; return { dispose() {} } },
    async request(name, input = {}) {
      window.calls.push({ name, input: structuredClone(input) })
      const room = rooms.get(input.roomId)
      let result
      if ((name.startsWith('kb.') || name.endsWith('Archive')) && !hindsight.configured) throw Error('尚未配置 Hindsight')
      switch (name) {
        case 'mcp.status': return mcpReply()
        case 'mcp.localPreview': return { consentId: input.mode, mode: input.mode, runtimePath: '~/.podpost/mcp',
          accountPath: '~/.podpost/plugin-account/account.json', configPaths: ['~/.claude.json', '~/.codex/config.toml'] }
        case 'mcp.setAutoInstall': mcpLocal.auto = mcpState.localAuto = input.enabled; return mcpReply()
        case 'mcp.syncLocal':
          mcpLocal.installedVersion = mcpState.bundledVersion
          mcpLocal.state = 'ready'
          return mcpReply()
        case 'mcp.uninstallLocal':
          delete mcpLocal.installedVersion
          mcpLocal.auto = mcpState.localAuto = false
          return mcpReply()
        case 'mcp.remotePreview': {
          const target = mcpState.targets.find(item => item.environmentId === input.environmentId)
          const preview = { consentId: crypto.randomUUID(), environmentId: target.environmentId, name: target.name,
            mode: input.mode, sshAlias: input.sshAlias ?? target.sshAlias, remoteUser: 'podpost-runner',
            node: { path: '/usr/bin/node', version: 'v22.14.0' }, willSyncAccount: true,
            willRegisterAgents: ['codex', 'claude'], manualAgents: ['agy'] }
          consent.set(preview.consentId, preview)
          return preview
        }
        case 'mcp.syncRemote':
        case 'mcp.setRemoteAuto': {
          const target = mcpState.targets.find(item => item.environmentId === input.environmentId)
          if (name === 'mcp.setRemoteAuto' && input.enabled === false) {
            target.auto = false
            target.state = 'offline'
            target.account = 'pending_clear'
            target.pendingClearMode = 'account'
          } else {
            consume(input, name === 'mcp.syncRemote' ? 'once' : 'auto')
            const failure = name === 'mcp.setRemoteAuto' && await window.mcpAutoAttempt?.()
            if (failure === 'storage') throw Error('无法保存远端同步授权，请重新预览')
            target.sshAlias = input.sshAlias
            if (name === 'mcp.setRemoteAuto') target.auto = true
            if (failure === 'ssh') {
              target.state = 'offline'
              target.error = { code: 'offline', message: '远端暂时不可用，待恢复后重试' }
              publishMcp()
              return mcpReply()
            }
            delete target.error
            target.state = 'ready'
            target.account = 'synced'
            target.installedVersion = mcpState.bundledVersion
          }
          publishMcp()
          return mcpReply()
        }
        case 'mcp.removeRemote': {
          const target = mcpState.targets.find(item => item.environmentId === input.environmentId)
          target.state = 'offline'
          target.account = 'pending_clear'
          target.pendingClearMode = 'remove'
          target.auto = false
          return mcpReply()
        }
        case 'mcp.retryRemoteClear': {
          const target = mcpState.targets.find(item => item.environmentId === input.environmentId)
          if (target.pendingClearMode === 'remove') delete target.installedVersion
          delete target.pendingClearMode
          target.state = 'needs_consent'
          target.account = 'absent'
          return mcpReply()
        }
        case 'mcp.toggleBot': {
          const bot = mcpState.targets.find(item => item.environmentId === input.environmentId).entries.find(item => item.kind === 'bot' && item.id === input.botName)
          bot.state = input.enabled ? 'managed' : 'manual'
          bot.managedByPodpost = input.enabled
          return mcpReply()
        }
        case 'session.get': return sessionState()
        case 'session.reloadToken': return new Promise(resolve => {
          window.finishTokenRead = available => {
            tokenUnavailable = !available
            resolve(sessionState())
          }
        })
        case 'session.test': return { ok: true, api: 2, capabilities: capabilities(true) }
        case 'session.login':
        case 'session.register':
          if (input.password === 'expired' || (name === 'session.register' && input.inviteCode !== 'team-invite')) throw Error('HTTP 401 Unauthorized')
          backend = 'lite'
          serverUrl = input.url
          loggedIn = true
          if (!showcase && name === 'session.register' && !rooms.has('lite-group')) {
            const team = create({ roomId: 'lite-group', roomType: 'group', name: '轻量协作群', usernames: ['chen'] })
            const bot = member({ botName: 'Review', agent: 'codex', host: botNode.host }, 'chen')
            team.members.push(bot)
            add(team, { id: 'lite-bot-reply', roomId: team.id, from: 'chen', senderKind: 'bot',
              senderBotId: bot.id, type: 'text', text: '@alice 轻量版群聊已就绪', at: Date.now() })
            add(team, cardMessage(team, { id: 'lite-card', card: { kind: 'todo', title: '轻量版待办', content: '核对字段', tags: [] } }, 'chen'))
          }
          events['session.changed']({ username: owner })
          return { ok: true, username: owner }
        case 'hindsight.get': return { ...hindsight }
        case 'hindsight.test': return probe(input)
        case 'hindsight.configure': {
          const result = probe(input)
          hindsightKey = input.apiKey || (input.keepSavedApiKey ? hindsightKey : '')
          hindsight = { configured: true, connected: result.ok, url: input.url.replace(/\/+$/, ''),
            hasApiKey: !!hindsightKey, bankCount: result.bankCount, lastError: result.error }
          events['session.changed']({ username: owner })
          return sessionState()
        }
        case 'hindsight.disconnect':
          hindsight = { ...emptyHindsight }
          hindsightKey = ''
          events['session.changed']({ username: owner })
          return sessionState()
        case 'session.reconnect': return { ok: true }
        case 'session.logout': loggedIn = false; return { ok: true }
        case 'agent.info': return { backend, host: localHost, agent: 'codex', url: serverUrl }
        case 'conversations.hidden': return { hidden: { ...hidden } }
        case 'conversations.hide': case 'conversations.unhide': {
          if (name === 'conversations.hide') {
            hidden[input.key] = Date.now()
            if (input.key === 'dm:chen') { dm.read = true; events['chat.changed']({ messages: [structuredClone(dm)] }) }
            const target = rooms.get(input.key.slice(5))
            if (target) { target.unreadCount = 0; events['rooms.changed']({ owner }) }
          } else delete hidden[input.key]
          publishHidden()
          return { hidden: { ...hidden } }
        }
        case 'chat.page': return { messages: structuredClone(dmMessages) }
        case 'chat.retry': {
          const message = dmMessages.find(item => item.id === input.id)
          if (message?.sendState !== 'failed') throw Error('没有待重试的消息')
          message.sendState = 'sent'
          publishDm()
          return { ok: true }
        }
        case 'peers.list': {
          if (window.directoryFailure) throw Error(window.directoryFailure)
          return { peers: ['bob', 'chen'] }
        }
        case 'work.list': return structuredClone(work)
        case 'orca.tree': return { bots: [botNode, { ...botNode, name: 'Index', host: { kind: 'remote', environment: 'dev-linux-a' }, projects: [project('文档工作区', { kind: 'remote', environment: catalogs.remoteEnvironment })] }], unowned: [], unreachable: [], at: now }
        case 'orca.agents': {
          if (input.environment === 'local') return { ...input, agents: catalogs.local }
          return { ...input, agents: catalogs.remote, stale: !input.force }
        }
        case 'orca.startWorker': return { id: 'h1', threadId: input.threadId, cardTitle: input.card.title, ref: 'worker', state: 'sent',
          autoSend: input.autoSend, at: now, updatedAt: now, target: { kind: 'worker', agent: input.agent, workspace: input.workspace, workspaceName: input.workspaceName } }
        case 'orca.handoffs': return { handoffs: [] }
        case 'avatar.get': return { dataUrl: null }
        case 'orca.settings': return { workspaces: identities, cli: { bin: cliPath, source: 'setting', found: true },
          identity: identities.find(item => item.selector === workspace), notifications }
        case 'orca.saveSettings':
          if (input.bin) cliPath = input.bin
          if (input.workspace) workspace = input.workspace
          if (typeof input.notifications === 'boolean') notifications = input.notifications
          return { ok: true }
        case 'orca.testCli': return diagnostics
        case 'card.statusSettings': return { details: statusDetails }
        case 'card.setStatusSettings': statusDetails = input.details; return { ok: true }
        case 'card.send': {
          const id = crypto.randomUUID()
          dmMessages.push({ id, from: owner, to: input.to, threadId: input.to, type: 'card', card: input.card, at: Date.now(), read: true, sendState: 'sending' })
          publishDm()
          return { ok: true, notified: true, memoryId: id }
        }
        case 'card.markHandled': {
          dmMessages.find(m => m.id === input.id).handled = input.handled ? { at: Date.now() } : undefined
          publishDm()
          return { ok: true }
        }
        case 'chat.recall': case 'chat.markRead': case 'presence.update': case 'attachment.stage': return {}
        case 'attachment.read': {
          if (!compact || input.messageId !== 'design-dm-4' || input.id !== guideAttachment.id) throw Error('Unexpected attachment')
          if (input.part === 0) return { data: btoa(guideAttachment.text) }
          const bytes = new TextEncoder().encode(guideAttachment.text)
          const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('')
          return { info: { name: guideAttachment.name, mime: 'text/markdown', size: bytes.length, hash,
            sender: 'bob', recipient: owner, message: input.messageId, thumb: '' } }
        }
        case 'kb.page': {
          const items = input.bank === kbBank.id ? (compact ? kbExamples.slice(0, 3) : showcase ? kbExamples : [kbSample]) : []
          return { items, total: items.length, hasMore: false, tags: showcase ? [{ tag: 'API', count: 2 }, { tag: example('发布', 'Release'), count: 1 }] : [] }
        }
        case 'kb.search': return { items: [kbSample, { ...kbSample, id: 'excerpt-only', title: example('独立召回片段', 'Standalone Recall Excerpt'), hasDocument: false }] }
        case 'kb.get': return new Promise(resolve => { window.finishKbDoc = () => resolve({ memory: { ...kbSample, content: kbContent } }) })
        case 'kb.banks':
          if (!hindsight.connected) throw Error('Hindsight 暂不可用')
          return { banks: structuredClone(window.archiveBanks) }
        case 'rooms.cardArchive': case 'rooms.threadArchive': {
          const allowed = name === 'rooms.threadArchive' ? room?.roomType === 'thread'
            : logs.get(room?.id)?.some(m => m.id === input.cardId && m.type === 'card')
          if (!allowed || !window.archiveBanks.some(b => b.id === input.bank && b.canWrite !== false)) throw Error('forbidden')
          return new Promise((resolve, reject) => {
            window.finishArchive = ok => ok ? resolve({ ok: true }) : reject(Error('知识库暂不可用'))
          })
        }
        case 'rooms.list': result = { rooms: [...rooms.values()], nextCursor: null }; break
        case 'rooms.get': result = { room }; break
        case 'rooms.create': result = { room: create(input) }; break
        case 'rooms.presence': return { online: { alice: { devices: 1, bots: ['local:workstation:Triage',
          ...(compact ? ['remote:dev-linux-a:' + encodeURIComponent(example('流程检查', 'Build Bot'))] : [])] } } }
        case 'rooms.messages': {
          const all = logs.get(room.id), forward = input.afterSeq !== undefined
          const matched = all.filter(m => forward ? m.seq > input.afterSeq : input.beforeSeq === undefined || m.seq < input.beforeSeq)
          result = { messages: forward ? matched.slice(0, input.limit) : matched.slice(-input.limit), hasMore: matched.length > input.limit }
          break
        }
        case 'rooms.markRead': room.myReadSeq = input.upToSeq; room.unreadCount = 0; return { myReadSeq: input.upToSeq }
        case 'rooms.botTriggers': result = { triggers: [...triggers.values()].filter(t => t.roomId === room.id && t.status === input.status), nextCursor: null }; break
        case 'rooms.botReject': case 'rooms.botApprove': {
          const t = triggers.get(input.triggerId)
          t.status = name === 'rooms.botApprove' ? 'pending' : 'rejected'
          result = { trigger: t }; break
        }
        case 'rooms.botSettings': return { autoTrigger }
        case 'rooms.setBotSettings': autoTrigger = input.autoTrigger; return { autoTrigger }
        case 'rooms.addMembers': room.members.push(...input.usernames.map(human)); room.revision++; result = { room }; break
        case 'rooms.removeMember': room.members = room.members.filter(m => m.username !== input.username && m.owner !== input.username); room.revision++; result = { room }; break
        case 'rooms.addBot': room.members.push(member(input.bot)); room.revision++; result = { room }; break
        case 'rooms.removeBot': room.members = room.members.filter(m => m.id !== input.botId); room.revision++; result = { room }; break
        case 'rooms.leave': rooms.delete(input.roomId); return { ok: true }
        case 'rooms.dissolve': room.dissolvedAt = Date.now(); room.revision++; return { ok: true }
        case 'rooms.convertToGroup': room.roomType = 'group'; delete room.rootCardId; delete room.rootCardStatus; room.revision++; result = { room }; break
        case 'rooms.rename': room.name = input.name; room.revision++; result = { room }; break
        case 'rooms.setBotConfig': room.members.find(m => m.id === input.botId).autoTrigger = input.autoTrigger; room.revision++; result = { room }; break
        case 'rooms.send': result = { message: add(room, { id: input.id, roomId: room.id, from: owner, senderKind: 'human', triggerDepth: 0, type: 'text', at: Date.now(), text: input.text, mentions: input.mentions, replyTo: input.replyTo }) }; break
        case 'rooms.sendCard': result = { message: add(room, cardMessage(room, input, owner)) }; break
        case 'rooms.cardClose': case 'rooms.cardReopen': case 'rooms.cardMarkHandled': {
          const m = logs.get(room.id).find(m => m.id === input.cardId)
          if (name === 'rooms.cardMarkHandled') m.cardState.myHandled = input.handled ? { at: now } : null
          else m.cardState.close = name === 'rooms.cardReopen' ? { status: 'open', reopenedBy: owner, reopenedAt: now } : { status: 'closed', closedBy: owner, closedAt: now }
          room.revision++
          result = { message: m }; break
        }
        default: throw Error('Unexpected bridge request ' + name)
      }
      return structuredClone(result)
    } }
  if (theme === 'dark') {
    for (const [key, value] of Object.entries({ background: '#17181c', foreground: '#ececf1', card: '#222329', 'card-foreground': '#ececf1',
      popover: '#25262a', 'popover-foreground': '#eeeef0', accent: '#303238', 'accent-foreground': '#fafafa', border: '#414148', input: '#55565a',
      'muted-foreground': '#b4b4b9', primary: '#95b7ff', 'primary-foreground': '#101e38' })) document.documentElement.style.setProperty('--orca-' + key, value)
  }
}

async function clickVisible(page, label, selector = 'button') {
  const handle = await page.waitForFunction((label, selector) => [...document.querySelectorAll(selector)].find(el =>
    (el.textContent.trim() === label || el.getAttribute('aria-label') === label) && el.getClientRects().length && !el.disabled), {}, label, selector)
  try { await handle.asElement().click() } finally { await handle.dispose() }
}

function panelFits(page) {
  return page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
    [...document.querySelectorAll('main, main .scroll, .tab, .settings-card, .mcp-remote, .mcp-authorization, .sticky-actions, .toolbar, .card-actions, .action-menu, .thread-top, .credential-banner, .chat-log, .msg-body, .bubble, .member-row, .mention-menu:not([hidden]), .composer-box, .dialog')].every(el => el.scrollWidth <= el.clientWidth + 1))
}

async function switchPixels(page, selector, checked) {
  await page.waitForFunction((sel, checked) => {
    const input = document.querySelector(sel)
    return input && input.checked === checked && !input.disabled
  }, {}, selector, checked)
  const image = await (await page.$(selector)).screenshot({ encoding: 'base64' })
  const [left, right] = await page.evaluate(async data => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + data
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const ctx = canvas.getContext('2d')
    ctx.drawImage(image, 0, 0)
    return [.26, .74].map(x => [...ctx.getImageData(Math.floor(x * image.width), Math.floor(image.height / 2), 1, 1).data])
  }, image)
  if (checked) assert.deepEqual([left, right], [[18, 58, 77, 255], [255, 255, 255, 255]], selector)
  else {
    const luminance = pixel => pixel[0] * .2126 + pixel[1] * .7152 + pixel[2] * .0722
    assert.ok(Math.abs(luminance(left) - luminance(right)) > 40, selector)
    const [thumb, track] = await page.$eval(selector, input => [
      getComputedStyle(input, '::before').backgroundColor, getComputedStyle(input).backgroundColor
    ])
    const [thumbPixel, trackPixel] = await page.evaluate((thumb, track) => {
      const ctx = document.createElement('canvas').getContext('2d')
      return [thumb, track].map(color => {
        ctx.fillStyle = color
        ctx.fillRect(0, 0, 1, 1)
        return [...ctx.getImageData(0, 0, 1, 1).data]
      })
    }, thumb, track)
    for (const [actual, expected] of [[left, thumbPixel], [right, trackPixel]]) {
      assert.ok(actual.every((channel, i) => Math.abs(channel - expected[i]) <= 1), selector)
    }
  }
}

for (const theme of ['light', 'dark']) test('MCP remote authorization in an iframe · ' + theme, async () => {
  const page = await browser.newPage(), errors = []
  page.on('pageerror', error => errors.push(String(error)))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  page.setDefaultTimeout(5000)
  try {
    await page.setViewport({ width: 320, height: 760, deviceScaleFactor: 2 })
    await page.goto(pathToFileURL(resolve('README.md')).href)
    await page.setContent('<body style="margin:0"><iframe style="display:block;border:0;width:100%;height:100vh" srcdoc="<!doctype html><body></body>"></iframe>')
    const frame = await (await page.waitForSelector('iframe')).contentFrame()
    await frame.waitForFunction(() => location.href === 'about:srcdoc' && document.readyState !== 'loading')
    await frame.evaluate(installBridge, theme, catalogs)
    await frame.addScriptTag({ content: bundle })
    await frame.waitForFunction(() => calls.some(call => call.name === 'session.get'))
    await frame.evaluate(() => bridge.request('session.login', { url: 'https://podpost.example.com' }))
    await (await frame.waitForSelector('nav [data-focus-key="tab:settings"]')).click()
    await (await frame.waitForSelector('.settings-link[aria-label^="Agent 与"]')).click()

    const remote = '[data-mcp-remote=host-docs]', authorization = remote + ' .mcp-authorization'
    const remoteSwitch = remote + ' [aria-label="随插件自动升级"]'
    const confirm = () => clickVisible(frame, '开启自动升级并同步', authorization + ' button')
    const showText = (selector, value) => frame.waitForFunction((selector, value) =>
      document.querySelector(selector)?.textContent.includes(value), {}, selector, value)
    const capture = async label => {
      assert.equal(await panelFits(frame), true)
      await (await frame.$(remote)).screenshot({ path: join(mcpScreenshots, 'mcp-auto-' + label + '-' + theme + '.png') })
    }
    const legacy = () => frame.evaluate(() => showLegacyMcp())
    const target = () => frame.evaluate(() => {
      const { auto, account, installedVersion } = app.store.mcp.remotes.find(item => item.environmentId === 'host-docs')
      return { auto, account, installedVersion }
    })
    await frame.waitForSelector(remoteSwitch)
    await legacy()
    assert.deepEqual(await target(), { auto: false, account: 'synced', installedVersion: '0.3.0' })
    await switchPixels(frame, remoteSwitch, false)
    await capture('off')
    await frame.click(remoteSwitch)
    await confirm()
    await switchPixels(frame, remoteSwitch, true)
    assert.deepEqual(await target(), { auto: true, account: 'synced', installedVersion: '0.4.1' })
    await capture('on')

    await legacy()
    await frame.click(remoteSwitch)
    await showText(remote, '请在下方确认开启自动升级')
    await switchPixels(frame, remoteSwitch, false)
    await capture('pending')
    await frame.evaluate(() => { window.mcpAutoAttempt = () => new Promise(resolve => { window.releaseMcpAuto = resolve }) })
    await confirm()
    await frame.waitForFunction(() => typeof window.releaseMcpAuto === 'function')
    await showText(authorization + ' [role=status]', '正在同步并开启…')
    assert.equal(await frame.$eval(remoteSwitch, el => el.disabled), true)
    await capture('syncing')
    await frame.evaluate(() => window.releaseMcpAuto('storage'))
    await showText(authorization + ' [role=alert]', '无法保存远端同步授权，请重新预览')
    await switchPixels(frame, remoteSwitch, false)
    await capture('storage-error')
    assert.equal(await frame.$$eval(authorization + ' button', buttons =>
      buttons.find(button => button.textContent === '开启自动升级并同步').disabled), true)

    await clickVisible(frame, '重新预览', authorization + ' button')
    await frame.evaluate(() => { window.mcpAutoAttempt = () => 'ssh' })
    await confirm()
    await showText(authorization + ' [role=alert]', '远端暂时不可用，待恢复后重试')
    await showText(authorization, '自动升级授权已保存')
    await switchPixels(frame, remoteSwitch, true)
    await capture('ssh-error')

    await clickVisible(frame, '重新预览', authorization + ' button')
    await frame.evaluate(() => { delete window.mcpAutoAttempt })
    await confirm()
    await frame.waitForSelector(authorization, { hidden: true })
    await switchPixels(frame, remoteSwitch, true)
    assert.deepEqual(await target(), { auto: true, account: 'synced', installedVersion: '0.4.1' })
    assert.deepEqual(errors, [])
  } catch (error) {
    if (errors.length) throw new Error(errors.join('\n'), { cause: error })
    throw error
  } finally { await page.close() }
})

for (const width of widths) for (const theme of ['light', 'dark']) test(width + 'px ' + theme + ' · production panel interactions', async () => {
  const page = await browser.newPage(), errors = []
  page.on('pageerror', error => errors.push(String(error)))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  page.setDefaultTimeout(4000)
  const click = (label, selector) => clickVisible(page, label, selector)
  const has = (label, selector = 'button') => page.evaluate((label, selector) => [...document.querySelectorAll(selector)].some(el => el.textContent.trim() === label && el.getClientRects().length), label, selector)
  const last = async name => {
    await page.waitForFunction(name => calls.some(call => call.name === name), {}, name)
    return page.evaluate(name => calls.filter(call => call.name === name).at(-1).input, name)
  }
  const expectText = (value, selector = 'main') => page.waitForFunction((value, selector) =>
    document.querySelector(selector)?.textContent.includes(value), {}, value, selector)
  const box = name => page.click('input[type=checkbox][aria-label="' + name + '"]')
  const input = (name, value) => page.type('[aria-label="' + name + '"]', value)
  try {
    await page.setViewport({ width, height: 740 })
    await page.goto(pathToFileURL(resolve('README.md')).href)
    await page.setContent('<!doctype html><body></body>')
    await page.evaluate(installBridge, theme, catalogs)
    await page.addScriptTag({ content: bundle })
    const fits = () => panelFits(page)
    const capture = async (name, dir = screenshots) => {
      assert.equal(await fits(), true)
      if (width === 320) await page.screenshot({ path: join(dir, name + '-' + theme + '.png') })
    }
    const tab = i => page.click('nav [role=tab]:nth-child(' + i + ')')
    const more = () => click('更多卡片操作')
    const createMenu = () => click('新建卡片或群', '.create-btn')
    const hide = async name => { await click(name + '的会话操作'); await click('移出列表', '[role=menuitem]') }
    const mainTabs = () => page.$$eval('nav [role=tab] .nowrap', nodes => nodes.map(n => n.textContent))
    const liteUrl = 'https://podpost.example.com/services/test-deployments/collaboration/shared-messaging-service/'
    const hindsightUrl = 'http://localhost:8888'
    await expectText('连接 Podpost 服务')
    assert.equal(await page.$eval('#settings-server', el => el.placeholder), 'https://podpost.example.com')
    await click('测试连接')
    await expectText('请填写有效的服务器地址')
    await page.type('#settings-server', liteUrl)
    await click('测试连接')
    await expectText('连接测试通过')
    assert.deepEqual(await last('session.test'), { url: liteUrl })
    assert.equal(await page.evaluate(() => app.store.s.backend), null)
    await click('邀请码注册')
    await page.type('#settings-name', 'alice')
    await page.type('#settings-password', 'fixture-password')
    await page.type('#settings-invite', 'team-invite')
    await capture('unified-welcome')
    await click('注册并登录')
    assert.deepEqual(await last('session.register'),
      { url: liteUrl, username: 'alice', password: 'fixture-password', inviteCode: 'team-invite' })
    await expectText('轻量协作群')
    assert.deepEqual(await mainTabs(), ['消息', '通讯录', '设置'])
    await tab(2)
    await page.focus('[data-focus-key="tab:contacts"]')
    await page.keyboard.press('ArrowRight')
    await expectText('账号与连接')
    await expectText(liteUrl)
    await click('更新凭据')
    await expectText('更换服务器或账号后会切出当前会话。')
    await page.type('#settings-password', 'fixture-password')
    await click('登录', '.credentials-form button')
    assert.deepEqual(await last('session.login'), { url: liteUrl, username: 'alice', password: 'fixture-password' })
    await page.waitForFunction(() => !app.store.s.settingsBusy)
    await tab(1)
    await click('轻量协作群', '.peer-name')
    await expectText('轻量版待办')
    await page.waitForSelector('[data-msg-id=lite-bot-reply] .bot-avatar[data-agent=codex] svg')
    await page.waitForSelector('[data-msg-id=lite-bot-reply] .message-mention')
    assert.equal(await has('已处理'), true)
    await more()
    assert.equal(await has('归档到 Hindsight', '[role=menuitem]'), false)
    assert.equal(await has('结单', '[role=menuitem]'), true)
    await page.keyboard.press('Escape')
    await capture('unified-lite-room')
    assert.equal(await page.evaluate(() => calls.some(call => call.name.startsWith('kb.'))), false)
    await tab(3)
    await click('更新凭据')
    await click('收起')
    await page.evaluate(() => removeDemoRoom())
    await click('Hindsight 知识库（可选）')
    assert.equal(await page.$eval('#hindsight-url', el => el.placeholder), hindsightUrl)
    await page.type('#hindsight-url', hindsightUrl)
    await page.type('#hindsight-apiKey', 'fixture-key')
    await click('测试连接', '#hindsight-fields button')
    await expectText('连接测试通过')
    assert.deepEqual(await last('hindsight.test'), { url: hindsightUrl, apiKey: 'fixture-key' })
    assert.deepEqual(await mainTabs(), ['消息', '通讯录', '设置'])
    await click('保存并连接')
    await expectText('已连接 · 1 个知识库')
    assert.deepEqual(await last('hindsight.configure'), { url: hindsightUrl, apiKey: 'fixture-key' })
    assert.equal(await page.$eval('#hindsight-apiKey', el => el.value), '')
    await click('测试连接', '#hindsight-fields button')
    await page.waitForFunction(() => calls.filter(call => call.name === 'hindsight.test').length === 2)
    await expectText('连接测试通过')
    assert.deepEqual(await last('hindsight.test'), { url: hindsightUrl, useSavedApiKey: true })
    await click('保存并连接')
    await page.waitForFunction(() => calls.filter(call => call.name === 'hindsight.configure').length === 2 && !app.store.hindsight.busy)
    assert.deepEqual(await last('hindsight.configure'), { url: hindsightUrl, keepSavedApiKey: true })
    await tab(1)
    await expectText('验收讨论')
    await expectText('@我')
    await expectText('待处理')
    assert.deepEqual(await mainTabs(), ['消息', '通讯录', '知识库', '设置'])
    assert.equal(await page.$eval('.tab-count', el => el.textContent), '2')
    assert.equal(await page.$('[data-peer=bob]'), null)
    const assertColdCardSearch = async () => {
      await input('搜索会话', '开工验收卡')
      await page.waitForSelector('[data-name=验收讨论] .peer-preview mark')
      assert.equal(await page.$$('.conversation').then(rows => rows.length), 1)
      assert.equal(await page.$eval('[data-name=验收讨论] .peer-preview mark', mark => mark.textContent), '开工验收卡')
      assert.equal(await fits(), true)
      await page.$eval('[aria-label=搜索会话]', el => { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })) })
    }
    assert.equal(await page.$eval('[data-name=验收讨论] .peer-preview', el => el.textContent), '周一晨会已完成')
    assert.equal(await page.evaluate(() => calls.some(call => call.name === 'rooms.messages' && call.input.roomId !== 'lite-group')), false)
    await assertColdCardSearch()
    await input('搜索会话', 'chen')
    assert.deepEqual(await page.$$('.conversation').then(rows => rows.length), 3)
    for (const [name, source] of [['chen', '私聊'], ['验收讨论', '群'], ['发布清单', '线程']]) {
      assert.equal(await page.$eval('[data-name=' + name + '] .conversation-source', el => el.textContent), source)
      assert.equal(await page.$eval('[data-name=' + name + '] mark', el => el.textContent), 'chen')
    }
    assert.equal(await fits(), true)
    await page.$eval('[aria-label=搜索会话]', el => { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })) })
    await page.hover('[data-name=发布清单]')
    const brand = await page.$eval('.top', header => {
      const mark = header.querySelector('.podpost-mark')
      return { header: header.getBoundingClientRect().height, w: mark.clientWidth, h: mark.clientHeight,
        shapes: [...mark.children].map(node => node.tagName), bubble: getComputedStyle(mark.children[1]).fill,
        dots: getComputedStyle(mark.lastElementChild).fill, label: getComputedStyle(header.querySelector('.brand')).fontSize }
    })
    assert.deepEqual(brand, { header: 44, w: 28, h: 28, shapes: ['path', 'path', 'circle', 'circle', 'circle'],
      bubble: theme === 'dark' ? 'rgb(126, 196, 214)' : 'rgb(18, 58, 77)',
      dots: theme === 'dark' ? 'rgb(18, 35, 45)' : 'rgb(255, 255, 255)', label: '14.5px' })
    await capture('messages-new-logo')
    await click('卡片')
    assert.equal(await page.$('[data-peer]'), null)
    assert.ok(await page.$('[data-name=验收讨论]'))
    await page.select('[aria-label=会话类型]', 'thread')
    assert.equal(await page.$('[data-name=验收讨论]'), null)
    await page.select('[aria-label=会话类型]', 'all')
    await click('未读')
    await page.waitForSelector('[data-peer=chen]')
    assert.equal(await page.$('[data-name=发布清单]'), null)
    await page.focus('[data-focus-key="filter:全部"]')
    await page.keyboard.press('Enter')
    assert.equal(await page.evaluate(() => document.activeElement.dataset.focusKey), 'filter:全部')
    await page.focus('[data-focus-key="tab:chat"]')
    await page.keyboard.press('ArrowRight')
    await page.waitForSelector('[data-focus-key="tab:contacts"][aria-selected=true]')
    await page.keyboard.press('ArrowLeft')
    await page.waitForSelector('[data-focus-key="tab:chat"][aria-selected=true]')
    await input('搜索会话', '验收清单')
    await page.waitForSelector('[data-peer=chen] mark')
    await capture('after-message-search')
    await page.$eval('[aria-label=搜索会话]', el => { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })) })
    await input('搜索会话', '发布')
    assert.equal(await page.$$('.conversation').then(rows => rows.length), 1)
    await page.focus('[aria-label=搜索会话]')
    await page.keyboard.press('Home')
    await page.keyboard.down('Shift'); await page.keyboard.press('End'); await page.keyboard.up('Shift')
    await page.keyboard.press('Backspace')
    await page.focus('.create-btn')
    await page.keyboard.press('Enter')
    await page.keyboard.press('ArrowDown')
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '新建固定群')
    await page.keyboard.press('Escape')
    assert.equal(await page.$('[role=menu]'), null)
    await createMenu()
    await page.click('.brand')
    assert.equal(await page.$('[role=menu]'), null)
    await hide('chen')
    await page.waitForSelector('.toast-undo')
    assert.equal(await page.$('[data-peer=chen]'), null)
    assert.equal(await page.$eval('.tab-count', el => el.textContent), '1')
    await click('撤销', '.toast button')
    await page.waitForSelector('[data-peer=chen]')
    assert.deepEqual(await last('conversations.unhide'), { key: 'dm:chen' })
    await hide('chen')
    await page.evaluate(() => receiveDm())
    await page.waitForSelector('[data-peer=chen]')
    await hide('chen')
    await click('已隐藏会话 (1)', '.hidden-conversations summary')
    await click('恢复 chen', '.hidden-conversations button')
    await page.waitForSelector('[data-peer=chen]')
    assert.deepEqual(await last('conversations.unhide'), { key: 'dm:chen' })
    await hide('chen')
    await tab(2)
    await expectText('全部同事')
    await page.waitForSelector('.directory-entry')
    await page.waitForSelector('.toast-undo', { hidden: true, timeout: 6500 })
    const sectionToggle = group => `.directory-toggle[aria-controls="contacts-${group}"]`
    const sectionState = group => page.$eval(sectionToggle(group), el => {
      const list = document.getElementById(el.getAttribute('aria-controls'))
      return { expanded: el.getAttribute('aria-expanded'), hidden: list.hidden,
        count: Number(el.querySelector('.directory-count').textContent), entries: list.querySelectorAll('.directory-entry').length }
    })
    const assertSection = async (group, open, count) => assert.deepEqual(await sectionState(group),
      { expanded: String(open), hidden: !open, count, entries: open ? count : 0 })
    const directorySections = [['groups', 1], ['bots', 2], ['peers', 2]]
    for (const [group, count] of directorySections) {
      await assertSection(group, true, count)
      await page.focus(sectionToggle(group))
      await page.keyboard.press('Enter')
      await assertSection(group, false, count)
      assert.equal(await page.$eval(sectionToggle(group), el => el === document.activeElement), true)
    }
    assert.equal(await fits(), true)
    await click('+ 建群')
    await page.waitForSelector('[aria-label=群名称]')
    await click('返回')
    await assertSection('groups', false, 1)
    await tab(1)
    await tab(2)
    for (const [group, count] of directorySections) await assertSection(group, false, count)
    const directorySearch = '[aria-label=搜索通讯录]'
    for (const [group, value] of [['groups', '验收'], ['bots', 'INDEX'], ['peers', 'bob']]) {
      await page.focus(directorySearch)
      await page.keyboard.press('Backspace')
      await input('搜索通讯录', value)
      for (const [other] of directorySections) await assertSection(other, other === group, other === group ? 1 : 0)
      assert.equal(await fits(), true)
      await page.click(directorySearch, { clickCount: 3 })
      await page.keyboard.press('Backspace')
      for (const [other, count] of directorySections) await assertSection(other, false, count)
    }
    for (const [group, count] of directorySections) {
      await page.click(sectionToggle(group))
      await assertSection(group, true, count)
    }
    await capture('contacts')
    assert.equal(await page.$eval('.directory-entry .bot-avatar[data-agent=codex] svg path', el => el.getTotalLength() > 50), true)
    await click('Index', '.directory-entry strong')
    await expectText('暂未加入群聊')
    assert.equal(await page.$eval('nav [aria-selected=true] .nowrap', el => el.textContent), '通讯录')
    assert.equal(await page.$eval('.bot-metadata .chip', el => el.textContent), 'dev-linux-a')
    assert.equal(await page.$eval('.bot-profile .agent-icon', el => el.dataset.agent), 'codex')
    assert.equal(await page.$eval('.bot-presence .dot', el => el.classList.contains('ok')), true)
    await page.evaluate(() => window.botConnection('disconnected'))
    await expectText('离线')
    assert.equal(await page.$eval('.bot-presence .dot', el => el.classList.contains('off')), true)
    await page.evaluate(() => window.botConnection('connected'))
    await expectText('在线')
    await click('带它建群')
    assert.equal(await page.$eval('[aria-label=Index]', el => el.checked), true)
    assert.equal(await page.$eval('[aria-label=Triage]', el => el.checked), false)
    await click('返回')
    await expectText('暂未加入群聊')
    await click('去设置管理全局自动触发')
    await page.waitForSelector('#bot-default input')
    assert.equal(await page.evaluate(() => document.activeElement.id), 'bot-default')
    await tab(2)
    await click('+ 建群')
    await page.waitForSelector('[aria-label=群名称]')
    await click('返回')
    assert.equal(await page.$eval('main h2', el => el.textContent), '通讯录')
    await click('刷新目录')
    await input('搜索通讯录', 'bob')
    assert.equal(await page.$$('.directory-entry').then(r => r.length), 1)
    await page.click('[aria-label=搜索通讯录]', { clickCount: 3 })
    await page.keyboard.press('Backspace')
    await click('Triage', '.directory-entry strong')
    await expectText('已加入的群聊')
    assert.equal(await page.$eval('.bot-metadata .chip', el => el.textContent), '本机')
    assert.equal(await page.$eval('.bot-detail .directory-count', el => el.textContent), '1')
    assert.equal(await page.$$eval('.bot-actions button', ([a, b]) => a.offsetTop === b.offsetTop && a.offsetWidth > 0 && b.offsetWidth > 0), true)
    await capture('bot-detail')
    assert.ok(await page.$eval('.bot-profile [data-agent=codex] path', el => el.getTotalLength() > 100))
    await click('带它发卡片')
    assert.equal(await page.$eval('[aria-label=Triage]', el => el.checked), true)
    assert.equal(await page.$eval('[aria-label=Index]', el => el.checked), false)
    await click('返回')
    await click('返回通讯录')
    await click('chen', '.directory-entry strong')
    await expectText('验收清单我已经更新好了。')
    assert.deepEqual(await last('conversations.unhide'), { key: 'dm:chen' })
    await page.evaluate(() => addFailedMessage())
    await expectText('未落库')
    await click('重试', '[data-msg-id="send-failed"] button')
    assert.deepEqual(await last('chat.retry'), { id: 'send-failed' })
    await page.evaluate(() => removeFailedMessage())
    await click('共同线程 2')
    assert.deepEqual(await page.$$eval('.action-menu [role=menuitem]', items => items.map(item => item.firstChild.textContent)),
      ['发布清单', '验收讨论'])
    await expectText('待我处理')
    assert.equal(await fits(), true)
    await page.keyboard.press('Escape')
    assert.equal(await page.$('.action-menu'), null)
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '共同线程 2')
    await click('共同线程 2')
    await page.click('.brand')
    assert.equal(await page.$('.action-menu'), null)
    await click('共同线程 2')
    await page.click('.action-menu [role=menuitem]:first-child')
    await expectText('线程主卡')
    await expectText('发布清单')
    await click('返回')
    await hide('验收讨论')
    const hiddenRoom = await last('conversations.hide')
    await hide('发布清单')
    await hide('chen')
    await expectText('还没有活跃会话')
    await click('新建卡片或群', '.empty-actions button')
    await click('发卡片（1 人或多人）')
    await click('返回')
    await click('去通讯录找同事')
    await page.evaluate(() => { window.directoryFailure = 'HTTP 403 forbidden' })
    await click('刷新目录')
    await expectText('当前账号没有访问权限')
    await page.click('.inline-notice summary')
    assert.equal(await page.$eval('.notice-detail', el => el.offsetHeight > 0 && el.textContent.includes('403')), true)
    await page.evaluate(() => { window.directoryFailure = '' })
    await click('重试', '.inline-notice button')
    await click('Triage', '.directory-entry strong')
    await click('验收讨论', '.bot-detail .directory-entry strong')
    assert.deepEqual(await last('conversations.unhide'), hiddenRoom)
    await expectText('Triage 已完成')
    assert.equal(await fits(), true)
    await click('交给 Agent')
    await page.waitForFunction(() => app.store.s.assign?.to.startsWith('room:'))
    assert.equal(await page.evaluate(() => app.store.s.assign.cardId), await page.evaluate(() => app.store.rooms.pages.get(app.store.rooms.activeRoomId).root?.id || app.store.rooms.pages.get(app.store.rooms.activeRoomId).messages[0].id))
    const pickWorkspace = name => click(name, '.tree-ws .tree-name')
    const pressed = () => page.$$eval('.installed-agent[aria-pressed=true] > span:last-child', nodes => nodes.map(n => n.textContent))
    await click('新建 Agent')
    const wsSelect = '[role=dialog] select[aria-label=工作区]'
    await page.waitForSelector(wsSelect)
    const local = await page.$eval(wsSelect, el => [...el.options].find(o => o.text.includes('本机工作区')).value)
    await page.select(wsSelect, local)
    await page.waitForSelector('[role=dialog] .installed-agent')
    await click('取消', '[role=dialog] button')
    await pickWorkspace('本机工作区')
    const codex = catalogs.local.find(agent => agent.id === 'codex')
    assert.ok(codex)
    await expectText(codex.name)
    assert.deepEqual(await pressed(), catalogs.local.filter(agent => agent.default).slice(0, 1).map(agent => agent.name))
    await pickWorkspace('文档工作区')
    await expectText('请选择 Agent')
    assert.equal(await page.$eval('.sticky-actions .primary', el => el.disabled), true)
    await expectText('列表可能已过期')
    const antigravity = catalogs.remote.find(agent => agent.id === 'antigravity')
    assert.ok(antigravity)
    await click(antigravity.name, '.installed-agent')
    assert.ok(await page.$eval('.installed-agent [data-agent=antigravity] path', el => el.getTotalLength() > 30))
    assert.equal(await page.$eval('.sticky-actions .primary', el => el.disabled), false)
    await click('重试', '.agent-retry button')
    assert.deepEqual(await last('orca.agents'), { environment: catalogs.remoteEnvironment, worktree: 'id:folder:文档工作区', force: true })
    await pickWorkspace('本机工作区')
    assert.deepEqual(await pressed(), [antigravity.name])
    await page.$eval('.installed-picker', el => el.scrollIntoView({ block: 'center' }))
    await page.waitForSelector('.toast', { hidden: true, timeout: 6500 })
    await capture('assign-agents')
    await click('开始处理')
    assert.equal((await last('orca.startWorker')).agent, antigravity.id)
    await click('成员')
    assert.equal(await has('解散群聊'), false)
    assert.equal(await page.$$eval('[data-member="user:chen"] button', nodes => nodes.length), 0)
    assert.equal(await page.$$eval('[data-member^="bot:bob"] button', nodes => nodes.length), 0)
    await page.waitForSelector('[data-member^="bot:alice"] [aria-label="在线"]')
    await page.evaluate(() => changePresence({}))
    await page.waitForSelector('[data-member^="bot:alice"] [aria-label="离线"]')
    await box('自动触发')
    assert.equal((await last('rooms.setBotConfig')).autoTrigger, false)
    await click('返回')
    await click('放行交给 Bot')
    await last('rooms.botApprove')
    await click('忽略')
    await last('rooms.botReject')
    await click('手动补跑')
    await page.waitForFunction(() => calls.filter(c => c.name === 'rooms.botApprove').length === 2)
    await page.waitForSelector('.toast', { hidden: true, timeout: 6500 })
    await more()
    await capture('room-card')
    assert.equal(await page.$eval('.room-message article', el => el.dataset.state), 'pending')
    await page.keyboard.press('Escape')
    await click('已处理')
    assert.equal((await last('rooms.cardMarkHandled')).handled, true)
    await click('撤销已处理')
    await more()
    assert.equal(await has('归档到 Hindsight'), true)
    assert.equal(await page.evaluate(() => calls.filter(c => c.name === 'kb.banks').length), 0)
    await click('结单')
    await expectText('已结单')
    await more()
    await click('归档到 Hindsight')
    await expectText('部分知识库未声明写入权限', '[role=dialog]')
    assert.deepEqual(await page.$$eval('[aria-label="目标知识库"] option', options => options.map(el => el.value)), ['', 'legacy'])
    await page.evaluate(() => { window.archiveBanks = [{ id: 'reader', name: '只读库', canWrite: false }] })
    await click('重新加载', '.room-archive button')
    await expectText('没有可用于归档的知识库', '[role=dialog]')
    await page.evaluate(() => archiveBanks.push(archiveWritable))
    await click('重新加载', '.room-archive button')
    const selector = '[aria-label="目标知识库"]'
    await page.waitForSelector(selector)
    assert.deepEqual(await page.$$eval(selector + ' option', items => items.map(item => item.value)), ['', 'project:review'])
    assert.equal(await page.$$eval('.room-archive button', els => els.find(el => el.textContent === '确认归档').disabled), true)
    await page.select(selector, 'project:review')
    await click('确认归档')
    await expectText('归档中…', '[role=dialog]')
    const archiveRef = await last('rooms.cardArchive')
    assert.deepEqual(archiveRef, await page.evaluate(() => ({ roomId: app.store.rooms.activeRoomId,
      cardId: document.querySelector('[data-message]').dataset.message, bank: 'project:review' })))
    await page.evaluate(() => finishArchive(false))
    await expectText('归档失败，请重试', '[role=dialog]')
    assert.equal(await fits(), true)
    assert.equal(await page.$eval(selector, el => el.value), archiveRef.bank)
    await click('重试归档')
    await page.waitForFunction(() => calls.filter(c => c.name === 'rooms.cardArchive').length === 2)
    await page.evaluate(() => finishArchive(true))
    await expectText('已归档到 Hindsight · 接口评审归档')
    await more()
    assert.equal(await has('重开'), true)
    assert.equal(await page.$eval('.room-archive', el => el.scrollWidth <= el.clientWidth), true)
    assert.equal(await fits(), true)
    await click('重开')
    await expectText('进行中')
    await page.evaluate(() => switchAssignees(['user:chen']))
    await expectText('负责人 · chen')
    await more()
    assert.equal(await has('结单'), false)
    await click('回复/贴结果')
    await input('群消息', '@')
    await page.waitForSelector('.mention-menu:not([hidden])')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowUp')
    const mention = await page.$eval('[aria-label=群消息]', el => {
      const node = document.getElementById(el.getAttribute('aria-activedescendant'))
      return { text: node?.textContent, selected: node?.getAttribute('aria-selected'),
        id: node?.id, selectedCount: document.querySelectorAll('.mention-option[aria-selected=true]').length }
    })
    assert.equal(mention.selected, 'true')
    assert.equal(mention.selectedCount, 1)
    assert.ok(mention.id)
    assert.match(mention.text, /^@Triage/)
    await page.keyboard.press('Enter')
    await page.keyboard.type('review')
    await page.keyboard.press('Enter')
    const sent = await last('rooms.send')
    assert.equal(sent.text, '@Triage review')
    assert.equal(sent.mentions[0].id, 'bot:alice:local:workstation:Triage')
    assert.ok(sent.replyTo)
    await page.waitForFunction(() => calls.filter(c => c.name === 'rooms.cardMarkHandled').length === 3)
    assert.deepEqual(await last('rooms.cardMarkHandled'), { roomId: sent.roomId, cardId: sent.replyTo, handled: true })
    await click('返回')
    await createMenu()
    await click('新建固定群')
    await input('群名称', '接口工作组')
    await input('搜索同事或 Bot', 'bob')
    await box('bob')
    await page.click('[aria-label="搜索同事或 Bot"]', { clickCount: 3 })
    await page.keyboard.press('Backspace')
    await box('Triage')
    assert.equal(await fits(), true)
    await click('创建群聊')
    await expectText('接口工作组')
    const created = await last('rooms.create')
    assert.deepEqual(created.usernames, ['bob'])
    assert.deepEqual(created.bots[0].host, { kind: 'local', deviceId: '', hostName: '' })
    await click('接口工作组')
    await page.click('[aria-label="新群名"]', { clickCount: 3 })
    await input('新群名', '发布组')
    await click('保存')
    await expectText('发布组')
    await click('成员')
    assert.equal(await has('解散群聊'), true)
    assert.equal(await page.$$eval('[data-member="user:bob"] button', n => n.length), 1)
    await click('拉同事 / 拉入我的 Bot')
    await box('chen')
    await click('添加所选成员')
    await page.waitForSelector('[data-member="user:chen"] button')
    await page.click('[data-member="user:chen"] button')
    await click('移出成员', '[role=dialog] button')
    await last('rooms.removeMember')
    await page.waitForFunction(() => !document.querySelector('[data-member="user:chen"]'))
    await page.click('[data-member^="bot:alice"] button')
    await click('移出 Bot', '[role=dialog] button')
    await last('rooms.removeBot')
    await click('拉同事 / 拉入我的 Bot')
    await box('Triage')
    await click('添加所选成员')
    await last('rooms.addBot')
    assert.equal(await fits(), true)
    await click('解散群聊')
    await page.waitForSelector('[role=dialog]')
    await click('取消')
    await click('返回')
    await click('返回')
    await createMenu()
    await click('发卡片（1 人或多人）')
    await box('bob')
    await box('chen')
    await input('标题', '评审事项')
    await input('正文', '@bo')
    await page.keyboard.press('Enter')
    await page.keyboard.type('请复核接口字段，并把结果发回这个线程。')
    await click('将 @bob 设为负责人')
    await click('预览')
    await page.waitForSelector('main .card .md')
    assert.equal(await fits(), true)
    await click('发送卡片')
    await expectText('线程主卡')
    const thread = await last('rooms.create')
    assert.equal(await has('已处理'), false)
    assert.equal(await page.$('article .chip.pending'), null)
    assert.equal(await page.$eval('article .card-type', el => el.textContent), '代办卡片')
    assert.equal(await page.$eval('article', el => el.dataset.state), 'open')
    await capture('room-outgoing-card')
    assert.equal(thread.roomType, 'thread')
    assert.deepEqual(thread.rootCard.assignees, ['user:bob'])
    assert.equal(thread.rootCard.mentions[0].username, 'bob')
    await click('归档线程到 Hindsight')
    await page.waitForSelector('[role=dialog] [aria-label="目标知识库"]')
    await page.select('[aria-label="目标知识库"]', 'project:review')
    assert.equal(await fits(), true)
    await click('确认归档')
    assert.deepEqual(await last('rooms.threadArchive'), { roomId: thread.roomId, bank: 'project:review' })
    await page.evaluate(() => finishArchive(true))
    await expectText('已归档到 Hindsight · 接口评审归档')
    assert.equal(await page.$$eval('article [data-drag-handle]', n => n.length), 1)
    const textBox = await page.$eval('article .md p', p => {
      const r = document.createRange()
      r.selectNodeContents(p)
      const bounds = r.getBoundingClientRect()
      return { x: bounds.x, end: bounds.right, y: bounds.y + bounds.height / 2 }
    })
    await page.mouse.move(textBox.x, textBox.y)
    await page.mouse.down()
    await page.mouse.move(textBox.end, textBox.y, { steps: 5 })
    await page.mouse.up()
    assert.match(await page.evaluate(() => getSelection().toString()), /@bob/)
    assert.equal(await page.evaluate(() => app.drag.dragging), false)
    const grip = await page.$('[data-drag-handle]')
    const source = await grip.boundingBox()
    await page.mouse.move(source.x + 3, source.y + 3)
    await page.mouse.down()
    await page.mouse.move(source.x + 13, source.y + 3, { steps: 4 })
    const target = await page.waitForSelector('[data-sheet=drop]:not([hidden]) [data-drop="room:' + created.roomId + '"]', { visible: true })
    await target.evaluate(el => el.scrollIntoView({ block: 'nearest' }))
    const dest = await target.boundingBox()
    await page.mouse.move(dest.x + dest.width / 2, dest.y + dest.height / 2, { steps: 6 })
    assert.equal(await page.evaluate((x, y) => document.elementFromPoint(x, y)?.closest('[data-drop]')?.dataset.drop,
      dest.x + dest.width / 2, dest.y + dest.height / 2), 'room:' + created.roomId)
    await page.mouse.up()
    await click('发送', '[role=dialog] button')
    assert.equal((await last('rooms.sendCard')).roomId, created.roomId)
    await click('卡片')
    await input('标题', '交接记录')
    await input('正文', '附上验收文件')
    const file = await page.$('input[type=file]')
    await file.uploadFile(resolve('README.md'))
    await expectText('README.md')
    await click('发送卡片')
    await page.waitForFunction(() => calls.some(c => c.name === 'rooms.sendCard' && c.input.files?.length))
    assert.equal((await last('rooms.sendCard')).files[0].name, 'README.md')
    await last('attachment.stage')
    await click('成员')
    await click('转为固定群')
    await last('rooms.convertToGroup')
    await click('退出群聊')
    await click('退出群聊', '[role=dialog] button')
    await last('rooms.leave')
    await page.waitForSelector('.room-row')
    await click('发布组', '.room-row .peer-name')
    await click('成员')
    await click('解散群聊')
    await click('解散群聊', '[role=dialog] button')
    await last('rooms.dissolve')
    await page.waitForFunction(() => !document.querySelector('[data-name=发布组]'))
    await createMenu()
    await click('发卡片（1 人或多人）')
    await box('bob')
    await input('标题', '私聊卡')
    await input('正文', '一位收件人')
    await tab(2)
    await expectText('有未保存的修改')
    await click('保存并返回')
    await expectText('全部同事')
    await tab(1)
    await expectText('草稿 · 私聊卡')
    await createMenu()
    await click('发卡片（1 人或多人）')
    await click('发送卡片')
    assert.equal((await last('card.send')).to, 'bob')
    await page.click('button[role=tab]:last-child')
    await expectText('账号与连接')
    const settingsFit = () => page.evaluate(() => {
      const settings = document.querySelector('.settings')
      return !!settings && settings.scrollWidth <= innerWidth && document.documentElement.scrollWidth <= innerWidth &&
        [...settings.querySelectorAll(':scope > *, .settings-card *')]
          .filter(el => !el.closest('.env-sample') && el.clientWidth && el.tagName !== 'INPUT' && el.tagName !== 'SELECT')
          .every(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth)
    })
    assert.equal(await page.$('.credentials-form'), null)
    assert.equal(await page.$eval('.settings-notices', el => el.getClientRects().length), 0)
    assert.equal(await settingsFit(), true)
    await capture('settings-after')
    await click('更新凭据')
    assert.equal(await page.$eval('.settings-account .credentials-form input[type=password]', el => el.type), 'password')
    await page.type('#settings-password', 'expired')
    await click('登录', '.credentials-form button')
    await expectText('登录已过期')
    await page.$eval('#settings-password', el => { el.value = 'fixture-password'; el.dispatchEvent(new Event('input', { bubbles: true })) })
    await click('登录', '.credentials-form button')
    assert.deepEqual(await last('session.login'), { url: liteUrl, username: 'alice', password: 'fixture-password' })
    await expectText('凭证已保存，连接会自动恢复')
    await click('退出账号')
    await expectText('确认退出账号')
    assert.equal(await page.evaluate(() => calls.some(call => call.name === 'session.logout')), false)
    await click('取消', '.settings-logout button')
    await click('收起')
    assert.equal(await page.$('.credentials-form'), null)
    await click('重连')
    await last('session.reconnect')
    await page.waitForFunction(() => !app.store.s.settingsBusy)
    const agentEntry = '.settings-link[aria-label="Agent 与内置 MCP"] small'
    await expectText('本机已就绪 · 已接 3 个 Agent')
    await page.evaluate(() => mcpConflict())
    await expectText('需要检查')
    await click('Agent 与内置 MCP')
    await expectText('已更新，重启或重连 Agent 后生效')
    await expectText('冲突')
    await expectText('配置目录尚未创建')
    assert.equal(await has('重试 Antigravity'), true)
    await click('查看配置指引', '.mcp-local summary')
    await expectText('/example/config/agents/long-configuration-directory/')
    assert.equal(await settingsFit(), true)
    await page.evaluate(() => mcpConflict())
    assert.equal(await page.$eval('.mcp-manual details', el => el.open), false)
    await click('手工配置 MCP', '.mcp-manual summary')
    assert.deepEqual(await page.$$eval('.mcp-manual .settings-facts dt', nodes => nodes.map(node => node.textContent)),
      ['启动器', '默认 Agent', '服务器', 'host'])
    assert.equal(await page.$eval('.env-sample', el => el.scrollWidth > el.clientWidth), true)
    await page.$eval('body', el => { navigator.clipboard.writeText = async text => { window.copiedConfig = text } })
    await click('复制配置')
    await page.waitForFunction(() => window.copiedConfig?.includes('PODPOST_URL='))
    await click('手工配置 MCP', '.mcp-manual summary')
    await box('自动为本机 Agent 安装并同步 MCP')
    assert.deepEqual(await last('mcp.setAutoInstall'), { enabled: false })
    await click('卸载本机托管')
    assert.equal(await page.evaluate(() => calls.some(call => call.name === 'mcp.uninstallLocal')), false)
    await click('取消', '[role=dialog] button')
    await click('卸载本机托管')
    await click('确认卸载', '[role=dialog] button')
    await last('mcp.uninstallLocal')
    await expectText('尚未安装')
    await click('立即同步', '.mcp-local button')
    await expectText('~/.codex/config.toml', '[role=dialog]')
    await click('确认本次同步', '[role=dialog] button')
    assert.deepEqual(await last('mcp.syncLocal'), { consentId: 'once' })
    await page.waitForFunction(() => app.store.mcp.local?.installedVersion === '0.4.1')
    await box('自动为本机 Agent 安装并同步 MCP')
    await click('确认开启自动同步', '[role=dialog] button')
    assert.deepEqual(await last('mcp.setAutoInstall'), { enabled: true, consentId: 'auto' })
    await switchPixels(page, '.mcp-local input[role="switch"]', true)

    const remote = '[data-mcp-remote=host-docs]'
    const remoteClick = label => click(label, remote + ' button')
    const remoteAuto = remote + ' [aria-label="随插件自动升级"]'
    await switchPixels(page, remoteAuto, false)
    await remoteClick('手动同步一次')
    await expectText('将向该系统用户私有目录写入 0600 成员凭据文件')
    await page.waitForSelector(remote + ' .mcp-authorization')
    assert.equal(await page.evaluate(() => calls.some(call => call.name === 'mcp.syncRemote')), false)
    assert.equal(await settingsFit(), true)
    await page.waitForSelector('.toast', { hidden: true, timeout: 6500 })
    const fullHeight = await page.$eval('.settings-detail', el => Math.ceil(el.getBoundingClientRect().top + el.scrollHeight))
    await page.setViewport({ width, height: fullHeight + 2 })
    await capture('mcp-settings', mcpScreenshots)
    await page.setViewport({ width, height: 740 })
    await page.$eval(remote + ' [aria-label="SSH 别名"]', el => {
      el.value = 'dev-linux-a-ssh'
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
    assert.equal(await page.$$eval(remote + ' button', buttons => buttons.find(b => b.textContent === '确认本次同步').disabled), true)
    await remoteClick('重新预览')
    assert.deepEqual(await last('mcp.remotePreview'), { environmentId: 'host-docs', mode: 'once', sshAlias: 'dev-linux-a-ssh' })
    await remoteClick('确认本次同步')
    const once = await last('mcp.syncRemote')
    assert.equal(once.environmentId, 'host-docs')
    assert.equal(once.sshAlias, 'dev-linux-a-ssh')
    assert.ok(once.consentId)
    await page.waitForFunction(selector => document.querySelector(selector).textContent.includes('凭据已同步'), {}, remote)
    await expectText('当前为手动同步。打开开关可授权自动升级。')
    await switchPixels(page, remoteAuto, false)
    await page.click(remoteAuto)
    await expectText('授权随插件自动升级')
    await switchPixels(page, remoteAuto, false)
    await remoteClick('开启自动升级并同步')
    const auto = await last('mcp.setRemoteAuto')
    assert.equal(auto.enabled, true)
    assert.notEqual(auto.consentId, once.consentId)
    await switchPixels(page, remoteAuto, true)
    await click('返回设置')
    await page.evaluate(async () => {
      app.store.mcp.resetAccount()
      await app.store.mcp.load()
    })
    await click('Agent 与内置 MCP')
    await switchPixels(page, remoteAuto, true)
    assert.equal(await settingsFit(), true)
    await page.click(remoteAuto)
    await expectText('远端凭据尚未清除')
    assert.equal(await page.$(remoteAuto), null)
    await click('返回设置')
    assert.equal(await page.$eval(agentEntry, el => el.textContent), '远端待清理')
    await click('Agent 与内置 MCP')
    await expectText('清除账号会保留已安装的 MCP 与注册')
    await remoteClick('重试清除账号')
    assert.deepEqual(await last('mcp.retryRemoteClear'), { environmentId: 'host-docs' })
    assert.equal(await page.evaluate(() => calls.some(call => call.name === 'mcp.removeRemote')), false)
    assert.equal(await page.evaluate(() => app.store.mcp.remotes.find(target => target.environmentId === 'host-docs').installedVersion), '0.4.1')
    await switchPixels(page, remoteAuto, false)
    await remoteClick('移除远端安装')
    assert.equal(await page.evaluate(() => calls.some(call => call.name === 'mcp.removeRemote')), false)
    await click('确认移除', '[role=dialog] button')
    await remoteClick('重试卸载')
    await page.waitForFunction(() => calls.filter(call => call.name === 'mcp.retryRemoteClear').length === 2)
    await click('查看 Bot 状态（2）', '.mcp-bots summary')
    assert.equal(await page.$('[aria-label="为 Triage 开启 MCP"]'), null)
    await box('为 Index 开启 MCP')
    assert.deepEqual(await last('mcp.toggleBot'), { environmentId: 'local', botName: 'Index', enabled: true })
    assert.equal(await settingsFit(), true)
    await click('返回设置')
    await click('Orca CLI 与身份终端')
    await page.waitForSelector('#settings-workspace')
    assert.equal(await settingsFit(), true)
    assert.equal(await page.$eval('.settings-facts dd', el => el.getBoundingClientRect().height > 20), true)
    await click('测试')
    await expectText('orca status 正常')
    await click('orca status 正常', '.settings-detail summary')
    assert.equal(await settingsFit(), true)
    if (theme === 'light') await capture('settings-advanced')
    await page.$eval('#settings-orca-bin', el => { el.value = '/example/tools/orca/bin/orca'; el.dispatchEvent(new Event('input', { bubbles: true })) })
    await click('保存路径')
    assert.deepEqual(await last('orca.saveSettings'), { bin: '/example/tools/orca/bin/orca' })
    await expectText('/example/tools/orca/bin/orca')
    await page.select('#settings-workspace', 'id:folder:secondary')
    assert.deepEqual(await last('orca.saveSettings'), { workspace: 'id:folder:secondary' })
    await click('返回设置')
    await expectText('可用 · 第二工作区')
    await page.evaluate(() => addReview())
    await page.waitForFunction(() => document.querySelector('.review-link .directory-count')?.textContent === '1')
    await click('待审批', '.review-link strong')
    await expectText('接入文档')
    await click('返回设置')
    await box('群里 @我的 Bot 自动触发')
    assert.equal((await last('rooms.setBotSettings')).autoTrigger, false)
    await box('向发卡人显示处理状态')
    assert.deepEqual(await last('card.setStatusSettings'), { details: false })
    await box('系统通知')
    assert.deepEqual(await last('orca.saveSettings'), { notifications: false })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), theme === 'dark' ? 'rgb(23, 24, 28)' : 'rgb(255, 255, 255)')
    await tab(2)
    await click('Index', '.directory-entry strong')
    await click('带它发卡片')
    await input('标题', '整理文档')
    await input('正文', '请回传目录')
    await click('发送卡片')
    await expectText('线程主卡')
    const botCard = await last('rooms.create')
    assert.equal(botCard.roomType, 'thread')
    assert.deepEqual(botCard.usernames, [])
    assert.deepEqual(botCard.bots.map(b => b.botName), ['Index'])
    await tab(2)
    await click('Triage', '.directory-entry strong')
    await click('带它建群')
    await input('群名称', '交接组')
    await box('chen')
    await click('创建群聊')
    await expectText('交接组')
    const botGroup = await last('rooms.create')
    assert.equal(botGroup.roomType, 'group')
    assert.deepEqual(botGroup.usernames, ['chen'])
    assert.deepEqual(botGroup.bots.map(b => b.botName), ['Triage'])
    await tab(2)
    await click('chen', '.directory-entry strong')
    await page.evaluate(() => addIncomingCard())
    await expectText('待我处理')
    await click('回复/贴结果')
    assert.equal(await page.$eval('[aria-label=标题]', el => el.value), 'Re: 复核变更')
    await input('正文', '字段已复核')
    await click('发送给 chen', '.sticky-actions button')
    await expectText('字段已复核')
    assert.deepEqual((await last('card.send')).card.tags, ['re:dm-source'])
    assert.equal(await page.evaluate(() => calls.some(c => c.name === 'card.markHandled')), false)
    await page.evaluate(() => deliverReply())
    assert.deepEqual(await last('card.markHandled'), { id: 'dm-source', handled: true })
    await expectText('撤销已处理')
    assert.equal(await page.$('article .pending'), null)
    await click('返回')
    await click('验收讨论', '.peer-name')
    await page.evaluate(() => appendRoomText(24))
    await page.waitForFunction(() => document.querySelectorAll('.room-log [data-message]').length >= 24)
    const roomAnchor = () => page.$eval('.room-log', log => {
      const top = log.getBoundingClientRect().top
      const first = [...log.querySelectorAll('[data-message]')].find(node => node.getBoundingClientRect().bottom > top)
      return [first.dataset.message, Math.round(first.getBoundingClientRect().top - top)]
    })
    await page.$eval('.room-log', log => { log.scrollTop = 110 })
    const oldAnchor = await roomAnchor()
    const longUrl = 'https://podpost.example.com/' + 'documentation/'.repeat(16)
    await page.evaluate(url => appendRoomText(1, url), longUrl)
    await page.waitForSelector('.room-text [data-url]')
    assert.deepEqual(await roomAnchor(), oldAnchor)
    assert.equal(await page.$eval('.room-text [data-url]', el => el.dataset.url), longUrl)
    assert.equal(await fits(), true)
    await page.$eval('.room-log', log => { log.scrollTop = log.scrollHeight })
    await page.evaluate(() => appendRoomText(1))
    await page.waitForFunction(() => {
      const log = document.querySelector('.room-log')
      return log.scrollHeight - log.scrollTop - log.clientHeight <= 1
    })
    const exactUrl = 'https://podpost.example.com/guide?q=1'
    await page.evaluate(url => appendRoomText(1, '（' + url + '）'), exactUrl)
    const exactLink = '.room-text a[data-url="' + exactUrl + '"]'
    await page.waitForSelector(exactLink)
    const link = await page.$(exactLink)
    await link.click()
    assert.deepEqual(await page.evaluate(() => hostCalls.at(-1)), { name: 'shell.openExternal', input: { url: exactUrl } })
    await page.click(exactLink + ' + .copy-room-url')
    await page.waitForFunction(url => window.copiedConfig === url, {}, exactUrl)
    await click('返回')
    await assertColdCardSearch()
    await page.evaluate(() => { showKbFixture(); tokenAvailability(false) })
    await tab(3)
    await page.waitForSelector('.credential-banner small')
    await click('刷新')
    await expectText('项目文档')
    assert.equal(await fits(), true)
    await click('重新读取', '.credential-banner button')
    await last('session.reloadToken')
    assert.equal(await page.$eval('.credential-banner button', el => el.disabled && el.textContent === '读取中…'), true)
    await page.evaluate(() => finishTokenRead(true))
    await page.waitForSelector('.credential-banner', { hidden: true })
    await click('项目文档', '.bank-name')
    await expectText('全部文档')
    assert.equal(await page.evaluate(() => document.querySelector('main').textContent.includes('list_memories')), false)
    const kbSearch = '[aria-label=库内搜索]'
    await page.type(kbSearch, '文档')
    await page.$eval(kbSearch, el => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true }))
    })
    assert.equal(await page.evaluate(() => calls.some(call => call.name === 'kb.search')), false)
    await page.focus(kbSearch)
    await page.keyboard.press('Enter')
    assert.equal((await last('kb.search')).query, '文档')
    await expectText('独立召回片段')
    assert.equal(await page.$eval('.doc-title', el => el.parentElement.tagName), 'BUTTON')
    assert.equal(await page.$$eval('.doc-title', items => items.find(el => el.textContent === '独立召回片段').parentElement.tagName), 'DIV')
    await click('知识库全文验收', '.doc-title')
    assert.equal(await page.$$eval('.composer button', buttons => buttons.find(b => b.textContent === '全文加载中…').disabled), true)
    await capture('after-kb-loading')
    await click('返回')
    await page.evaluate(() => finishKbDoc())
    await page.waitForSelector(kbSearch)
    await click('知识库全文验收', '.doc-title')
    await page.waitForFunction(() => calls.filter(call => call.name === 'kb.get').length === 2)
    await page.evaluate(() => finishKbDoc())
    await click('文档交接给 Agent')
    await expectText('阅读知识库文档')
    assert.equal(await page.$eval('[aria-label="完成后把结果发给同事"]', el => el.checked), false)
    assert.equal(await page.$('[aria-label=收件同事]'), null)
    await click('本机工作区', '.tree-ws .tree-name')
    await expectText('Antigravity')
    await box('完成后把结果发给同事')
    assert.equal(await page.$eval('.sticky-actions button.primary', el => el.disabled), true)
    await page.select('[aria-label=收件同事]', 'chen')
    await capture('after-kb-handoff')
    await click('交给 Agent', '.sticky-actions button')
    const kbSent = await last('orca.startWorker')
    assert.equal(kbSent.threadId, 'kb:["project:docs","qa-details"]')
    assert.equal(kbSent.replyToPeer, 'chen')
    assert.deepEqual(kbSent.kbSource, { bankId: 'project:docs', bankName: '项目文档', docId: 'qa-details', docTitle: '知识库全文验收' })
    assert.ok(kbSent.card.content.length > 8000)
    assert.equal(kbSent.card.content, await page.evaluate(() => kbFullContent))
    assert.equal(kbSent.cardId, undefined)
    await page.waitForSelector('.composer [aria-label="选择同事"]')
    const kbCalls = await page.evaluate(() => calls.filter(call => call.name.startsWith('kb.')).length)
    await tab(4)
    await click('Hindsight 知识库（可选）')
    await click('断开连接')
    await last('hindsight.disconnect')
    await page.waitForSelector('nav [role=tab]:first-child[aria-selected=true]')
    assert.deepEqual(await mainTabs(), ['消息', '通讯录', '设置'])
    assert.equal(await page.evaluate(() => calls.filter(call => call.name.startsWith('kb.')).length), kbCalls)
    assert.deepEqual(await page.evaluate(() => [app.store.s.kbDoc, app.store.s.kbBank, app.store.s.kbQuery, app.store.s.kbBanks]), [null, null, '', []])
    await tab(3)
    await page.evaluate(() => connectionDiagnostics())
    await expectText('内置 MCP 同步失败')
    await expectText('旧版令牌仍以明文保存')
    await expectText('1 条消息尚未落库')
    assert.equal(await settingsFit(), true)
    await click('到消息页')
    await page.waitForSelector('nav [role=tab]:first-child[aria-selected=true]')

    // Exercise a complete narrow conversation with several human and Bot senders.
    if (width === 320) {
      await page.waitForSelector('.toast', { hidden: true, timeout: 6000 })
      await page.setViewport({ width, height: 1220, deviceScaleFactor: 2 })
    }
    await page.evaluate(() => showChatDesign())
    await click('研发协作群', '.peer-name')
    await expectText('上线前复核')
    const designRow = id => '[data-msg-id="design-' + id + '"]'
    const designLogo = (id, agent) => page.$eval(designRow(id) + ' .bot-avatar' + (agent ? '[data-agent=' + agent + ']' : '') + ' svg',
      el => el.querySelector('path, circle, rect') !== null && el.closest('.bot-avatar').getBoundingClientRect().width === 26)
    for (const [id, agent] of [['codex', 'codex'], ['agy', 'antigravity'], ['claude', 'claude'], ['kimi', 'kimi'], ['legacy', null]]) {
      assert.equal(await designLogo(id, agent), true)
    }
    assert.equal(await page.$eval(designRow('codex') + ' .msg-meta', el => el.textContent), '代码审阅Botbob')
    assert.equal(await page.$eval(designRow('opener') + ' .avatar', el => el.offsetWidth), 26)
    assert.equal(await page.$eval(designRow('link'), el => !el.querySelector('.avatar,.msg-meta') && el.classList.contains('msg-continuation')), true)
    assert.equal(await page.evaluate(() => {
      const left = id => document.querySelector('[data-msg-id="design-' + id + '"] .bubble').getBoundingClientRect().left
      return left('opener') === left('link') && left('own') > left('opener')
    }), true)
    assert.equal(await page.$eval(designRow('own'), el => el.classList.contains('mine') && !el.querySelector('.avatar')), true)
    const contrast = await page.$eval(designRow('own') + ' .bubble', el => {
      const luma = value => value.match(/[0-9.]+/g).slice(0, 3).reduce((sum, n, i) => {
        const v = Number(n) / 255
        return sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
      }, 0)
      const style = getComputedStyle(el)
      return (luma(style.color) + 0.05) / (luma(style.backgroundColor) + 0.05)
    })
    assert.ok(contrast >= 4.5)
    assert.equal(await page.$$('.room-log .message-time').then(rows => rows.length), 2)
    assert.equal(await page.$eval(designRow('codex') + ' .bubble .quote-preview', el => el.textContent.includes('接口变更')), true)
    assert.equal(await page.$eval(designRow('own') + ' .message-mention', el => el.textContent), '@流程检查')
    assert.equal(await page.$eval(designRow('card') + ' .card .message-mention', el => el.textContent), '@chen')
    assert.equal(await page.$eval(designRow('link') + ' a', el => el.dataset.url), 'https://podpost.example.com/guide_(v2)')
    await capture('after-room', chatScreenshots)
    await input('群消息', '@流程')
    await page.waitForSelector('.mention-option[aria-selected=true] .bot-avatar[data-agent=antigravity]')
    await capture('after-mentions', chatScreenshots)
    await page.keyboard.press('Escape')
    await click('成员')
    assert.deepEqual(await page.$$eval('.member-row .bot-avatar', marks => marks.map(mark => mark.dataset.agent)),
      ['codex', 'antigravity', 'claude', 'kimi'])
    assert.equal(await page.$$('.member-row > .avatar').then(rows => rows.length), 5)
    await capture('after-members', chatScreenshots)
    await click('返回')
    await click('返回')
    await click('bob', '.peer-name')
    await expectText('文档更新记录')
    assert.equal(await page.$eval(designRow('dm-2'), el => el.classList.contains('msg-continuation')), true)
    assert.equal(await page.$eval(designRow('dm-4') + ' .card .quote-preview', el => el.textContent), '好，等你一起过一遍。')
    if (width === 320) await page.setViewport({ width, height: 740, deviceScaleFactor: 2 })
    await capture('after-dm', chatScreenshots)
    if (width === 320) await page.setViewport({ width, height: 740 })

    await tab(3)
    await click('更新凭据')
    await click('退出账号')
    assert.equal(await page.evaluate(() => calls.some(call => call.name === 'session.logout')), false)
    await click('确认退出账号')
    await last('session.logout')
    await expectText('请登录以连接服务器')
    assert.deepEqual(await page.evaluate(() => [app.store.s.kbDoc, app.store.s.kbBank, app.store.s.kbQuery]), [null, null, ''])
    assert.equal(await page.$eval('.credentials-form #settings-password', el => el.value), '')
    assert.equal(await settingsFit(), true)
    assert.deepEqual(errors, [])
  } catch (error) {
    console.error(theme, error, await page.evaluate(() => document.querySelector('main')?.innerText))
    throw error
  } finally { await page.close() }
})

async function localizedFlow({ width, theme, locale, directory }) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage(), errors = []
  page.on('pageerror', error => errors.push(String(error)))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  page.setDefaultTimeout(7000)
  const en = locale === 'en'
  const compact = !!directory
  const label = (zh, english) => en ? english : zh
  const click = (text, selector) => clickVisible(page, text, selector)
  const tab = value => page.click('nav [data-focus-key="tab:' + value + '"]')
  const check = async (name, required = []) => {
    assert.equal(await panelFits(page), true, name)
    if (en) {
      const chinese = await page.evaluate(() => {
        const elements = [...document.querySelectorAll('.desk *:not(option)')].filter(el =>
          el.getClientRects().length && el.closest('select') === null && getComputedStyle(el).visibility === 'visible')
        return elements.flatMap(el => [
          ...[...el.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent.trim()),
          ...['aria-label', 'title', 'placeholder'].map(name => el.getAttribute(name) || '')
        ]).filter(text => /\p{Script=Han}/u.test(text))
      })
      assert.deepEqual(chinese, [], name)
    }
    if (directory && name.endsWith('.png')) {
      await page.mouse.move(1, 1)
      await page.evaluate(() => document.activeElement?.blur())
      const clipped = await page.evaluate(selectors => {
        return selectors.flatMap(selector => {
          const nodes = [...document.querySelectorAll(selector)]
          if (!nodes.length) return [selector + ' not rendered']
          return nodes.flatMap(node => {
            const rect = node.getBoundingClientRect()
            const scroll = node.parentElement.closest('.scroll, .chat-log')?.getBoundingClientRect()
            const top = Math.max(0, scroll?.top ?? 0), bottom = Math.min(innerHeight, scroll?.bottom ?? innerHeight)
            return rect.height > 0 && rect.top >= top - 1 && rect.bottom <= bottom + 1
              ? [] : [selector + ' at ' + Math.round(rect.top) + '–' + Math.round(rect.bottom) + ' within ' + top + '–' + bottom]
          })
        })
      }, required)
      assert.deepEqual(clipped, [], name)
      assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]), [320, 600, 2], name)
      const png = Buffer.from(await page.screenshot({ path: join(directory, name), fullPage: false }))
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [640, 1200], name)
      const chunks = new Set()
      let offset = 8
      while (offset < png.length) {
        chunks.add(png.toString('ascii', offset + 4, offset + 8))
        offset += png.readUInt32BE(offset) + 12
      }
      assert.equal(offset, png.length, name)
      assert.deepEqual(chunks, new Set(['IHDR', 'IDAT', 'IEND']), name)
    }
  }
  const chat = name => click(name, '.peer-name')
  try {
    await page.setViewport({ width, height: compact ? 600 : 740, deviceScaleFactor: compact ? 2 : 1 })
    await page.goto(pathToFileURL(resolve('README.md')).href)
    await page.setContent('<!doctype html><body></body>')
    await page.evaluate(installBridge, theme, catalogs, true, locale, compact)
    await page.addScriptTag({ content: bundle })

    await page.waitForSelector('.welcome-card')
    assert.equal(await page.$eval('.welcome-card h2', el => el.textContent),
      label('连接 Podpost 服务', 'Connect to Podpost Server'))
    await page.type('#settings-server', 'https://podpost.example.com')
    await click(label('测试连接', 'Test Connection'))
    await page.waitForSelector('.connection-result')
    await click(label('邀请码注册', 'Register with Invite'))
    await page.type('#settings-name', 'alice')
    await check(theme === 'light' ? '01-onboarding-lite.png' : 'Onboarding', ['.top', '.welcome-card'])
    await page.type('#settings-password', 'fixture-password')
    await page.type('#settings-invite', 'team-invite')
    await click(label('注册并登录', 'Register and Sign In'))
    await page.waitForSelector('[data-name="' + label('核心工程组', 'Core Engineering') + '"]')
    await page.evaluate(() => showChatDesign())
    const group = label('研发协作群', 'Release Pipeline')
    await page.waitForSelector('[data-name="' + group + '"]')
    await page.waitForSelector('.toast', { hidden: true })
    const tabs = () => page.$$eval('[role=tab] > span:first-child', nodes => nodes.map(node => node.textContent))
    assert.deepEqual(await tabs(), label(['消息', '通讯录', '设置'], ['Messages', 'Contacts', 'Settings']))
    if (compact) assert.equal(await page.$$('.conversation').then(rows => rows.length), 4)
    await check('02-messages-' + theme + '.png', ['.inbox-top', '.conversation'])
    if (compact) {
      const dismiss = await page.$('.alert .icon-btn')
      if (dismiss) await dismiss.click()
    }

    await chat(group)
    await page.waitForSelector('[data-msg-id="design-card"] ' + (compact ? '.card' : '.pending-card'))
    assert.equal(await page.$$('.room-log .bot-avatar').then(marks => marks.length), compact ? 1 : 4)
    await check('03-group-chat-' + theme + '.png', ['.room-log .message-time', '.room-log [data-msg-id]', '.message-mention', '.room-composer'])
    await click(label('成员', 'Members'))
    await page.waitForSelector('.member-drawer')
    assert.equal(await page.$$('.member-row .bot-avatar').then(marks => marks.length), compact ? 2 : 4)
    if (compact) assert.equal(await page.$$('.member-row input[type="checkbox"]').then(inputs => inputs.length), 2)
    await check(theme === 'light' ? '04-group-members-light.png' : 'Members', ['.member-row', '.member-drawer .room-fields > button'])
    await click(label('返回', 'Back'))
    await click(label('返回', 'Back'))
    await chat('bob')
    await page.waitForSelector('[data-msg-id="design-dm-4"] .card')
    assert.equal(await page.$('.menu-pill[aria-label^="' + label('共同线程', 'Shared Threads') + '"]') !== null, true)
    if (compact) await page.waitForFunction(() => document.querySelector('.attachment-file')?.textContent.includes('api-examples.md'))
    await check(theme === 'light' ? '05-dm-chat-light.png' : 'DM',
      ['.thread-top', '.chat-log .message-time', '.chat-log [data-msg-id]', '.attachment-file', '.composer'])
    await tab('contacts')
    await page.waitForSelector('.directory')
    await check('Contacts')

    await tab('settings')
    if (!directory) {
      await page.select('.locale-select', en ? 'zh' : 'en')
      await page.waitForFunction(locale => document.documentElement.lang === locale, {}, en ? 'zh-CN' : 'en')
      assert.equal(await page.evaluate(() => localStorage.getItem('podpost:locale')), en ? 'zh' : 'en')
      assert.deepEqual(await tabs(), label(['Messages', 'Contacts', 'Settings'], ['消息', '通讯录', '设置']))
      await page.select('.locale-select', locale)
    }
    await check('Settings')
    await click(label('Hindsight 知识库（可选）', 'Hindsight Knowledge (Optional)'))
    await page.type('#hindsight-url', 'http://localhost:8888')
    await page.evaluate(() => showKbFixture())
    await click(label('保存并连接', 'Save & Connect'))
    await page.waitForSelector('nav [data-focus-key="tab:kb"]')
    assert.deepEqual(await tabs(), label(['消息', '通讯录', '知识库', '设置'], ['Messages', 'Contacts', 'Knowledge', 'Settings']))
    await check('Hindsight settings')
    await click(label('Agent 与内置 MCP', 'Local & Paired Remote MCP'))
    await page.waitForSelector(compact ? '.mcp-local input[role=switch]' : '.mcp-local .mcp-tool-count')
    if (compact) assert.equal(await page.$eval('.mcp-local input[role=switch]', node => node.checked), false)
    if (compact) {
      assert.equal(await page.$$('.mcp-local .mcp-entry .agent-icon').then(icons => icons.length), 5)
      await page.$eval('.mcp-remotes', card => card.scrollIntoView({ block: 'nearest' }))
    }
    await check('06-settings-mcp-' + theme + '.png', ['.mcp-local', '.mcp-remotes'])
    if (!directory) {
      const remote = '[data-mcp-remote=host-docs]'
      const remoteSwitch = remote + ' input[role="switch"][aria-label="' + label('随插件自动升级', 'Auto-upgrade with Plugin') + '"]'
      await click(label('手动同步一次', 'Sync Once'), remote + ' button')
      await page.waitForSelector(remote + ' .mcp-authorization .settings-facts')
      await check('Remote authorization')
      await click(label('确认本次同步', 'Confirm One-time Sync'), remote + ' button')
      await switchPixels(page, remoteSwitch, false)
      await page.click(remoteSwitch)
      await click(label('开启自动升级并同步', 'Enable Auto-upgrade & Sync'), remote + ' button')
      await switchPixels(page, remoteSwitch, true)
      await check('Remote auto-upgrade enabled')
    }

    await tab('kb')
    await click(label('项目文档', 'Engineering Architecture'), '.bank-name')
    await page.waitForSelector('.doc-title')
    assert.equal(await page.$$('.doc-title').then(docs => docs.length), compact ? 3 : 5)
    await check(theme === 'light' ? '07-kb-hindsight-light.png' : 'Knowledge', ['.doc', '.pager'])
    assert.deepEqual(errors, [])
  } finally { await context.close() }
}

for (const width of widths) for (const theme of ['light', 'dark']) {
  test(width + 'px ' + theme + ' · English panel interactions', () => localizedFlow({ width, theme, locale: 'en' }))
}

if (publicScreenshots) for (const locale of ['zh', 'en']) for (const theme of ['light', 'dark']) {
  test('public screenshots · ' + locale + ' · ' + theme, async () => {
    const directory = join(publicScreenshots, locale)
    await mkdir(directory, { recursive: true })
    await localizedFlow({ width: 320, theme, locale, directory })
  })
}
