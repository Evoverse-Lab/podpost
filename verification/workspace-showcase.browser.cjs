// NODE_PATH can point to an external install of esbuild and puppeteer-core.
// PODPOST_WORKSPACE_SCREENSHOTS=docs/screenshots node verification/workspace-showcase.browser.cjs
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { before, after, test } = require('node:test')
const { mkdir } = require('node:fs/promises')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const { pathToFileURL } = require('node:url')
const { build, stop } = require('esbuild')
const puppeteer = require('puppeteer-core')

const root = resolve(__dirname, '..')
const output = process.env.PODPOST_WORKSPACE_SCREENSHOTS || join(tmpdir(), 'podpost-workspace-showcase')
const viewport = { width: 1280, height: 760, deviceScaleFactor: 2 }
const trace = {
  line: '10:42:01 trace=reconnect-example auth=refresh:start stream=events\n',
  size: 1468006
}
trace.hash = createHash('sha256').update(trace.line.repeat(Math.ceil(trace.size / trace.line.length)).slice(0, trace.size)).digest('hex')
let browser, bundle

before(async () => {
  try {
    bundle = (await build({
      stdin: { resolveDir: root, contents: `
        import { App } from './src/panel/app'
        import { agentIcon } from './src/panel/agent-icon'
        for (const item of parent.document.querySelectorAll('[data-brand]')) {
          const mark = agentIcon(item.dataset.brand)
          item.prepend(mark)
        }
        window.orca = { ...window.demoFrame, on: () => ({ dispose() {} }) }
        void new App(window.orca).start()
      ` },
      bundle: true, write: false
    })).outputFiles[0].text
  } finally { await stop() }
  browser = await puppeteer.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' })
})

after(async () => { await browser?.close() })

const icons = {
  folder: '<path d="M3 6h6l2 2h10v11H3z"/>',
  branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="6" r="2"/><path d="M6 7v10m0-4h6a6 6 0 0 0 6-5"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/>',
  card: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M7 10h10m-10 4h7"/>',
  group: '<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2m1-15a3 3 0 0 1 0 6m2 3a4 4 0 0 1 3 4v2"/>',
  check: '<path d="m5 12 4 4 10-10"/>',
  link: '<path d="M10 13a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-2 2m3 5a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l2-2"/>',
  file: '<path d="M6 3h8l4 4v14H6zm8 0v5h4M9 12h6m-6 4h6"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>'
}
const icon = (name) => `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`
const escape = (text) => text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])

