import { t } from '../i18n'
// The Orca hierarchy as the panel draws it: bot → project → workspace → agent. The
// assign screen and the drop sheet both use this one view; only `mode` differs.
import type { OrcaAgentNode, OrcaBotChat, OrcaBotNode } from '../../protocol'
import { h, icon } from '../dom'
import { agentStateInfo } from '../format'
import { agentIcon, callout, emptyState, skeletonRows, workspaceCode } from '../pieces'
import type { AssignTarget } from '../state'
import { hostKey, rowHost, hostTag, isSelectedAgent, isSelectedBot, isSelectedChat, unreachableText, workspaceStatus, type AgentEntry, type TreeModel, type WorkspaceEntry } from '../tree'
import type { AppContext } from '../types'

export type TreePick =
  | { kind: 'bot'; bot: OrcaBotNode }
  | { kind: 'chat'; bot: OrcaBotNode; chat: OrcaBotChat }
  | { kind: 'workspace'; entry: WorkspaceEntry }
  | { kind: 'agent'; entry: AgentEntry }

export type TreeViewOptions = {
  /** `drop`: rows carry `data-drop` zones; `assign`: rows are click-to-pick. */
  mode: 'assign' | 'drop'
  model: TreeModel
  selected?: AssignTarget
  onPick?(pick: TreePick): void
  onToggle(key: string): void
  onRefresh(): void
  refreshing: boolean
}

function selectedWorkspace(target: AssignTarget | undefined, entry: WorkspaceEntry): boolean {
  return target?.kind === 'workspace' && target.selector === entry.workspace.selector &&
    hostKey(target.host ?? { kind: 'local' }) === hostKey(rowHost(entry.workspace, entry.bot))
}

function rowClass(base: string, selected: boolean): string {
  return `${base}${selected ? ' on' : ''}`
}

function botRow(options: TreeViewOptions, bot: OrcaBotNode, index: number): HTMLElement {
  const tag = hostTag(bot)
  const pick = () => options.onPick?.({ kind: 'bot', bot })
  const row = h(
    'button',
    {
      class: rowClass('tree-row tree-bot', isSelectedBot(options.selected, bot)),
      attrs: {
        title: bot.purpose ?? bot.name,
        ...(options.mode === 'assign' ? { 'aria-pressed': isSelectedBot(options.selected, bot) } : {}),
        ...(options.mode === 'drop' ? { 'data-drop': `bot:${index}`, 'data-drop-label': t("→ 交给 bot {0}", bot.name) } : {})
      },
      on: options.mode === 'assign' ? { click: pick } : undefined
    },
    agentIcon(bot.agent),
    h(
      'span',
      { class: 'tree-main' },
      h('span', { class: 'tree-line' }, h('span', { class: 'tree-name', text: bot.name })),
      bot.purpose ? h('span', { class: 'tree-sub', text: bot.purpose }) : null
    ),
    tag ? h('span', { class: 'tree-host nowrap', attrs: { title: t("远程 Orca：{0}", tag) }, text: tag }) : null
  )
  return row
}

/** A bot's existing chats: folded by default, and the only way to land a card in one. */
function chatsRow(options: TreeViewOptions, bot: OrcaBotNode, key: string, open: boolean, count: number): HTMLElement {
  return h(
    'button',
    {
      class: `tree-row tree-chats${open ? '' : ' folded'}`,
      attrs: {
        'aria-expanded': open,
        title: open ? t("收起「{0}」的会话", bot.name) : t("展开「{0}」的会话", bot.name),
        'data-tree-project': key
      },
      on: { click: () => options.onToggle(key) }
    },
    h('span', { class: 'tree-caret' }, icon('forward', 12)),
    h('span', { class: 'tree-name', text: t("会话 · {0}", count) })
  )
}

function chatRow(options: TreeViewOptions, bot: OrcaBotNode, chat: OrcaBotChat): HTMLElement {
  const on = isSelectedChat(options.selected, bot, chat)
  return h(
    'button',
    {
      class: rowClass('tree-row tree-chat', on),
      attrs: {
        title: chat.title,
        ...(options.mode === 'assign' ? { 'aria-pressed': on } : {})
      },
      on: options.mode === 'assign' ? { click: () => options.onPick?.({ kind: 'chat', bot, chat }) } : undefined
    },
    h(
      'span',
      { class: 'tree-main' },
      h(
        'span',
        { class: 'tree-line' },
        h('span', { class: 'tree-name', text: chat.title }),
        chat.home ? h('span', { class: 'tree-tag nowrap', text: 'Home' }) : null
      )
    )
  )
}

