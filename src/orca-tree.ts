// The Orca hierarchy: bot → project → workspace → agent, from `bot`/`repo`/`worktree`
// lists plus the slow `worktree ps` activity pass. See docs/orca-bridge-probe.md.
import type { OrcaAgentNode, OrcaBotChat, OrcaBotNode, OrcaHost, OrcaProjectNode, OrcaTree, OrcaWorkspaceNode } from './protocol'
import type { OrcaCli } from './orca-bridge'

/** `worktree ps` reads agent state across every workspace; the owner measured ~7s remote. */
const PS_TIMEOUT_MS = 60_000
/** `bot chats` is one quick read per bot; a dead remote must not hold the tree. */
const CHATS_TIMEOUT_MS = 10_000
/** The assembled tree; 30s keeps a panel refresh cheap while `worktree ps` refreshes. */
const TREE_TTL_MS = 30_000
/** `bot`, `repo` and `worktree` lists change rarely: 5 minutes between reads. */
export const LIST_TTL_MS = 5 * 60_000
const LOCAL: OrcaHost = { kind: 'local' }

type Rec = Record<string, unknown>
const rec = (value: unknown): Rec | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : null)
const recs = (value: unknown): Rec[] => (Array.isArray(value) ? value.map(rec).filter((item): item is Rec => item !== null) : [])
const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

// ── Tree ─────────────────────────────────────────────────────────────────────

export type TreeInput = {
  bots: { raw: Rec; host: OrcaHost; chats?: Rec[] }[]
  /** `repo list` rows: every project on the host, with or without any activity. */
  projects: { raw: Rec; host: OrcaHost }[]
  /** `worktree list` rows (every workspace, not just the last 7 days), plus any `worktree ps`
   *  row it does not list (a bot home folder); `activity` is that workspace's ps entry. */
  workspaces: { raw: Rec; host: OrcaHost; activity?: Rec }[]
  unreachable: string[]
  /** Identity home selector: the bot whose home it is gets `self`. */
  home: string
  at: number
}

const hostKey = (host: OrcaHost) => (host.kind === 'local' ? 'local' : `env:${host.environment}`)
const hostLabel = (host: OrcaHost) => (host.kind === 'local' ? 'local' : host.environment)

function agentState(state: string): OrcaAgentNode['state'] {
  if (state === 'working' || state === 'blocked' || state === 'waiting' || state === 'done') return state
  return state === 'permission' ? 'blocked' : 'idle'
}

function toAgent(raw: Rec, host: OrcaHost): OrcaAgentNode {
  const address = str(raw.address)
  const title = str(raw.taskTitle) || str(raw.conversationName)
  return {
    agent: str(raw.agentType) || str(raw.agent) || 'unknown',
    state: agentState(str(raw.state)),
    ...(title ? { title } : {}),
    // Only a local terminal handle can take terminal typing.
    terminalId: host.kind === 'local' && address.startsWith('term_') ? address : null,
    // The same address is an orchestration mailbox for most agents (orca_session_id:…).
    ...(/^(orca_session_id:|term_)/.test(address) ? { handle: address } : {}),
    worker: /structworker/.test(`${address} ${str(raw.paneKey)}`)
  }
}

/** A workspace row merged with its ps row; the ps row wins on activity fields. `repoKind` covers
 *  a `worktree list` row, which carries no `workspaceKind` of its own. */