const styles = `
:root {
  color-scheme: light;
  --window:#f4f6f8; --rail:#f7f8fa; --paper:#fff; --surface:#f8fafb;
  --ink:#222b36; --quiet:#55616f; --line:#dfe5e9;
  --accent:#15506b; --select:#eaf3f7; --green:#126345; --green-bg:#e9f5ee;
  --red:#9d3741; --red-bg:#fff0f0; --code:#f6f8fa;
  --sans:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
  --mono:"SFMono-Regular",Menlo,Consolas,monospace;
}
[data-theme=dark] {
  color-scheme:dark;
  --window:#1b2028; --rail:#20252e; --paper:#242a34; --surface:#2a323e;
  --ink:#ecf0f4; --quiet:#b2bfcb; --line:#3b4653;
  --accent:#a5dbe9; --select:#2c404e; --green:#9adbb8; --green-bg:#263f37;
  --red:#f5a9b0; --red-bg:#462f38; --code:#202731;
}
* { box-sizing:border-box }
html,body { margin:0; width:100%; height:100% }
body {
  display:grid; grid-template-rows:46px minmax(0,1fr);
  background:var(--window); color:var(--ink); font:14px/1.44 var(--sans);
  -webkit-font-smoothing:antialiased
}
h1,h2,p { margin:0 }
svg { flex:none; display:block }
code,pre,.branch { font-family:var(--mono) }
.titlebar {
  border-bottom:1px solid var(--line); display:grid; grid-template-columns:220px 1fr 340px;
  align-items:center
}
.traffic { display:flex; gap:8px; padding:0 17px }
.traffic i { width:12px; height:12px; border-radius:50%; border:1px solid #0002 }
.traffic i:nth-child(1) { background:#ff6058 }
.traffic i:nth-child(2) { background:#ffbd30 }
.traffic i:nth-child(3) { background:#2ac941 }
.window-title { justify-self:center; font-size:13px; font-weight:650 }
.title-tools { justify-self:end; padding-right:16px; display:flex; align-items:center; gap:8px; color:var(--quiet); font-size:12px }
.columns { display:grid; grid-template-columns:220px minmax(0,1fr) 340px; height:100%; min-height:0 }
.rail { min-width:0; padding:20px 11px 15px; background:var(--rail); border-right:1px solid var(--line); display:flex; flex-direction:column }
.rail-heading { margin:0 6px 22px; color:var(--ink); font-size:16px; font-weight:700; letter-spacing:-.18px }
.nav-group { margin-bottom:21px }
.nav-group h2 { margin:0 7px 7px; font-size:12px; font-weight:650; color:var(--quiet) }
.nav-row { display:flex; align-items:center; gap:8px; padding:7px 8px; border-radius:7px; min-height:34px; min-width:0 }
.nav-row > svg { color:var(--quiet) }
.nav-row.sub { padding-left:24px }
.nav-row.active { background:var(--select); color:var(--accent); font-weight:650 }
.nav-row.branch { font-size:12px }
.nav-row .right { margin-left:auto }
.rail-bottom { margin-top:auto; display:flex; gap:8px; align-items:center; padding:11px 7px 0; border-top:1px solid var(--line); color:var(--quiet); font-size:12px }
.dot { width:7px; height:7px; flex:none; border-radius:50%; background:#35ae78 }
.main { background:var(--paper); display:flex; flex-direction:column; min-width:0 }
.main-head { display:flex; justify-content:space-between; align-items:center; gap:10px; padding:0 21px; height:57px; border-bottom:1px solid var(--line); flex:none }
.main-agent,.breadcrumb,.session-row { display:flex; align-items:center; gap:9px }
.main-agent { font-weight:680; font-size:15px }
.breadcrumb { font-size:12px; color:var(--quiet) }
.breadcrumb b { font-weight:600; color:var(--ink) }
.separator { color:var(--quiet) }
.transcript { width:100%; min-width:0; padding:20px 26px 14px; display:grid; align-content:start; gap:15px; flex:1 }
.transcript[data-stage="waiting"] .task-stack,
.transcript:not([data-stage="done"]) [data-step="reply"] { visibility:hidden }
.context { border:1px solid var(--line); background:var(--surface); border-radius:9px; padding:12px 13px }
.context-head { display:flex; gap:8px; align-items:center; color:var(--accent); font-weight:670 }
.context h1 { margin:6px 0 4px 25px; font-size:17px; font-weight:680; letter-spacing:-.2px }
.context .reference { margin-left:25px; display:flex; flex-wrap:wrap; align-items:center; gap:8px; color:var(--quiet); font-size:12px }
.reference code { white-space:nowrap }
.session-row { margin-bottom:5px; font-weight:670; font-size:14px }
.session-row small { margin-left:auto; font-size:12px; font-weight:500; color:var(--quiet) }
.turn > p { padding-left:27px; color:var(--ink); font-size:14px }
.task-stack { margin-left:27px; min-width:0; display:grid; gap:7px }
details { min-width:0; border:1px solid var(--line); border-radius:8px; overflow:hidden; background:var(--surface) }
summary { position:relative; list-style:none; cursor:pointer; min-height:36px; display:flex; align-items:center; gap:9px; padding:6px 10px; font-size:13px }
summary::-webkit-details-marker { display:none }
summary::before { content:""; width:6px; height:6px; border:solid var(--quiet); border-width:0 1.5px 1.5px 0; transform:rotate(-45deg); margin:0 3px 0 1px }
details[open] summary::before { transform:rotate(45deg) translateY(-2px) }
summary > .tag { margin-left:auto }
summary code { color:var(--ink); font-size:12px }
.label { color:var(--quiet) }
.tag { color:var(--green); background:var(--green-bg); font-size:12px; font-weight:650; padding:2px 8px; border-radius:999px; white-space:nowrap }
.diff,.checks,.receipt { border-top:1px solid var(--line) }
.diff { margin:0; background:var(--code); padding:5px 0; font-size:12px; line-height:20px }
.diff span { display:block; padding:0 12px }
.diff .add { color:var(--green); background:var(--green-bg) }
.diff .remove { color:var(--red); background:var(--red-bg) }
.checks { display:grid; gap:8px; padding:10px 12px }
.check { display:flex; align-items:center; gap:8px }
.check svg,.receipt svg { color:var(--green) }
.check code { font-size:13px }
.check .detail { color:var(--quiet); margin-left:auto; font-size:12px }
.receipt { display:flex; gap:9px; align-items:center; padding:10px 11px; color:var(--green); font-size:13px; background:var(--green-bg) }
.receipt .recipient { margin-left:auto; color:var(--quiet); white-space:nowrap }
.bottom { padding:9px 21px; border-top:1px solid var(--line); color:var(--quiet); display:flex; justify-content:space-between; align-items:center; font-size:12px }
.bottom .branch { display:flex; gap:6px; align-items:center; font-size:11px }
.bottom .connection { display:flex; align-items:center; gap:6px }
.agent-icon { display:inline-flex; flex:none; color:var(--agent-color); width:18px; height:18px; align-items:center; justify-content:center }
.agent-icon svg { width:17px; height:17px }
.main-agent .agent-icon,.session-row .agent-icon { border-radius:6px; width:24px; height:24px; background:color-mix(in srgb,var(--agent-color) 11%,var(--paper)) }
#podpost { display:block; height:100%; width:100%; min-width:0; border:0; border-left:1px solid var(--line); background:var(--paper) }
`