function projectRow(options: TreeViewOptions, key: string, name: string, open: boolean): HTMLElement {
  return h(
    'button',
    {
      class: `tree-row tree-project${open ? '' : ' folded'}`,
      attrs: {
        'aria-expanded': open,
        title: open ? t("收起「{0}」", name) : t("展开「{0}」", name),
        'data-tree-project': key,
        // A folded project under a drag opens after a short hold, like a back button.
        ...(options.mode === 'drop' && !open
          ? { 'data-expand': 'project', 'data-expand-label': t("停留片刻展开「{0}」", name) }
          : {})
      },
      on: { click: () => options.onToggle(key) }
    },
    h('span', { class: 'tree-caret' }, icon('forward', 12)),
    h('span', { class: 'tree-name', text: name })
  )
}

function workspaceRow(options: TreeViewOptions, entry: WorkspaceEntry): HTMLElement {
  const { workspace } = entry
  const status = workspaceStatus(workspace.agents)
  const badge = workspaceCode(workspace.name)
  const on = selectedWorkspace(options.selected, entry)
  return h(
    'button',
    {
      class: rowClass('tree-row tree-ws', on),
      attrs: {
        title: `${workspace.name}${workspace.branch ? ` · ${workspace.branch}` : ''}`,
        ...(options.mode === 'assign' ? { 'aria-pressed': on } : {}),
        ...(options.mode === 'drop'
          ? { 'data-drop': `workspace:${entry.index}`, 'data-drop-label': t("→ 派 worker 到 {0}", workspace.name) }
          : {})
      },
      on: options.mode === 'assign' ? { click: () => options.onPick?.({ kind: 'workspace', entry }) } : undefined
    },
    h('span', { class: `status-dot ${status.tone}`, attrs: { title: status.label, 'aria-label': status.label } }),
    h(
      'span',
      { class: 'tree-main' },
      h(
        'span',
        { class: 'tree-line' },
        h('span', { class: 'tree-name', text: workspace.name }),
        h('span', { class: 'tree-code', attrs: { title: workspace.name }, text: badge })
      ),
      workspace.branch && workspace.branch !== workspace.name
        ? h('code', { class: 'tree-branch', attrs: { title: t("分支 {0}", workspace.branch) }, text: workspace.branch })
        : null
    )
  )
}

function agentRow(options: TreeViewOptions, entry: AgentEntry): HTMLElement {
  const { agent, workspace } = entry
  const state = agentStateInfo(agent.state)
  const on = isSelectedAgent(options.selected, entry)
  const direct = !!agent.handle
  const label = direct
    ? t("→ 交给 {0}", agent.agent)
    : t("→ 在 {0} 选择 Agent 新起 worker", workspace.name)
  const row = h(
    'div',
    {
      class: rowClass(`tree-row tree-agent${agent.worker ? ' worker' : ''}`, on),
      attrs: {
        title: agent.title ?? `${workspace.name} / ${agent.agent}`,
        ...(options.mode === 'assign' ? { 'aria-pressed': on } : {}),
        ...(options.mode === 'drop' ? { 'data-drop': `agent:${entry.index}`, 'data-drop-label': label } : {})
      }
    },
    h('span', { class: `status-dot ${state.tone}`, attrs: { title: state.label, 'aria-label': state.label } }),
    agentIcon(agent.agent),
    h(
      'span',
      { class: 'tree-main' },
      h(
        'span',
        { class: 'tree-line' },
        h('span', { class: 'tree-type', text: agent.agent }),
        agent.worker ? h('span', { class: 'tree-tag nowrap', text: 'worker' }) : null,
        agent.title ? h('span', { class: 'tree-title', text: agent.title }) : null
      )
    )
  )
  if (options.mode === 'assign') {
    const pick = () => options.onPick?.({ kind: 'agent', entry })
    row.setAttribute('role', 'button')
    row.setAttribute('tabindex', '0')
    row.classList.add('pickable')
    row.addEventListener('click', pick)
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        pick()
      }
    })
  }
  return row
}

/** The 未归属 bot 的工作区 separator. Under a drag it opens every folded project it
 *  introduces when held, because their workspaces are not in the DOM while folded. */
function groupRow(ctx: AppContext, options: TreeViewOptions, text: string): HTMLElement {
  const folded =
    options.mode === 'drop'
      ? options.model.rows.flatMap((row) =>
          row.kind === 'project' && row.entry.bot === null && !row.open ? [row.entry.key] : []
        )
      : []
  const expandable = folded.length > 0
  return h(
    'div',
    {
      class: `tree-group${expandable ? ' expandable' : ''}`,
      attrs: expandable ? { 'data-expand': 'unowned', 'data-expand-label': t('停留片刻展开未归属的工作区') } : undefined,
      on: expandable ? { click: () => ctx.store.orca.expandProjects(folded) } : undefined
    },
    text
  )
}

