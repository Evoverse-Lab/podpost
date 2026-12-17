import { t } from '../i18n'
import type { McpEntryStatus, McpRemotePreview, McpTargetStatus } from '../../protocol'
import { h, icon } from '../dom'
import { agentIcon } from '../agent-icon'
import { agentBrandIcon } from '../icons'
import type { McpStore, RemoteDraft } from '../state/mcp'
import { inlineNotice } from './notice'
import { button } from './participants'

const entryStates = {
  needs_consent: ['待授权', 'neutral'],
  managed: ['已托管', 'ok'], existing: ['已配置', 'neutral'], inherited: ['已继承', 'info'],
  manual: ['手工配置', 'neutral'], conflict: ['冲突', 'warn'], failed: ['失败', 'danger']
} as const

const remoteStates = {
  needs_consent: ['未授权', 'neutral'], needs_link: ['需绑定 SSH', 'warn'],
  needs_node: ['缺 Node', 'warn'], offline: ['离线', 'neutral'], busy: ['操作中', 'info'],
  partial: ['需要检查', 'warn'], ready: ['已就绪', 'ok']
} as const

const accounts = {
  absent: '凭据未同步', synced: '凭据已同步', pending_clear: '凭据待清理', unknown: '凭据状态未知'
} as const

function badge([label, tone]: readonly [string, string]) {
  return h('span', { class: 'mcp-badge ' + tone, text: t(label) })
}

export function mcpDetails(store: McpStore, id: string, title: string, ...children: HTMLElement[]) {
  const details = h('details', { class: 'mcp-details', attrs: { open: store.expanded.has(id) } },
    h('summary', { text: title }), ...children)
  details.addEventListener('toggle', () => {
    if (!details.isConnected) return
    if (details.open) store.expanded.add(id)
    else store.expanded.delete(id)
  })
  return details
}

export function mcpFact(name: string, text: string) {
  return h('div', {}, h('dt', { text: name }), h('dd', { text }))
}

function toggle(label: string, checked: boolean, disabled: boolean, change: (value: boolean) => void, key = label, description?: string) {
  const input = h('input', { class: 'settings-switch', attrs: { type: 'checkbox', role: 'switch', checked, disabled,
    'aria-label': label, 'aria-describedby': description }, data: { focus: 'mcp-switch:' + key } })
  input.addEventListener('change', () => {
    const requested = input.checked
    input.checked = checked
    change(requested)
  })
  return h('label', { class: 'mcp-switch-row' }, h('span', { text: label }), input)
}

function targetErrors(store: McpStore, target: McpTargetStatus) {
  const action = store.targetError(target.environmentId)
  const messages = []
  if (target.error) messages.push(inlineNotice(target.error.message, t('目标需要检查')))
  if (action) messages.push(inlineNotice(t(action), t('操作未完成，请检查后重试')))
  return messages
}

const entryFailures = {
  dir_missing: '配置目录尚未创建。创建下方目录或先启动一次该 Agent，再点重试。',
  config_corrupt: '配置文件格式有误，请检查并修复。原文件未更改。',
  cli_failed: 'Agent 命令执行失败，请检查 Agent 的配置后重试。',
  conflict: '现有配置有冲突，请检查对应条目。',
  other: '注册未完成，请检查下方详情。'
}

export function mcpEntryFailure(kind?: McpEntryStatus['errorKind']) {
  return kind && t(entryFailures[kind])
}

export function clearRetryLabel(mode?: McpTargetStatus['pendingClearMode']) {
  return mode === 'remove' ? t('重试卸载') : t('重试清除账号')
}

function entryRow(store: McpStore, target: McpTargetStatus, entry: McpEntryStatus, blocked = false) {
  const isBot = entry.kind === 'bot'
  const canToggle = isBot && entry.canToggle && entry.state !== 'inherited' && entry.state !== 'existing'
  const managed = entry.managedByPodpost ?? entry.state === 'managed'
  const state = isBot && canToggle && entry.state === 'manual' ? [t('未开启'), 'neutral'] as const : entryStates[entry.state]
  const row = h('div', { class: 'mcp-entry' },
    h('div', { class: 'mcp-entry-line' }, isBot ? icon('bot', 15) : agentIcon(entry.id),
      h('span', { class: 'grow', text: entry.label }), badge(state)))
  if (canToggle) row.append(toggle(t('为 {0} 开启 MCP', entry.label), managed,
    blocked || store.targetBusy(target) || target.account === 'pending_clear',
    enabled => void store.toggleBot(target, entry, enabled), target.environmentId + ':' + entry.id))
  if (entry.state === 'inherited' && isBot) row.append(h('p', { class: 'hint', text: t('已继承用户级 MCP，免重复配置。') }))
  const reason = mcpEntryFailure(entry.errorKind)
  if (reason || (entry.configPath && entry.state !== 'needs_consent')) row.append(h('div', { class: 'mcp-instruction' },
    reason ? h('p', { text: reason }) : null,
    entry.configPath ? h('code', { text: entry.configPath }) : null,
    !isBot && target.isLocal && (entry.state === 'failed' || entry.state === 'conflict')
      ? button(t('重试 ') + entry.label, () => void store.syncLocal(), blocked || store.targetBusy(target), 'btn sm ghost') : null))
  const guide = entry.state === 'manual' || entry.state === 'conflict'
  const hint = entry.manualHint ?? (entry.state === 'manual' ? t('在 Agent 的 MCP 设置中使用手工配置页提供的启动器。')
    : entry.state === 'conflict' ? t('请检查现有 Podpost MCP 条目，处理冲突后再同步。') : undefined)
  if (hint || entry.detail) row.append(mcpDetails(store,
    JSON.stringify([target.environmentId, entry.kind, entry.id]), guide ? t('查看配置指引') : t('查看详情'),
    ...[entry.detail, hint].filter((part): part is string => !!part)
      .map(part => h('p', { class: 'mcp-instruction', text: part }))))
  return row
}