function sceneText(locale, scenario) {
  const text = (en, zh) => locale === 'en' ? en : zh
  const common = {
    cardId: 'c8a2', group: text('Release Pipeline', '发布流水线'),
    handoff: scenario === 'handoff', locale,
    contextTag: text('Card #c8a2 · from alice', '卡片 #c8a2 · 来自 alice'),
    cardTitle: text('Fix JWT refresh race on SSE reconnect', '排查 SSE 重连时的 JWT 刷新竞态'),
    resultTitle: text('Fixed with a shared refresh', '用共享刷新修复竞态'),
    resultText: text('42/42 tests passed · `e42cf7a`', '42/42 项测试通过 · `e42cf7a`'),
    roomIntro: text('The v0.4.0 release candidate is ready.', 'v0.4.0 候选包已就绪。'),
    botRequest: text('@Build Bot Check the v0.4.0 package, tests and bundled MCP before we publish.',
      '@Build Bot 发布前请核查 v0.4.0 的安装包、单测和内置 MCP。'),
    botResult: text('v0.4.0 release checks passed', 'v0.4.0 发布检查通过'),
    botDetails: text('✓ Plugin manifest valid\n✓ TypeScript: 0 diagnostics\n✓ Unit tests: 400/400 passed\n✓ Release ZIP verified (11 MCP tools)',
      '✓ 插件清单有效\n✓ TypeScript：0 条诊断\n✓ 单测：400/400 通过\n✓ 发布 ZIP 已校验（内置 11 个 MCP 工具）'),
    botAck: text('Thanks. The release is ready to publish.', '收到，可以发布了。'),
    text
  }
  return common
}

const panelThemes = {
  light: { background:'#fff', foreground:'#212a34', card:'#fff', 'card-foreground':'#212a34', popover:'#fff',
    'popover-foreground':'#212a34', accent:'#f1f5f7', 'accent-foreground':'#212a34', border:'#dfe5e9', input:'#c8d1d9', 'muted-foreground':'#586675' },
  dark: { background:'#222832', foreground:'#ecf0f4', card:'#28313c', 'card-foreground':'#ecf0f4', popover:'#2a333f',
    'popover-foreground':'#ecf0f4', accent:'#303b48', 'accent-foreground':'#eef2f6', border:'#3b4653', input:'#535f6c', 'muted-foreground':'#b2bfcb' }
}

