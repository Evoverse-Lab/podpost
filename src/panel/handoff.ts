import { t } from './i18n'
// Where a dropped card goes, and what its confirmation dialog says. Pure data, so
// the drop rules and every dialog's default (agent type, auto-send) are testable.
import { claimActive } from '../agent-ui'
import type { ChatMessage, HandoffMode, OrcaAgentNode, OrcaBotNode, OrcaWorkspaceNode, SharedCard } from '../protocol'
import type { AssignTarget } from './state'
import { rowHost, type AgentEntry, type TreeModel, type WorkspaceEntry } from './tree'
import type { DropTarget } from './types'

export type DropAction =
  | { kind: 'peer'; peer: string }
  | { kind: 'bot'; bot: OrcaBotNode }
  | { kind: 'workspace'; entry: WorkspaceEntry }
  | { kind: 'agent'; entry: AgentEntry }
  /** The dashed zone: pick a workspace and an agent type first. */
  | { kind: 'picker' }

/** The original card behind a result draft (`re:<id>` tag), so a retry hands off the
 *  task again rather than the failure text. Null when the message is not loaded. */
export function retrySource(card: SharedCard, messages: ChatMessage[]): { card: SharedCard; cardId: string } | null {
  const tag = card.tags.find((item) => item.startsWith('re:'))
  if (!tag) return null
  const cardId = tag.slice(3)
  const message = messages.find((item) => item.id === cardId && !!item.card)
  return message?.card ? { card: message.card, cardId } : null
}

/** The card's destination, or null when the row cannot take a card (a worker agent,
 *  a row that vanished between the drop and the lookup). */
export function resolveDrop(model: TreeModel | null, target: DropTarget): DropAction | null {
  if (target.kind === 'peer' || target.kind === 'chat') return { kind: 'peer', peer: target.peer }
  if (target.kind === 'new-agent') return { kind: 'picker' }
  // A back button navigates; it never takes a card.
  if (target.kind === 'nav' || target.kind === 'room') return null
  if (!model) return null
  if (target.kind === 'bot') {
    const bot = model.bots[target.index]
    return bot ? { kind: 'bot', bot } : null
  }
  if (target.kind === 'workspace') {
    const entry = model.workspaces[target.index]
    return entry ? { kind: 'workspace', entry } : null
  }
  const entry = model.agents[target.index]
  return entry ? { kind: 'agent', entry } : null
}

/** Every agent row is an assign target: by its Orca handle when it has one, otherwise its
 *  workspace starts a worker. The host comes from the workspace, so an agent in a
 *  remote workspace no bot claimed still reaches its own machine. */
export function agentTarget(entry: AgentEntry): AssignTarget {
  const { agent, workspace, bot } = entry
  return {
    kind: 'agent',
    id: entry.key,
    ...(agent.handle ? { handle: agent.handle } : {}),
    workspace: workspace.selector,
    workspaceName: workspace.name,
    agent: agent.agent,
    host: rowHost(workspace, bot)
  }
}

export type SpecField = { key: string; label: string; value: string; options: { value: string; label: string }[] }

export type DialogSpec = {
  title: string
  body: string
  note?: string
  confirmLabel: string
  secondaryLabel?: string
  /** 完成后自动发回给〈同事〉, on by default for every handoff. */
  toggle?: { label: string; checked: boolean }
  fields?: SpecField[]
}

export const modeOptions = () => [
  { value: 'process', label: t('继续处理') }, { value: 'context', label: t('只当上下文') }
]

const modeField = (mode: HandoffMode = 'process'): SpecField => ({
  key: 'mode', label: t('交接模式'), value: mode, options: modeOptions()
})

export function selectedMode(fields?: SpecField[]): HandoffMode {
  return fields?.find(field => field.key === 'mode')?.value === 'context' ? 'context' : 'process'
}

/** Handing a card to one bot through orca.handoffBot. The card lands in the bot's Home chat
 *  (the main conversation this bot runs in) unless one of its chats was picked. */
export function botHandoffSpec(cardTitle: string, botName: string, thread: string, chat?: { title: string; home?: boolean }): DialogSpec {
  if (chat) {
    return {
      title: t('交给 bot'),
      body: t("把《{0}》交给 bot「{1}」的{2}「{3}」处理？", cardTitle, botName, chat.home ? t('主对话') : t('已有会话'), chat.title),
      note: chat.home
        ? t('Orca 会把卡片作为一次交接，发到这个 bot 的主对话，不会新开会话。')
        : t('Orca 会把卡片作为一次交接，发到这个已有会话。'),
      confirmLabel: t('交给 bot'),
      fields: [modeField()],
      toggle: { label: t("完成后自动发回给 {0}", thread), checked: true }
    }
  }
  return {
    title: t('交给 bot'),
    body: t("把《{0}》交给 bot「{1}」处理？", cardTitle, botName),
    note: t('Orca 会把卡片作为一次交接，发到这个 bot 的主对话（它没有会话时才会新开一个）。'),
    confirmLabel: t('交给 bot'),
    fields: [modeField()],
    toggle: { label: t("完成后自动发回给 {0}", thread), checked: true }
  }
}