function localSection(store: McpStore, local: McpTargetStatus, blocked: boolean) {
  const disabled = blocked || store.targetBusy(local)
  const entries = local.entries.filter(entry => entry.kind === 'agent')
  return h('section', { class: 'settings-card mcp-local' },
    h('h3', { text: t('本机自动安装') }),
    h('p', { class: 'hint', text: t('默认关闭。首次写入前可核对运行时和 Agent 配置路径。') }),
    toggle(t('自动为本机 Agent 安装并同步 MCP'), store.state!.localAuto, disabled, value => void store.setLocalAuto(value)),
    h('dl', { class: 'settings-facts' }, mcpFact(t('内置版本'), local.bundledVersion),
      mcpFact(t('已安装版本'), local.installedVersion ?? t('尚未安装')), mcpFact('Node', local.node?.version ?? t('未找到可用 Node'))),
    local.state === 'ready' && local.installedVersion === local.bundledVersion
      ? h('span', { class: 'mcp-badge ok mcp-tool-count', text: t('11 个工具已就绪') }) : null,
    local.restartHint ? h('p', { class: 'mcp-note', attrs: { role: 'status' }, text: t('已更新，重启或重连 Agent 后生效') }) : null,
    ...targetErrors(store, local),
    h('div', { class: 'mcp-entries', attrs: { 'aria-label': t('本机 Agent 状态') } },
      ...entries.map(entry => entryRow(store, local, entry, blocked)),
      !entries.length ? h('p', { class: 'hint', text: t('尚未识别到本机 Agent') }) : null),
    h('div', { class: 'row wrap' },
      button(t('立即同步'), () => void store.syncLocal(), disabled),
      button(t('卸载本机托管'), () => store.askUninstallLocal(), disabled, 'btn sm ghost')))
}

function previewAgents(ids: string[]) {
  return ids.length ? ids.map(id => agentBrandIcon(id).label).join('、') : t('无')
}

function authorizationFacts(preview: McpRemotePreview) {
  return h('dl', { class: 'settings-facts' },
    mcpFact(t('目标主机'), preview.name),
    mcpFact(t('系统用户'), preview.remoteUser), mcpFact('Node', preview.node?.version ?? t('未找到可用 Node')),
    mcpFact(t('自动注册'), previewAgents(preview.willRegisterAgents)), mcpFact(t('手工配置'), previewAgents(preview.manualAgents)))
}

function remoteAuthorization(store: McpStore, target: McpTargetStatus, draft: RemoteDraft, disabled: boolean) {
  const id = target.environmentId
  const { preview } = draft
  const auto = draft.mode === 'auto'
  const alias = h('input', { class: 'input', attrs: { 'aria-label': t('SSH 别名'), value: draft.alias, disabled },
    data: { focus: 'mcp-alias:' + id }, on: { input: () => store.editAlias(id, alias.value) } })
  return h('div', { class: 'mcp-authorization', attrs: { role: 'region', 'aria-label': target.name + t(' 授权确认') } },
    h('h4', { text: auto ? t('授权随插件自动升级') : t('授权本次远端同步') }),
    h('p', { class: 'hint', text: auto ? t('确认后立即同步，并允许此服务器随插件自动升级。') : t('此授权仅用于本次同步。') }),
    h('label', { class: 'field' }, h('span', { class: 'hint', text: t('SSH 别名') }), alias),
    draft.loading ? h('p', { class: 'hint', attrs: { role: 'status' }, text: t('正在探测远端…') }) : null,
    preview ? authorizationFacts(preview) : null,
    preview ? h('p', { class: 'mcp-note consent', text: preview.willSyncAccount
      ? t('将向该系统用户私有目录写入 0600 成员凭据文件。')
      : t('本次操作不会写入成员凭据。') }) : null,
    draft.error ? h('p', { class: 'callout danger mcp-instruction', attrs: { role: 'alert' }, text: t(draft.error) }) : null,
    draft.submission === 'failed' && auto && target.auto
      ? h('p', { class: 'hint', text: t('自动升级授权已保存，本次同步未完成。') }) : null,
    draft.submission === 'running'
      ? h('p', { class: 'mcp-note', attrs: { role: 'status' }, text: auto ? t('正在同步并开启…') : t('正在同步远端…') })
      : h('div', { class: 'row wrap' },
        button(t('重新预览'), () => void store.preview(id), disabled || draft.loading, 'btn sm ghost'),
        button(t('取消'), () => store.cancelPreview(id), disabled, 'btn sm ghost'),
        button(auto ? t('开启自动升级并同步') : t('确认本次同步'), () => void store.confirmPreview(id), disabled || !preview, 'btn sm primary')))
}