function workspaceHtml(scene, theme) {
  const { text, handoff } = scene
  const agent = handoff ? 'Codex' : 'Build Bot'
  const brand = handoff ? 'codex' : 'antigravity'
  const project = handoff ? 'api-gateway' : 'edge-worker'
  const branch = handoff ? 'fix/jwt-refresh' : 'release/v0.4.0'
  const peer = handoff ? 'alice' : scene.group
  const badge = label => `<span class="tag">${escape(label)}</span>`
  const navRow = ({ label, glyph, mark, style = '', active = false }) =>
    `<div class="nav-row ${style}${active ? ' active' : ''}" ${mark ? `data-brand="${mark}"` : ''}>
      ${glyph ? icon(glyph) : ''}<span>${escape(label)}</span>${active ? '<i class="dot right"></i>' : ''}</div>`
  const context = handoff ? text('Handoff from Podpost', '来自 Podpost 的交接') : text('Triggered by @Build Bot', '@Build Bot 自动触发')
  const task = handoff ? scene.cardTitle : text('Verify the v0.4.0 release', '验证 v0.4.0 发布产物')
  const reference = handoff
    ? `<span>${escape(scene.contextTag)}</span><span>·</span>${icon('file')}<code>attachments/reconnect-trace.log</code>`
    : `<span>${escape(scene.group)} · bob</span><span>·</span><span>${text('CAS lease acquired', '已取得 CAS 执行租约')}</span>`
  const row = (command, status) =>
    `<div class="check">${icon('check')}<code>${escape(command)}</code><span class="detail">${escape(status)}</span></div>`
  const diff = [
    ['unchanged', '  async function refreshSession() {'],
    ['remove', '-   return refreshToken();'],
    ['add', '+   pending ??= refreshToken().finally('],
    ['add', '+     () => { pending = undefined; });'],
    ['add', '+   return pending;'],
    ['unchanged', '  }']
  ].map(([kind, line]) => `<span class="${kind}">${escape(line)}</span>`).join('')
  const checks = handoff ? `
    <details data-step="change" open><summary><span class="label">${text('Edit', '修改')}</span><code>src/auth/refresh-lock.ts</code>${badge('+3 −1')}</summary>
      <pre class="diff">${diff}</pre></details>
    <details data-step="tests" open><summary><span class="label">${text('Run', '运行')}</span><code>npm test -- refresh-session</code>${badge(text('42/42 passed', '42/42 通过'))}</summary>
      <div class="checks">${row('refresh-session.test.ts', text('Concurrent SSE reconnect covered', '覆盖 SSE 并发重连'))}</div></details>` : `
    <details data-step="tests" open><summary><span class="label">${text('Run checks', '执行检查')}</span><code>edge-worker · v0.4.0</code>${badge(text('All passed', '全部通过'))}</summary>
      <div class="checks">
        ${row('orca plugin check .', text('Manifest valid', '插件清单有效'))}
        ${row('tsc --noEmit', text('0 diagnostics', '0 条诊断'))}
        ${row('orca plugin test .', text('400/400 tests passed', '400/400 项测试通过'))}
        ${row('node scripts/pack-release.mjs --verify', text('Release ZIP verified', '发布 ZIP 已校验'))}
      </div></details>
    <details data-step="change" open><summary><span class="label">${text('Worktrees', '工作树')}</span><code>release/v0.4.0</code>${badge(text('Ready', '就绪'))}</summary>
      <div class="checks">
        ${row('api-gateway', text('Integration tests passed', '集成测试通过'))}
        ${row('docs-site', text('Release notes verified', '发行说明已核对'))}
      </div></details>`
  const panelCss = Object.entries(panelThemes[theme]).map(([name, value]) => `--orca-${name}:${value}`).join(';')
  const panelPage = escape(`<!doctype html><html class="${theme}"><head><meta charset="utf-8"><style>:root{${panelCss}}</style></head><body></body></html>`)

  return `<!doctype html><html lang="${scene.locale === 'zh' ? 'zh-CN' : 'en'}" data-theme="${theme}"><meta charset="utf-8"><title>Orca · Podpost</title><style>${styles}</style>
    <body>
      <header class="titlebar">
        <div class="traffic" aria-hidden="true"><i></i><i></i><i></i></div>
        <div class="window-title">Orca <span class="separator">/</span> ${text('Release Engineering', '发布工程')}</div>
        <div class="title-tools">${icon('panel')}${text('Demo workspace', '演示工作区')}</div>
      </header>
      <div class="columns">
        <aside class="rail">
          <div class="rail-heading">${text('Workspaces', '工作区')}</div>
          <div class="nav-group">
            <h2>${text('Projects', '项目')}</h2>
            ${navRow({ label:'api-gateway', glyph:'folder', active:handoff })}
            ${navRow({ label:'edge-worker', glyph:'folder', active:!handoff })}
            ${navRow({ label:'docs-site', glyph:'folder' })}
          </div>
          <div class="nav-group">
            <h2>${text('Worktrees', '工作树')}</h2>
            ${navRow({ label:'main', glyph:'branch', style:'branch' })}
            ${navRow({ label:branch, glyph:'branch', style:'branch', active:true })}
          </div>
          <div class="nav-group">
            <h2>${text('Bots &amp; Agents', 'Bot 与 Agent')}</h2>
            ${navRow({ label:'Claude Code', mark:'claude' })}
            ${navRow({ label:'Codex', mark:'codex', active:handoff })}
            ${navRow({ label:'Antigravity', mark:'antigravity' })}
            ${navRow({ label:'Build Bot', mark:'antigravity', active:!handoff })}
          </div>
          <div class="rail-bottom"><span class="dot"></span>${text('Local environment', '本机环境')}</div>
        </aside>
        <main class="main">
          <header class="main-head"><div class="main-agent" data-brand="${brand}">${agent}</div>
            <div class="breadcrumb"><b>${project}</b><span>/</span><code>${branch}</code></div></header>
          <div class="transcript" data-stage="waiting">
            <section class="context">
              <div class="context-head">${icon(handoff ? 'card' : 'group')}${context}</div>
              <h1>${escape(task)}</h1>
              <div class="reference">${reference}</div>
            </section>
            <section class="turn">
              <div class="session-row" data-brand="${brand}">${agent}<small>10:42</small></div>
              <p>${handoff
                ? text('The trace shows two refreshes starting on reconnect. I shared the in-flight promise and added a test for concurrent reconnects.',
                  '日志显示重连时启动了两次刷新。我让并发请求复用同一个 Promise，并新增了回归测试。')
                : text('The release ZIP, plugin manifest, tests and 11 bundled MCP tools passed verification.',
                  '发布 ZIP、插件清单、测试和内置 11 个 MCP 工具均已通过检查。')}</p>
            </section>
            <div class="task-stack">${checks}
              <details data-step="reply" open><summary><span class="label">${handoff ? 'MCP' : 'Orca'}</span><code>${handoff ? 'podpost_reply' : 'orca orchestration reply'}</code>${badge(text('Delivered', '已回传'))}</summary>
                <div class="receipt">${icon('check')}<span>${handoff
                  ? text('Linked the fix and commit e42cf7a to Card #c8a2.', '已将修复说明与提交 e42cf7a 回贴到卡片 #c8a2。')
                  : text('Posted the verification report to the group.', '已将验证报告回发到群聊。')}</span>
                  <span class="recipient">${escape(peer)}</span></div></details>
            </div>
          </div>
          <footer class="bottom"><span class="branch">${icon('branch')}${branch}</span><span class="connection">${icon('link')}${text('Podpost connected', '已连接 Podpost')}</span></footer>
        </main>
        <iframe title="Podpost" id="podpost" srcdoc="${panelPage}"></iframe>
      </div>
    </body></html>`
}