/** The notice line for paired servers that did not answer. */
function unreachableNotice(names: string[]): HTMLElement | null {
  const text = unreachableText(names)
  if (!text) return null
  return h(
    'div',
    { class: 'tree-notice' },
    h('span', { class: 'status-dot blocked', attrs: { 'aria-hidden': 'true' } }),
    h('span', { class: 'nowrap', text })
  )
}

/** The hierarchy, with loading, error and empty states around it. */
export function treeView(ctx: AppContext, options: TreeViewOptions): HTMLElement {
  const { store } = ctx
  const s = store.s
  const box = h('div', { class: 'orca-tree' })

  const notice = unreachableNotice(s.tree?.unreachable ?? [])
  if (notice) box.append(notice)

  const errorCallout = (): HTMLElement => {
    const missing = s.treeError.includes(t('找不到 orca 命令行'))
    const actions = h('div', { class: 'row wrap' })
    if (missing) {
      actions.append(
        h('button', { class: 'btn sm primary', on: { click: () => store.session.choose('settings') } }, t('到设置页填路径'))
      )
    }
    actions.append(
      h('button', { class: 'btn sm', attrs: { disabled: options.refreshing }, on: { click: () => options.onRefresh() } }, t('重试'))
    )
    return callout(
      'danger',
      missing ? t('找不到 orca 命令行') : t('无法加载 Orca 里的 bot 和工作区'),
      h('span', { text: s.treeError }),
      actions
    )
  }

  if (!s.tree) {
    if (s.treeBusy) box.append(skeletonRows(3))
    else if (s.treeError) box.append(errorCallout())
    return box
  }

  if (!options.model.rows.length) {
    box.append(s.treeError ? errorCallout() : emptyState(t('这里还没有 bot 或工作区'), t('在 Orca 里建一个 bot 或工作区后，点刷新。')))
    return box
  }

  // Chats are assign targets, not drop zones: a dragged card keeps them out of its way.
  const rows =
    options.mode === 'drop'
      ? options.model.rows.filter((row) => row.kind !== 'chats' && row.kind !== 'chat')
      : options.model.rows
  // Rows nest in wrappers with a rail, the way Orca's own sidebar indents children.
  const depthOf = (row: (typeof rows)[number]): number =>
    row.kind === 'bot' || row.kind === 'group' ? 0 : row.depth
  const renderRow = (row: (typeof rows)[number]): HTMLElement => {
    if (row.kind === 'bot') return botRow(options, row.bot, row.index)
    if (row.kind === 'chats') return chatsRow(options, row.bot, row.key, row.open, row.bot.chats?.length ?? 0)
    if (row.kind === 'chat') return chatRow(options, row.bot, row.chat)
    if (row.kind === 'project') return projectRow(options, row.entry.key, row.name, row.open)
    if (row.kind === 'workspace') return workspaceRow(options, row.entry)
    if (row.kind === 'group') return groupRow(ctx, options, row.text)
    return agentRow(options, row.entry)
  }
  const stack: { depth: number; box: HTMLElement }[] = [{ depth: 0, box }]
  rows.forEach((row, position) => {
    const depth = depthOf(row)
    while (stack.length > 1 && stack[stack.length - 1]!.depth >= depth) stack.pop()
    const parent = stack[stack.length - 1]!.box
    parent.append(renderRow(row))
    const next = rows[position + 1]
    if (next && depthOf(next) > depth) {
      const children = h('div', { class: 'tree-children' })
      parent.append(children)
      stack.push({ depth, box: children })
    }
  })

  if (s.treeError) {
    box.append(
      callout(
        'warn',
        t('刷新没有成功，显示的是上一次的层级'),
        h('span', { text: s.treeError }),
        h('button', { class: 'btn sm', attrs: { disabled: options.refreshing }, on: { click: () => options.onRefresh() } }, t('重试'))
      )
    )
  }
  return box
}

/** The 新建 Agent entry under the tree: a dashed drop zone while dragging, and a
 *  button on the assign page that opens the workspace + agent-type picker. */
export function newAgentTarget(mode: 'assign' | 'drop', onClick?: () => void): HTMLElement {
  if (mode === 'drop') {
    return h(
      'div',
      { class: 'drop-zone tree-new', attrs: { 'data-drop': 'new-agent', 'data-drop-label': t('→ 新建 Agent') } },
      icon('plus', 13),
      h('span', { class: 'nowrap', text: t('新建 Agent') })
    )
  }
  return h(
    'button',
    { class: 'drop-zone tree-new', attrs: { title: t('选一个工作区，起一个新的 worker') }, on: { click: () => onClick?.() } },
    icon('plus', 13),
    h('span', { class: 'nowrap', text: t('新建 Agent') })
  )
}