function remoteCard(store: McpStore, target: McpTargetStatus, blocked: boolean) {
  const id = target.environmentId, pendingClear = target.account === 'pending_clear'
  const disabled = blocked || store.targetBusy(target)
  const draft = store.draft(id)
  const confirmHint = draft?.mode === 'auto' && !draft.submission && !target.auto ? 'mcp-auto-confirm-' + id : undefined
  const uninstalling = target.pendingClearMode === 'remove'
  const configured = target.auto || !!target.installedVersion || target.account === 'synced'
  const state = pendingClear ? [t('待清理'), 'warn'] as const : target.state === 'ready'
    ? (configured ? [t('已同步'), 'ok'] as const : remoteStates.needs_consent) : remoteStates[target.state]
  return h('div', { class: 'mcp-remote', data: { mcpRemote: id } },
    h('div', { class: 'mcp-entry-line' }, h('strong', { class: 'grow', text: target.name }), badge(state)),
    h('p', { class: 'hint', text: t(accounts[target.account]) }),
    ...(!draft ? targetErrors(store, target) : []),
    pendingClear
      ? h('div', { class: 'mcp-cleanup' }, h('p', { class: 'mcp-note consent', text: uninstalling
        ? t('远端卸载尚未完成，连接恢复后将优先移除。')
        : t('远端凭据尚未清除。清除账号会保留已安装的 MCP 与注册。') }),
        button(clearRetryLabel(target.pendingClearMode), () => void store.retryClear(id), disabled))
      : h('div', { class: 'mcp-remote-actions' },
        toggle(t('随插件自动升级'), target.auto, disabled, enabled => void store.setRemoteAuto(id, enabled), id, confirmHint),
        confirmHint ? h('p', { class: 'mcp-note', attrs: { id: confirmHint }, text: t('请在下方确认开启自动升级。') })
          : configured && !draft ? h('p', { class: 'hint', text: target.auto
          ? t('关闭后清除已同步的凭据，保留远端安装。') : t('当前为手动同步。打开开关可授权自动升级。') }) : null,
        h('div', { class: 'row wrap' },
          button(t('手动同步一次'), () => void store.beginPreview(id, 'once'), disabled),
          configured ? button(t('移除远端安装'), () => store.askRemoveRemote(id), disabled, 'btn sm ghost') : null),
        draft ? remoteAuthorization(store, target, draft, disabled) : null))
}

function botSection(store: McpStore, state: NonNullable<McpStore['state']>, blocked: boolean) {
  const groups = state.targets.map(target => ({ target, bots: target.entries.filter(entry => entry.kind === 'bot') }))
    .filter(group => group.bots.length > 0)
  const count = groups.reduce((sum, group) => sum + group.bots.length, 0)
  return h('section', { class: 'settings-card mcp-bots' }, h('h3', { text: t('Orca Bot MCP 接入') }),
    count ? mcpDetails(store, 'bots', t('查看 Bot 状态（{0}）', count), ...groups.map(({ target, bots }) =>
      h('div', { class: 'mcp-bot-group' }, h('h4', { text: target.isLocal ? t('本机') : target.name }), ...bots.map(entry => entryRow(store, target, entry, blocked)),
        ...targetErrors(store, target))))
      : h('p', { class: 'hint', text: t('尚未识别到 Bot') }))
}

export function mcpSettings(store: McpStore, blocked: boolean): HTMLElement {
  const { local, state, error } = store
  const body = h('div', { class: 'mcp-settings' })
  body.append(h('div', { class: 'mcp-status-tools' },
    button(store.loading ? t('读取中…') : t('刷新安装状态'), () => void store.load(true), store.loading, 'btn sm ghost')))
  if (error) body.append(inlineNotice(error, t('MCP 安装状态读取失败')))
  if (!local || !state) return body
  body.append(localSection(store, local, blocked),
    h('section', { class: 'settings-card mcp-remotes' }, h('h3', { text: t('远端已配对服务器') }),
      store.remotes.length ? h('p', { class: 'hint', text: t('每台远端服务器需单独授权。') }) : h('p', { class: 'hint', text: t('暂无已配对服务器') }),
      ...store.remotes.map(target => remoteCard(store, target, blocked))),
    botSection(store, state, blocked))
  return body
}