// Only the Orca/worker transport is substituted. The panel runs its normal App,
// handoff form, card/attachment renderer and room event handlers in an iframe.
function attachShowcaseBridge(scene, trace) {
  const { handoff, cardId, locale } = scene
  const owner = 'carol', events = new Map(), errors = []
  const now = new Date()
  now.setHours(10, 42, 0, 0)
  const at = now.valueOf()
  const path = '/demo/api-gateway/fix-jwt-refresh'
  const host = { kind: 'local' }
  const attachmentId = 'a18f17e4-cfda-415d-b863-fbba324c885c'
  const originalLog = handoff ? trace.line.repeat(Math.ceil(trace.size / trace.line.length)).slice(0, trace.size) : ''
  const roomId = 'release-pipeline'
  const localHost = 'demo-workstation'
  const bot = { id: 'bot:carol:local:demo:Build Bot', kind: 'bot', owner, botName: 'Build Bot', agent: 'antigravity',
    host: { kind: 'local', deviceId: 'demo', hostName: localHost }, autoTrigger: true, addedBy: owner, joinedAt: at }
  const reviewBot = { ...bot, id: 'bot:carol:local:demo:Review Bot', botName: 'Review Bot', agent: 'codex' }
  const dm = { from: 'alice', to: owner, threadId: 'alice', read: true, at }
  const directCard = { ...dm, id: cardId, at: at + 1000, type: 'card', attachments: [attachmentId],
    card: { kind: 'todo', title: scene.cardTitle, content: '', tags: [] } }
  const direct = [directCard]
  const roomMessage = { roomId, triggerDepth: 0, at, from: 'bob', senderKind: 'human' }
  const messages = [{ ...roomMessage, seq: 1, id: 'release-kickoff', type: 'text', text: scene.roomIntro }]
  const room = { id: roomId, roomType: 'group', name: scene.group, createdBy: owner, createdAt: at, updatedAt: at,
    lastMessageAt: at, revision: 1, lastSeq: 1, preview: scene.roomIntro,
    members: [...[owner, 'alice', 'bob'].map(username => ({ id: 'user:' + username, kind: 'human',
      username, role: username === owner ? 'creator' : 'member', addedBy: owner, joinedAt: at })), bot, reviewBot],
    myReadSeq: 1, unreadCount: 0, hasUnreadMention: false, hasPendingCard: false }
  const codex = { agent: 'codex', state: 'working', title: 'JWT refresh', terminalId: 'term_demo_codex',
    handle: 'orca_session_id:demo-codex', worker: false }
  const tree = { bots: [{ name: bot.botName, agent: bot.agent, host, self: true, projects: [] }], unowned: [
    { id: 'api-gateway', name: 'api-gateway', workspaces: [
      { selector: 'id:api-gateway::' + path, name: 'fix/jwt-refresh', branch: 'fix/jwt-refresh', path, kind: 'worktree',
        agents: [codex] }
    ] }
  ], unreachable: [], at }
  const capabilities = { dm: true, cards: true, attachments: true, rooms: true, botTriggers: true,
    hiddenConversations: true, knowledge: false, archives: false, selfCopy: true, selfCopySplit: false, inviteRegister: true }
  const handoffs = []
  const emit = (name, data) => events.get(name)(structuredClone(data))
  const stage = value => { parent.document.querySelector('.transcript').dataset.stage = value }
  const addRoomMessage = (value) => {
    messages.push(value)
    Object.assign(room, { lastSeq: value.seq, revision: room.revision + 1, lastMessageAt: value.at,
      updatedAt: value.at, preview: value.text ?? value.card.title })
    emit('room.messages.changed', { owner, roomId })
  }

  window.showcaseErrors = errors
  window.showcaseCalls = []
  window.demoFrame = { locale, plugin: {
    on(name, handler) {
      events.set(name, handler)
      return { dispose() { events.delete(name) } }
    },
    async request(name, input = {}) {
      window.showcaseCalls.push({ name, input })
      switch (name) {
        case 'session.get': return { username: owner, hasToken: true, ws: 'connected', tokenStore: 'keyring',
          backend: 'lite', serverUrl: 'https://podpost.example.com', capabilities,
          hindsight: { configured: false, connected: false, url: null, hasApiKey: false } }
        case 'chat.page': return { messages: handoff ? structuredClone(direct) : [] }
        case 'chat.recall': return { added: 0 }
        case 'chat.markRead': case 'presence.update': return { ok: true }
        case 'conversations.hidden': return { hidden: {} }
        case 'peers.list': return { peers: ['alice', 'bob'] }
        case 'work.list': return { tasks: [], drafts: [] }
        case 'avatar.get': return { dataUrl: null }
        case 'agent.info': return { backend: 'lite', agent: 'codex', host: localHost, url: 'https://podpost.example.com' }
        case 'rooms.list': return { rooms: handoff ? [] : [structuredClone(room)], nextCursor: null }
        case 'rooms.get': return { room: structuredClone(room) }
        case 'rooms.messages': return { messages: structuredClone(messages.filter(message => message.seq > (input.afterSeq ?? 0))), hasMore: false }
        case 'rooms.markRead':
          room.myReadSeq = Math.max(room.myReadSeq, input.upToSeq)
          return { myReadSeq: room.myReadSeq }
        case 'rooms.botSettings': return { autoTrigger: true }
        case 'rooms.presence': return { online: { [owner]: { devices: 1, bots: ['local:demo:Build Bot'] } } }
        case 'rooms.botTriggers': return { triggers: [], nextCursor: null }
        case 'orca.tree': return structuredClone(tree)
        case 'orca.handoffs': return { handoffs: structuredClone(handoffs) }
        case 'orca.canHandoff': return { ok: true }
        case 'orca.handoffAgent': {
          if (!handoff || input.threadId !== 'alice' || input.cardId !== cardId || input.card.title !== scene.cardTitle ||
              input.handle !== codex.handle || input.mode !== 'context') {
            errors.push('Unexpected handoff payload')
            throw new Error(errors.at(-1))
          }
          const record = { id: 'demo-handoff', threadId: input.threadId, cardId, cardTitle: input.card.title, mode: input.mode,
            ref: 'demo-codex', state: 'done', autoSend: false, at: at + 2000, updatedAt: at + 2000,
            target: { kind: 'agent', agent: 'Codex', handle: input.handle, host, workspaceName: input.workspaceName } }
          handoffs.push(record)
          stage('working')
          return structuredClone(record)
        }
        case 'attachment.read': {
          if (input.messageId !== cardId || input.id !== attachmentId) break
          if (input.part === undefined)
            return { info: { name: 'reconnect-trace.log', mime: 'text/plain', size: trace.size, hash: trace.hash,
              sender: 'alice', recipient: owner, message: cardId, thumb: '' } }
          const start = input.part * 512 * 1024
          if (Number.isInteger(input.part) && start >= 0 && start < trace.size) {
            return { data: btoa(originalLog.slice(start, start + 512 * 1024)) }
          }
          break
        }
      }
      errors.push('Unexpected showcase request: ' + name)
      throw new Error(errors.at(-1))
    }
  } }
  window.deliverAgentResult = () => {
    if (!handoffs.length) throw new Error('The card must be handed off before its result can arrive')
    directCard.handled = { at: at + 55000 }
    direct.push({ id: 'jwt-result', threadId: 'alice', from: owner, to: 'alice', type: 'card', at: at + 55000,
      read: true, sendState: 'sent', origin: { agent: 'Codex', host: localHost, workspace: 'fix/jwt-refresh' },
      card: { kind: 'info', title: scene.resultTitle, content: scene.resultText, tags: ['re:' + cardId] } })
    emit('chat.changed', { messages: [directCard, direct.at(-1)] })
    stage('done')
  }
  window.deliverGroupMention = () => {
    addRoomMessage({ ...roomMessage, seq: 2, id: 'release-mention', at: at + 8000, type: 'text', text: scene.botRequest,
      mentions: [{ kind: 'bot', id: bot.id, botName: bot.botName, owner }] })
    stage('working')
  }
  window.deliverBuildResult = () => {
    if (!messages.some(message => message.id === 'release-mention')) throw new Error('The Bot must be mentioned first')
    addRoomMessage({ ...roomMessage, seq: 3, at: at + 35000, id: 'release-result', from: owner, senderKind: 'bot',
      senderBotId: bot.id, type: 'text', replyTo: 'release-mention', triggerDepth: 1,
      text: scene.botResult + '\n' + scene.botDetails })
    addRoomMessage({ ...roomMessage, seq: 4, at: at + 49000, id: 'release-ack', from: owner, type: 'text', text: scene.botAck })
    stage('done')
  }
}