function toWorkspace(raw: Rec, host: OrcaHost, repoKind: string): OrcaWorkspaceNode | null {
  const id = str(raw.worktreeId) || str(raw.id)
  if (!id) return null
  const path = str(raw.path)
  const kind = str(raw.workspaceKind) || repoKind
  return {
    selector: `id:${id}`,
    host,
    name: str(raw.displayName) || path.split('/').pop() || id,
    branch: str(raw.branch).replace(/^refs\/heads\//, '') || null,
    path,
    kind: kind.startsWith('folder') ? 'folder' : 'worktree',
    agents: recs(raw.agents).map((agent) => toAgent(agent, host))
  }
}

/** One project's workspaces on one host, split by the bot that claimed them in `worktree ps`. */
type ProjectBucket = {
  host: OrcaHost
  id: string | null
  name: string
  /** bot name → its workspaces, in tree order. */
  claimed: Map<string, OrcaWorkspaceNode[]>
  /** Workspaces no bot claimed. */
  free: OrcaWorkspaceNode[]
}

function toChat(raw: Rec): OrcaBotChat | null {
  const id = str(raw.id)
  return id ? { id, title: str(raw.title) || '未命名会话', home: raw.home === true } : null
}

/** A bot's Home chat: the `home: true` row `bot chats` marks, else its first chat — new
 *  Orca versions may drop the flag, and the first row is the Home chat they print. */
export function homeChat(chats: OrcaBotChat[]): OrcaBotChat | null {
  return chats.find(chat => chat.home) ?? chats[0] ?? null
}

/** bot → project → workspace → agent. `repo list` gives every project its skeleton; `worktree ps`
 *  decides which bot owns a workspace and what runs in it. A project no bot claimed — or one with
 *  unclaimed workspaces — goes to `unowned`; a remote host's name carries its environment. */
export function buildTree(input: TreeInput): OrcaTree {
  const bots = new Map<string, OrcaBotNode>()
  for (const { raw, host, chats: rawChats } of input.bots) {
    const name = str(raw.name)
    if (!name || bots.has(`${hostKey(host)}|${name}`)) continue
    const purpose = str(raw.specialty)
    const chats = (rawChats ?? []).map(toChat).filter((chat): chat is OrcaBotChat => chat !== null)
    bots.set(`${hostKey(host)}|${name}`, {
      name,
      ...(purpose ? { purpose } : {}),
      agent: str(raw.agent) || 'unknown',
      host,
      self: false,
      projects: [],
      ...(chats.length ? { chats } : {})
    })
  }
  const buckets = new Map<string, ProjectBucket>()
  const order: ProjectBucket[] = []
  const repoKind = new Map<string, string>()
  const bucket = (host: OrcaHost, id: string | null, name: string): ProjectBucket => {
    const key = `${hostKey(host)}|${id ?? ''}`
    let found = buckets.get(key)
    if (!found) {
      found = { host, id, name, claimed: new Map(), free: [] }
      buckets.set(key, found)
      order.push(found)
    }
    return found
  }
  for (const { raw, host } of input.projects) {
    const id = str(raw.id) || null
    const found = bucket(host, id, str(raw.displayName) || str(raw.path).split('/').pop() || id || '文件夹')
    if (id) repoKind.set(`${hostKey(host)}|${id}`, str(raw.kind))
  }
  const selfHome = input.home.replace(/^id:/, '')
  for (const { raw: listed, host, activity } of input.workspaces) {
    const raw = activity ? { ...listed, ...activity } : listed
    const repoId = str(raw.projectId).replace(/^repo:/, '') || str(raw.repoId)
    const known = repoId ? buckets.get(`${hostKey(host)}|${repoId}`) : undefined
    const folder = str(raw.workspaceKind).startsWith('folder')
    // A folder workspace that is no listed repo (a bot home) groups under the folder bucket.
    const id = known ? known.id : folder || !repoId ? null : repoId
    const node = toWorkspace(raw, host, known ? repoKind.get(`${hostKey(host)}|${repoId}`) ?? '' : '')
    if (!node) continue
    const bot = bots.get(`${hostKey(host)}|${str(raw.bot)}`)
    if (bot && host.kind === 'local' && raw.botHome === true && str(raw.worktreeId) === selfHome) bot.self = true
    const target = bucket(host, id, known?.name ?? (id ? str(raw.repo) || id : '文件夹'))
    if (!bot) target.free.push(node)
    else target.claimed.set(bot.name, [...(target.claimed.get(bot.name) ?? []), node])
  }
  const unowned: OrcaProjectNode[] = []
  for (const item of order) {
    for (const [botName, workspaces] of item.claimed) bots.get(`${hostKey(item.host)}|${botName}`)!.projects.push({ id: item.id, name: item.name, workspaces })
    if (item.claimed.size > 0 && item.free.length === 0) continue
    const name = item.host.kind === 'remote' ? `${item.name} · ${item.host.environment}` : item.name
    unowned.push({ id: item.id, name, workspaces: item.free })
  }
  return { bots: [...bots.values()], unowned, unreachable: [...new Set(input.unreachable)], at: input.at }
}

function botHost(raw: Rec): OrcaHost {
  const server = rec(raw.server)
  const environment = str(server?.on) || str(server?.name)
  return environment ? { kind: 'remote', environment } : LOCAL
}

/** One host's rows before activity: the skeleton the first answer is built from. */
type BotRow = { raw: Rec; host: OrcaHost; chats?: Rec[] }

type HostRows = {
  host: OrcaHost
  bots: BotRow[]
  projects: { raw: Rec; host: OrcaHost }[]
  workspaces: { raw: Rec; host: OrcaHost }[]
  /** False only when both `bot list` and `repo list` failed: the machine did not answer. */
  reachable: boolean
}

type TreeSkeleton = {
  hosts: HostRows[]
  /** `worktree ps` rows per host, keyed by hostKey; empty until the activity pass lands. */
  activity: Map<string, Rec[]>
  unreachable: string[]
  at: number
}

/** Fetches the tree from the CLI, cached for 30s; concurrent asks share one fetch. The first
 *  answer is the skeleton (`bot list` + `repo list` + `worktree list`, all fast); `worktree ps`
 *  is the slow query, so it lands later and refreshes the cache in place. */

/** Raw rows per host, kept between loads; `at` is when the lists were read. */
type HostLists = {
  at: number
  bots: Rec | null
  projects: Rec[]
  workspaces: Rec[]
  /** False only when both `bot list` and `repo list` failed: this host did not answer. */
  reachable: boolean
}

/** A default export is not used here; the class is wired by OrcaBridge. */
export class OrcaTreeSource {
  private cached: OrcaTree | null = null
  private pending: Promise<OrcaTree> | null = null
  private skeleton: TreeSkeleton | null = null
  private fill: Promise<void> = Promise.resolve()
  /** `bot`/`repo`/`worktree` rows per host, cached for LIST_TTL_MS. */
  private readonly lists = new Map<string, HostLists>()
  /** `bot chats` rows per host+bot, cached for LIST_TTL_MS. */
  private readonly chats = new Map<string, { at: number; rows: Rec[] }>()
  private environments: { at: number; doc: Rec | null } | null = null

  constructor(
    private readonly cli: OrcaCli,
    private readonly home: string,
    private readonly now: () => number,
    private readonly log: (message: string) => void = () => {},
    /** Called when background activity lands, so the panel can repaint from the cache. */
    private readonly onChanged: (tree: OrcaTree) => void = () => {}
  ) {}

  get(refresh = false): Promise<OrcaTree> {
    if (!refresh && this.cached && this.now() - this.cached.at < TREE_TTL_MS) return Promise.resolve(this.cached)
    this.pending ??= this.load(refresh).finally(() => (this.pending = null))
    return this.pending
  }

  /** Re-reads activity only, reusing the 5-minute list cache (an agent status changed). */
  refreshActivity(): Promise<OrcaTree> {
    this.pending ??= this.load(false).finally(() => (this.pending = null))
    return this.pending
  }

  /** Resolves when the activity pass that follows the current skeleton has landed. */
  activitySettled(): Promise<void> {
    return this.fill
  }

  private async load(refreshLists: boolean): Promise<OrcaTree> {
    const [local, envDoc] = await Promise.all([
      this.listHost(LOCAL, refreshLists),
      this.environmentList(refreshLists)
    ])
    const environments = new Set<string>()
    for (const raw of recs(envDoc?.environments)) {
      const name = str(raw.name)
      if (name) environments.add(name)
    }
    // The local bot list names each remote bot's server, and lists servers it could not
    // reach; either may know an environment that `environment list` missed.
    for (const raw of recs(local.bots?.bots)) {
      const server = rec(raw.server)
      const environment = str(server?.on) || str(server?.name)
      if (environment) environments.add(environment)
    }
    const unreachableNames: string[] = []
    for (const item of Array.isArray(local.bots?.unreachable) ? local.bots.unreachable : []) {
      const value = rec(item)
      const name = typeof item === 'string' ? item.trim() : str(value?.name) || str(value?.environment)
      if (name) {
        environments.add(name)
        unreachableNames.push(name)
      }
    }
    const hosts = [this.rowsOf(LOCAL, local)]
    for (const name of environments) {
      const host: OrcaHost = { kind: 'remote', environment: name }
      hosts.push(this.rowsOf(host, await this.listHost(host, refreshLists)))
    }
    // Cached chats ride on the first answer; a missing list fills in behind it.
    if (!refreshLists) this.cachedChats(hosts)
    const skeleton: TreeSkeleton = {
      hosts,
      activity: new Map(),
      unreachable: hosts.flatMap((host) => (host.host.kind === 'remote' && !host.reachable ? [host.host.environment] : [])),
      at: this.now()
    }
    this.skeleton = skeleton
    const tree = this.build(skeleton)
    this.cached = tree
    this.fill = Promise.all([this.fillActivity(skeleton), this.fillChats(skeleton)]).then(() => {})
    return tree
  }

  /** Runs one command: a failure is logged and answered with null, never failing its host. */
  private async attempt(host: OrcaHost, args: string[], timeoutMs?: number): Promise<Rec | null> {
    try {
      return await this.cli.run(args, { remote: host.kind === 'remote', ...(timeoutMs ? { timeoutMs } : {}) })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.log(`orca tree: ${hostLabel(host)} ${args.slice(0, 2).join(' ')} failed: ${reason}`)
      return null
    }
  }

  /** `bot list`, `repo list` and `worktree list` for one host, cached for LIST_TTL_MS. */
  private async listHost(host: OrcaHost, refresh: boolean): Promise<HostLists> {
    const key = hostKey(host)
    const cached = this.lists.get(key)
    if (!refresh && cached && this.now() - cached.at < LIST_TTL_MS) return cached
    const environment = host.kind === 'remote' ? ['--environment', host.environment] : []
    const [botList, repoList, worktreeList] = await Promise.all([
      this.attempt(host, ['bot', 'list', ...environment]),
      this.attempt(host, ['repo', 'list', ...environment]),
      this.attempt(host, ['worktree', 'list', '--limit', '500', ...environment])
    ])
    const lists: HostLists = {
      at: this.now(),
      bots: botList,
      projects: recs(repoList?.repos),
      workspaces: recs(worktreeList?.worktrees),
      reachable: botList !== null || repoList !== null
    }
    this.lists.set(key, lists)
    return lists
  }

  /** `environment list` names paired servers that have no bot yet; cached like the lists. */
  private async environmentList(refresh: boolean): Promise<Rec | null> {
    const cached = this.environments
    if (!refresh && cached && this.now() - cached.at < LIST_TTL_MS) return cached.doc
    const doc = await this.attempt(LOCAL, ['environment', 'list'])
    this.environments = { at: this.now(), doc }
    return doc
  }

  private rowsOf(host: OrcaHost, lists: HostLists): HostRows {
    return {
      host,
      // The local list also carries every remote bot, each naming its server; a remote list's
      // own bots carry no server, so they belong to the host queried.
      bots: recs(lists.bots?.bots).map((raw) => ({ raw, host: host.kind === 'local' ? botHost(raw) : host })),
      projects: lists.projects.map((raw) => ({ raw, host })),
      workspaces: lists.workspaces.map((raw) => ({ raw, host })),
      reachable: lists.reachable
    }
  }

  /** Attaches cached `bot chats` rows so a later answer carries them without a fetch. */
  private cachedChats(hosts: HostRows[]): void {
    for (const host of hosts) {
      for (const bot of host.bots) {
        const key = `${hostKey(bot.host)}|${str(bot.raw.name)}`
        const cached = this.chats.get(key)
        if (cached && this.now() - cached.at < LIST_TTL_MS) bot.chats = cached.rows
      }
    }
  }

  /** One bot's chats, from the cache or a single `bot chats`; null when the read failed.
   *  A handoff resolves its target chat this way rather than waiting for a whole tree. */
  async chatsOf(host: OrcaHost, bot: string): Promise<OrcaBotChat[] | null> {
    const name = str(bot)
    if (!name) return null
    const key = `${hostKey(host)}|${name}`
    const cached = this.chats.get(key)
    if (cached && this.now() - cached.at < LIST_TTL_MS) return cached.rows.map(toChat).filter((chat): chat is OrcaBotChat => chat !== null)
    const environment = host.kind === 'remote' ? ['--environment', host.environment] : []
    const doc = await this.attempt(host, ['bot', 'chats', '--bot', name, ...environment], CHATS_TIMEOUT_MS)
    const rows = recs(doc?.chats)
    if (doc === null) return null
    this.chats.set(key, { at: this.now(), rows })
    return rows.map(toChat).filter((chat): chat is OrcaBotChat => chat !== null)
  }

  /** The chat lists behind the skeleton: one `bot chats` per bot, cached like the lists, and
   *  merged into the cache when its skeleton is current. A bot whose list is known (even empty)
   *  is skipped, so a status refresh never re-reads them. */
  private fillChats(skeleton: TreeSkeleton): Promise<void> {
    const wanted = new Map<string, BotRow>()
    for (const host of skeleton.hosts) {
      for (const bot of host.bots) {
        const name = str(bot.raw.name)
        const key = `${hostKey(bot.host)}|${name}`
        if (name && bot.chats === undefined && !wanted.has(key)) wanted.set(key, bot)
      }
    }
    if (!wanted.size) return Promise.resolve()
    return Promise.all(
      [...wanted.entries()].map(async ([key, bot]) => {
        const name = str(bot.raw.name)
        const environment = bot.host.kind === 'remote' ? ['--environment', bot.host.environment] : []
        const doc = await this.attempt(bot.host, ['bot', 'chats', '--bot', name, ...environment], CHATS_TIMEOUT_MS)
        const rows = recs(doc?.chats)
        bot.chats = rows
        this.chats.set(key, { at: this.now(), rows })
      })
    )
      .then(() => {
        if (this.skeleton !== skeleton) return
        this.cached = this.build(skeleton)
        this.onChanged(this.cached)
      })
      .catch((error) => this.log(`orca tree chats: ${error instanceof Error ? error.message : String(error)}`))
  }

  /** The slow pass: `worktree ps` per host, merged into the cache when its skeleton is current. */
  private fillActivity(skeleton: TreeSkeleton): Promise<void> {
    return Promise.all(
      skeleton.hosts.map(async ({ host }) => {
        const environment = host.kind === 'remote' ? ['--environment', host.environment] : []
        const listed = await this.attempt(host, ['worktree', 'ps', '--since', '7d', ...environment], PS_TIMEOUT_MS)
        // Local ps also lists paired-server rows (hostId runtime:…); those come from their own
        // environment query instead.
        const rows = recs(listed?.worktrees).filter((raw) => host.kind === 'remote' || (str(raw.hostId) || 'local') === 'local')
        skeleton.activity.set(hostKey(host), rows)
      })
    )
      .then(() => {
        if (this.skeleton !== skeleton) return
        this.cached = this.build(skeleton)
        this.onChanged(this.cached)
      })
      .catch((error) => this.log(`orca tree activity: ${error instanceof Error ? error.message : String(error)}`))
  }

  private build(skeleton: TreeSkeleton): OrcaTree {
    const workspaces: TreeInput['workspaces'] = []
    for (const host of skeleton.hosts) {
      const activity = new Map<string, Rec>()
      for (const raw of skeleton.activity.get(hostKey(host.host)) ?? []) activity.set(str(raw.worktreeId), raw)
      const seen = new Set<string>()
      for (const { raw } of host.workspaces) {
        const id = str(raw.id)
        seen.add(id)
        const used = activity.get(id)
        workspaces.push({ raw, host: host.host, ...(used ? { activity: used } : {}) })
      }
      // A ps row no list row carries (a bot home folder) is still a workspace.
      for (const [id, used] of activity) if (!seen.has(id)) workspaces.push({ raw: used, host: host.host, activity: used })
    }
    return buildTree({
      bots: skeleton.hosts.flatMap((host) => host.bots),
      projects: skeleton.hosts.flatMap((host) => host.projects),
      workspaces,
      unreachable: skeleton.unreachable,
      home: this.home,
      at: skeleton.at
    })
  }
}