export function workerStartSpec(cardTitle: string, workspaceName: string, thread: string): DialogSpec {
  return {
    title: t('派 worker 到工作区'),
    body: t("把《{0}》交给「{1}」新建的 worker？", cardTitle, workspaceName),
    note: t('worker 由 Orca 编排，进度和结果会回到这张卡片下面。'),
    confirmLabel: t('开始 worker'),
    fields: [modeField()],
    toggle: { label: t("完成后自动发回给 {0}", thread), checked: true }
  }
}

/** The dashed zone's picker: a workspace, then an agent type. */
export function workerPickerSpec(cardTitle: string, thread: string, workspaces: { value: string; label: string }[]): DialogSpec {
  return {
    title: t('新建 Agent'),
    body: t("把《{0}》交给一个新 worker 处理？", cardTitle),
    note: t('worker 由 Orca 编排，进度和结果会回到这张卡片下面。'),
    confirmLabel: t('开始 worker'),
    fields: [
      { key: 'workspace', label: t('工作区'), value: workspaces[0]?.value ?? '', options: workspaces },
      modeField()
    ],
    toggle: { label: t("完成后自动发回给 {0}", thread), checked: true }
  }
}

/** Handing a card to one existing agent session by its Orca handle, or starting a
 *  worker on its workspace when the session cannot receive one. `unavailable`
 *  is Orca's reason when the direct path cannot start, stated in the same confirmation. */
export function agentHandoffSpec(cardTitle: string, agentName: string, workspaceName: string, thread: string, direct: boolean, terminal: boolean, mode: HandoffMode = 'process', unavailable = ''): DialogSpec {
  return direct
    ? {
        title: t('交给 Agent'),
        body: t("把《{0}》交给「{1}」（{2}）？", cardTitle, agentName, workspaceName),
        note: t('Orca 会把卡片作为一次交接发到这个已有 agent 会话，进度和结果会回到这张卡片下面。'),
        confirmLabel: t('交给 Agent'),
        fields: [modeField(mode)],
        ...(terminal ? { secondaryLabel: t('输入到终端') } : {}),
        toggle: { label: t("完成后自动发回给 {0}", thread), checked: true }
      }
    : {
        title: unavailable ? t('无法直达，改为起 worker') : t('这个 agent 无法直接接收'),
        body: unavailable
          ? t("Orca 无法把《{0}》直达给「{1}」（{2}）：{3}。改为在「{4}」新起一个 worker 处理？", cardTitle, agentName, workspaceName, unavailable, workspaceName)
          : t("这个 agent 会话没有可寻址的 handle。把《{0}》在「{1}」新起一个 worker 处理？", cardTitle, workspaceName),
        note: unavailable
          ? t('直达需要这台 Orca 上一个活着的终端或聊天 agent 来收回复。新 worker 由 Orca 编排，进度和结果会回到这张卡片下面。')
          : t('新 worker 由 Orca 编排，进度和结果会回到这张卡片下面。'),
        confirmLabel: t('开始 worker'),
        fields: [modeField(mode)],
        ...(terminal ? { secondaryLabel: t('输入到终端') } : {}),
        toggle: { label: t("完成后自动发回给 {0}", thread), checked: true }
      }
}

/** The fallback: typing the card into a live terminal, which Orca does not track. */
export function terminalSpec(cardTitle: string, label: string): DialogSpec {
  return {
    title: t('投递卡片到终端'),
    body: t("把《{0}》发送给「{1}」的终端？默认只填入内容，不回车，由你在终端里决定提交。", cardTitle, label),
    note: t('直接输入到终端，Orca 不跟踪。'),
    confirmLabel: t('发送'),
    secondaryLabel: t('发送并回车')
  }
}

/** Warns that an agent already holds the card. The drop still goes through: a person
 *  may override a lease, the same way the contract allows overriding a claim. */
export function withClaimHint(spec: DialogSpec, notice: string | undefined): DialogSpec {
  if (!notice) return spec
  const warning = t("{0}，继续会把卡片交给新的目标。", notice)
  return { ...spec, note: spec.note ? `${warning}${spec.note}` : warning }
}

/** The warning a handoff dialog shows when an agent already holds the dragged card. */
export function dragClaimNotice(messages: Pick<ChatMessage, 'id' | 'claim'>[], messageId: string | undefined, now = Date.now()): string | undefined {
  if (!messageId) return undefined
  const claim = messages.find(item => item.id === messageId)?.claim
  return claim && claimActive(claim, now) ? t('已被 {0} 领取', claim.agent) : undefined
}