async function checkLayout(page, frame, locale) {
  const outside = await page.evaluate(() => {
    const nodes = [document.documentElement, ...document.querySelectorAll('.columns, .rail, .main, .transcript, summary, .receipt, .diff')]
    return nodes.filter(el => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1).map(el => el.className || el.tagName)
  })
  assert.deepEqual(outside, [], 'Workspace must fit the viewport')
  const inside = await frame.evaluate(() => {
    const nodes = [document.documentElement, ...document.querySelectorAll('.desk, main, .chat-log, .msg-body, .composer-actions, .card-actions, .attachment-file')]
    return nodes.filter(el => el.scrollWidth > el.clientWidth + 1 || (el.matches('.chat-log') && el.scrollHeight > el.clientHeight + 1))
      .map(el => ({ node: el.className || el.tagName, width: [el.scrollWidth, el.clientWidth], height: [el.scrollHeight, el.clientHeight] }))
  })
  assert.deepEqual(inside, [], 'The panel capture must show the whole conversation')
  if (locale === 'en') {
    for (const surface of [page, frame]) {
      assert.doesNotMatch(await surface.$eval('body', el => el.innerText), /\p{Script=Han}/u)
    }
  }
}

for (const locale of ['en', 'zh']) for (const theme of ['light', 'dark']) for (const [scenario, stem] of [
  ['handoff', '00-hero-workspace-handoff'], ['group', '08-workspace-group-bot']
]) {
  test(`${locale} · ${theme} · ${scenario}`, async () => {
    const context = await browser.createBrowserContext()
    try {
      const page = await context.newPage(), errors = [], network = []
      page.setDefaultTimeout(6000)
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
      page.on('pageerror', error => errors.push(error.message))
      await page.setRequestInterception(true)
      page.on('request', request => {
        if (/^https?:/i.test(request.url())) {
          network.push(request.url())
          void request.abort()
        } else void request.continue()
      })
      await page.setViewport(viewport)
      const scene = sceneText(locale, scenario)
      await page.goto(pathToFileURL(join(root, 'README.md')).href)
      await page.setContent(workspaceHtml(scene, theme))
      const frame = await (await page.waitForSelector('#podpost')).contentFrame()
      assert.ok(frame)
      await frame.waitForSelector('body')
      const { text, ...data } = scene
      await frame.evaluate(attachShowcaseBridge, data, trace)
      await frame.addScriptTag({ content: bundle })

      if (scene.handoff) {
        await (await frame.waitForSelector('[data-name="alice"]')).click()
        await frame.waitForFunction(() => document.querySelector('.attachment-file')?.innerText.includes('reconnect-trace.log · 1.4 MiB'))
        await frame.click('.attachment-file button')
        await frame.waitForSelector('dialog[data-attachment][open]')
        assert.equal(await frame.$eval('dialog[data-attachment] h3', node => node.textContent), 'reconnect-trace.log')
        await frame.click('dialog[data-attachment] .btn:not(.primary)')
        await frame.waitForSelector('dialog[data-attachment][open]', { hidden: true })
        await frame.click('[data-msg-id="c8a2"] .card-actions .primary')
        await (await frame.waitForSelector('.tree-agent:has([data-agent="codex"])')).click()
        await frame.select(`select[aria-label="${text('Handoff mode', '交接模式')}"]`, 'context')
        await frame.waitForSelector('.sticky-actions .primary:enabled')
        await frame.click('.sticky-actions .primary')
        await frame.waitForSelector('[data-msg-id="c8a2"] .handoff-bar.done')
        assert.match(await frame.$eval('.handoff-bar.done', node => node.innerText), /Codex/)
        await frame.evaluate(() => window.deliverAgentResult())
        await frame.waitForSelector('[data-msg-id="jwt-result"] .message-quote')
        assert.equal(await frame.$eval('[data-msg-id="jwt-result"] .quote-preview', node => node.textContent), scene.cardTitle)
        assert.equal(await frame.evaluate(() => window.showcaseCalls.filter(call => call.name === 'orca.handoffAgent').length), 1)
        await frame.waitForSelector('.toast', { hidden: true })
      } else {
        await (await frame.waitForSelector('[data-room="release-pipeline"].peer')).click()
        await frame.waitForSelector('[data-msg-id="release-kickoff"]')
        await frame.evaluate(() => window.deliverGroupMention())
        await frame.waitForSelector('[data-msg-id="release-mention"] .message-mention')
        await frame.evaluate(() => window.deliverBuildResult())
        await frame.waitForSelector('[data-msg-id="release-result"] .bot-avatar[data-agent="antigravity"] path')
        await frame.waitForSelector('[data-msg-id="release-ack"]')
        assert.equal(await frame.$eval('[data-msg-id="release-result"] .msg-author', node => node.textContent), 'Build Bot')
      }

      await frame.evaluate(() => document.activeElement?.blur())
      assert.equal(await page.$eval('.transcript', node => node.dataset.stage), 'done')
      await page.mouse.move(2, 2)
      await page.evaluate(() => document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))))
      await checkLayout(page, frame, locale)
      assert.deepEqual(await frame.evaluate(() => window.showcaseErrors), [])
      assert.deepEqual(errors, [], 'Console and page errors')
      assert.deepEqual(network, [], 'No live services are contacted')
      const directory = join(output, locale)
      await mkdir(directory, { recursive: true })
      const png = await page.screenshot({ path: join(directory, `${stem}-${theme}.png`) })
      const bytes = Buffer.from(png)
      assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [2560, 1520])
      const chunks = new Set()
      let offset = 8
      while (offset < bytes.length) {
        chunks.add(bytes.toString('ascii', offset + 4, offset + 8))
        offset += bytes.readUInt32BE(offset) + 12
      }
      assert.equal(offset, bytes.length)
      assert.deepEqual(chunks, new Set(['IHDR', 'IDAT', 'IEND']))
    } finally { await context.close() }
  })
}
