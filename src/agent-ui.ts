// Agent presence as the panel reads it: which agent produced a message, which agent
// holds a card, and what an agent operator needs to call Podpost. Pure rules only.
import type { AgentSetupInfo, CardClaim, CardStatus, MessageOrigin } from './protocol'

const MAX_LABEL = 40
/** A status that ends an agent's turn: it outranks a lease still in hand. */
const FINAL = new Set<CardStatus['state']>(['done', 'returned', 'unfinished', 'failed'])

/** A display-safe label, or '' when the value cannot be one. */
function label(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text || text.length > MAX_LABEL || /[\u0000-\u001f\u007f]/.test(text)) return ''
  return text
}

/** Cached agent metadata may be a JSON string. */
function recordOf(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    if (!raw.trim().startsWith('{')) return null
    try { raw = JSON.parse(raw) } catch { return null }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null
}

/** `{agent, host, workspace?}`, or null when the message carries none. */
export function parseOrigin(raw: unknown): MessageOrigin | null {
  const record = recordOf(raw)
  const agent = label(record?.agent)
  const host = label(record?.host)
  if (!agent || !host) return null
  const workspace = label(record?.workspace)
  return { agent, host, ...(workspace ? { workspace } : {}) }
}

/** `{agent, host, expiresAt}`, or null when the lease cannot be read. */
export function parseClaim(raw: unknown): CardClaim | null {
  const record = recordOf(raw)
  const agent = label(record?.agent)
  const host = label(record?.host)
  const expiresAt = record?.expiresAt
  if (!agent || !host || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) return null
  return { agent, host, expiresAt }
}

/** True while the lease is in hand; an expired claim is never shown. */
export function claimActive(claim: CardClaim | null | undefined, now = Date.now()): claim is CardClaim {
  return !!claim && Number.isSafeInteger(claim.expiresAt) && claim.expiresAt > now
}

/** A newer lease replaces an older one; a stale report never replaces a live lease. */
export function mergeClaim(current: CardClaim | null | undefined, incoming: CardClaim | null | undefined, now = Date.now()): CardClaim | null {
  if (claimActive(incoming, now) && (!claimActive(current, now) || incoming.expiresAt >= current.expiresAt)) return incoming
  return claimActive(current, now) ? current : null
}

/** One agent's visible activity on a card: an agent plus the state it is in. */
export type AgentActivity = {
  agent: string
  host?: string
  workspace?: string
  state: CardStatus['state']
  /** True when a live lease, not a status event, produced it. */
  claimed: boolean
}

/**
 * The activity under a card. A final status event wins, because it closes the card;
 * otherwise a live lease outranks a non-final status, since the lease is what holds now.
 */
export function cardActivity(input: { claim?: CardClaim | null; status?: CardStatus }, now = Date.now()): AgentActivity | null {
  const fromStatus: AgentActivity | null = input.status
    ? {
        agent: input.status.agent || input.status.by,
        ...(input.status.host ? { host: input.status.host } : {}),
        ...(input.status.workspaceName ? { workspace: input.status.workspaceName } : {}),
        state: input.status.state,
        claimed: false
      }
    : null
  if (fromStatus && FINAL.has(fromStatus.state)) return fromStatus
  if (claimActive(input.claim, now)) return { agent: input.claim.agent, host: input.claim.host, state: 'working', claimed: true }
  return fromStatus
}

/** The status bar's line: the agent first, the machine while it works. */
export function activityText(activity: AgentActivity): string {
  const agent = activity.agent
  const here = activity.host ? ` · ${activity.host}` : ''
  switch (activity.state) {
    case 'working': return `${agent} 正在处理${here}`
    case 'stalled': return `${agent} 暂时没有进展${here}`
    case 'done': return `${agent} 已完成`
    case 'returned': return `${agent} 已完成，结果已发回`
    case 'unfinished': return `${agent} 未完成`
    case 'failed': return `${agent} 失败`
    case 'context': return `已作为上下文交给 ${agent}`
    case 'handled': return `${agent} 已处理`
    case 'received': return `${agent} 已收到`
  }
}

/** The machine, when the line itself does not already name it. */
export function activityHost(activity: AgentActivity | null): string | undefined {
  if (!activity?.host) return undefined
  return activityText(activity).includes(activity.host) ? undefined : activity.host
}

/** The tag above a message an agent sent: 我 · claude · remote-a. */
export function originText(origin: MessageOrigin, who: string): string {
  return [who, origin.agent, origin.workspace, origin.host].filter(Boolean).join(' · ')
}

/** The card's 处理中 chip, empty once the lease ran out. */
export function claimText(claim: CardClaim | null | undefined, now = Date.now()): string {
  return claimActive(claim, now) ? `${claim.agent} 处理中` : ''
}

/** What a confirmation dialog warns when the card is already taken. */
export function claimNotice(claim: CardClaim | null | undefined, now = Date.now()): string {
  return claimActive(claim, now) ? `已被 ${claim.agent} 领取` : ''
}

// ---------------------------------------------------------------------------
// 设置页: 给 agent 用

/** The copyable env block an agent CLI reads its configuration from. */
export function agentEnvSample(info: AgentSetupInfo): string {
  return [
    `PODPOST_BACKEND=${info.backend}`,
    `PODPOST_URL=${info.url}`,
    `PODPOST_AGENT=${info.agent}`,
    `PODPOST_HOST=${info.host}`,
    ...(info.workspace ? [`PODPOST_WORKSPACE=${info.workspace}`] : [])
  ].join('\n')
}

/** The two commands that show the panel's own view of the agent setup. */
export const AGENT_COMMANDS = ['podpost whoami', 'podpost inbox'] as const

/** One block: the env sample, a blank line, then the two commands. */
export function agentUsageSample(info: AgentSetupInfo): string {
  return `${agentEnvSample(info)}\n\n${AGENT_COMMANDS.join('\n')}`
}

/** The agent setup from the environment the worker runs in; env wins, host is the fallback. */
export function agentSetup(input: {
  backend: AgentSetupInfo['backend']
  url: string
  /** This machine's short name, used when PODPOST_HOST is unset. */
  host: string
  env: Record<string, string | undefined>
}): AgentSetupInfo {
  const agent = label(input.env.PODPOST_AGENT) || label(input.env.ORCA_AGENT) || 'claude'
  const host = label(input.env.PODPOST_HOST) || label(input.host) || 'localhost'
  const workspace = label(input.env.PODPOST_WORKSPACE)
  return { backend: input.backend, url: input.url, agent, host, ...(workspace ? { workspace } : {}) }
}

/** Where the CLI takes its token from; the token itself never reaches the page. */
export function agentTokenHint(_backend: AgentSetupInfo['backend']): string {
  return '登录后会自动同步 Podpost 账号。同一系统用户运行新版 MCP 即可使用。退出账号会删除本机同步文件。'
}
