import { t } from '../i18n'
// The Orca hierarchy, handoffs and the assign form. A tree push may arrive while a card
// is in hand; the model must not move under the drop targets, so pushes wait for the release.
import { defaultHandoffMode } from '../../card-text'
import type { CardHandoffInput, OrcaAgentsResult, ChatMessage, HandoffMode, OrcaHandoff, OrcaHost, OrcaTree, SharedCard } from '../../protocol'
import { AgentSelection, agentScope, workerScope, type AgentScope } from './agent-selection'
import { problem } from '../bridge'
import { assignSourceCard, cardFromPrompt, defaultAssignNote } from '../format'
import { buildTree, type TreeModel } from '../tree'
import type { Assign, AssignTarget, DeskState } from './core'

function handoffFields(input: CardHandoffInput): CardHandoffInput {
  const { threadId, card, kbSource, mode, autoSend } = input
  return { threadId, card, kbSource, mode, autoSend, note: input.note?.trim() || undefined,
    cardId: kbSource ? undefined : input.cardId, replyToPeer: kbSource ? input.replyToPeer : undefined }
}

export class OrcaStore {
  private pendingTree: OrcaTree | null = null

  constructor(private readonly core: DeskState) {}

  private catalogs = new Map<string, { result: OrcaAgentsResult; at: number }>()
  private catalogLoads = new Map<string, Promise<void>>()

  private catalogKey(scope: AgentScope) { return JSON.stringify([scope.environment, scope.worktree ?? '']) }
  agentsFor(scope: AgentScope) { return this.catalogs.get(this.catalogKey(scope))?.result }

  loadAgents(scope: AgentScope, force = false): Promise<void> {
    const key = this.catalogKey(scope), cached = this.catalogs.get(key), pending = this.catalogLoads.get(key)
    if (pending) return pending
    if (!force && cached && Date.now() - cached.at < 60000) return Promise.resolve()
    const load = this.core.request<OrcaAgentsResult>('orca.agents', { ...scope, ...(force && { force }) }, 35000)
      .then(result => {
        if (!Array.isArray(result?.agents)) throw Error(t('Orca 未返回已安装 Agent 列表'))
        this.catalogs.set(key, { result, at: Date.now() })
      })
      .catch(error => {
        const agents = cached?.result.agents ?? []
        this.catalogs.set(key, { result: { ...scope, agents, stale: !!agents.length, error: problem(error) }, at: Date.now() })
      })
      .finally(() => { this.catalogLoads.delete(key); this.core.update(() => {}) })
    this.catalogLoads.set(key, load)
    return load
  }

  treeModel(expandAll = false): TreeModel | null {
    return this.core.s.tree ? buildTree(this.core.s.tree, this.core.s.projectCollapsed, expandAll) : null
  }

  async loadTree(refresh = false): Promise<void> {
    if (this.core.s.treeBusy) return
    if (this.core.s.tree && !refresh) return
    this.core.update((s) => {
      s.treeBusy = true
      s.treeError = ''
    })
    try {
      const tree = await this.core.request<OrcaTree>('orca.tree', refresh ? { refresh: true } : {}, 30000)
      this.applyTree(tree)
    } catch (error) {
      this.core.update((s) => { s.treeError = problem(error) })
    } finally {
      this.core.update((s) => { s.treeBusy = false })
    }
  }

  /** The row to keep under the pointer across the next redraw. */
  anchor: { kind: 'project' | 'group'; key: string } | null = null

  toggleProject(key: string): void {
    this.anchor = { kind: 'project', key }
    const model = this.core.s.tree ? buildTree(this.core.s.tree, this.core.s.projectCollapsed) : null
    const row = model?.rows.find((entry) => entry.kind === 'project' && entry.entry.key === key)
    const open = row?.kind === 'project' ? row.open : true
    this.core.update((s) => { s.projectCollapsed = { ...s.projectCollapsed, [key]: open } })
  }

  expandProjects(keys: string[]): void {
    if (!keys.length) return
    this.anchor = { kind: 'group', key: 'unowned' }
    this.core.update((s) => {
      const next = { ...s.projectCollapsed }
      for (const key of keys) next[key] = false
      s.projectCollapsed = next
    })
  }

  async loadHandoffs(): Promise<void> {
    const owner = this.core.accountKey
    try {
      const { handoffs } = await this.core.request<{ handoffs: OrcaHandoff[] }>('orca.handoffs', undefined, 15000)
      if (owner === this.core.accountKey) this.core.update((s) => { s.handoffs = handoffs })
    } catch {
      // A worker without the bridge yet leaves the cards without a status bar.
    }
  }

  upsertHandoff(handoff: OrcaHandoff): void {
    this.core.update((s) => {
      const rest = s.handoffs.filter((item) => item.id !== handoff.id)
      s.handoffs = [handoff, ...rest].sort((left, right) => right.updatedAt - left.updatedAt)
    })
  }

  async handoffToBot(input: CardHandoffInput & {
    bot: string
    host: OrcaHost
    /** The chat picked in the bot's row; absent starts a new one. */
    chat?: string
  }): Promise<OrcaHandoff> {
    const handoff = await this.core.request<OrcaHandoff>('orca.handoffBot', {
      bot: input.bot,
      host: input.host,
      ...(input.chat ? { chat: input.chat } : {}),
      ...handoffFields(input)
    }, 60000)
    this.upsertHandoff(handoff)
    return handoff
  }

  async handoffAgent(input: CardHandoffInput & {
    handle: string
    workspaceName: string
    agent: string
    host: OrcaHost
  }): Promise<OrcaHandoff> {
    const handoff = await this.core.request<OrcaHandoff>('orca.handoffAgent', {
      handle: input.handle,
      workspaceName: input.workspaceName,
      agent: input.agent,
      host: input.host,
      ...handoffFields(input)
    }, 60000)
    this.upsertHandoff(handoff)
    return handoff
  }

  /** Whether Orca can carry a direct handoff now. The dialog asks before it opens, so a
   *  refused send never becomes a second confirmation. */
  async canHandoff(): Promise<{ ok: boolean; reason?: string }> {
    return this.core.request('orca.canHandoff', {}, 20000)
  }

  async startWorker(input: CardHandoffInput & {
    workspace: string
    workspaceName: string
    agent: string
    host?: OrcaHost
  }): Promise<OrcaHandoff> {
    const handoff = await this.core.request<OrcaHandoff>('orca.startWorker', {
      workspace: input.workspace,
      workspaceName: input.workspaceName,
      agent: input.agent,
      ...(input.host ? { host: input.host } : {}),
      ...handoffFields(input)
    }, 60000)
    this.upsertHandoff(handoff)
    return handoff
  }

  startAssign(
    to: string,
    options: {
      card?: SharedCard
      cardId?: string
      prompt?: string
      target?: AssignTarget
      source?: Assign['source']
    } = {}
  ): void {
    const original = options.source || options.card || options.prompt !== undefined ? undefined : this.core.chat.text(to)
    const form: Assign = {
      to,
      source: options.source,
      prompt: options.prompt ?? original ?? '',
      ...(original !== undefined ? { original } : {}),
      ...(options.card ? { card: options.card } : {}),
      ...(options.cardId ? { cardId: options.cardId } : {}),
      ...(options.target ? { target: options.target } : {}),
      agents: new AgentSelection(this.core),
      autoSend: !options.source,
      busy: false,
      error: ''
    }
    void form.agents.use(workerScope(form.target))
    this.core.update((s) => { s.assign = form })
    this.core.session.reportPresence()
    void this.loadTree()
  }

  updateAssign(change: Partial<Assign>): void {
    const form = this.core.s.assign
    if (!form) return
    if ('target' in change) void form.agents.use(workerScope(change.target))
    const resetMode = 'target' in change || 'card' in change
    this.core.update((s) => { s.assign = { ...form, ...(resetMode ? { mode: undefined } : {}), ...change } })
  }

  cancelAssign(): void {
    this.core.update((s) => { s.assign = null })
    this.core.session.confirm(true)
    this.core.session.reportPresence()
  }

  /** The colleague's latest message in the assign thread, if any. */
  private lastThreadMessage(peer: string): ChatMessage | undefined {
    return this.core.chat
      .thread(peer)
      .filter((item) => item.type !== 'system' && item.from === peer)
      .sort((left, right) => right.at - left.at)[0]
  }

  assignDestination(peer: string): string {
    return peer.startsWith('room:') ? this.core.rooms.list.find(room => room.id === peer.slice(5))?.name ?? peer : peer
  }

  /** The note sent when the form's own text is empty: the card or the thread decides. */
  assignFallback(form: Assign): string {
    if (form.source?.kind === 'kb') return t('请阅读这篇知识库文档。')
    const last = this.lastThreadMessage(form.to)
    return defaultAssignNote({
      ...(form.card ? { card: form.card } : {}),
      ...(last ? { last } : {}),
      peer: this.assignDestination(form.to)
    })
  }

  /** The note the form actually sends: its own text, or the default. */
  assignNote(form: Assign): string {
    return form.prompt.trim() || this.assignFallback(form)
  }

  assignMode(form: Assign): HandoffMode {
    if (form.source?.kind === 'kb') return form.autoSend ? 'process' : 'context'
    return form.mode ?? defaultHandoffMode(this.assignCard(form), form.target?.kind === 'agent' && !!form.target.handle)
  }

  assignCardId(form: Assign): string | undefined {
    if (form.source?.kind === 'kb') return undefined
    if (form.card) return form.cardId
    const last = this.lastThreadMessage(form.to)
    return last?.card ? last.id : undefined
  }

  assignReady(form: Assign): boolean {
    return !!form.target && !!this.assignNote(form) && (!workerScope(form.target) || !!form.agents.value) &&
      (form.source?.kind !== 'kb' || !form.autoSend || (!!form.to && form.to !== this.core.s.username && this.core.s.peers.includes(form.to)))
  }

  assignCard(form: Assign): SharedCard {
    if (form.source?.kind === 'kb') return form.source.card
    return assignSourceCard(form.card, this.lastThreadMessage(form.to)) ?? cardFromPrompt(form.prompt)
  }

  async submitAssign(): Promise<void> {
    const form = this.core.s.assign
    if (!form || form.busy || !this.assignReady(form)) return
    const target = form.target
    if (!target) return
    const mode = this.assignMode(form)
    const document = form.source?.kind === 'kb' ? form.source : undefined
    const kbSource = document?.kbSource
    const source: CardHandoffInput = {
      card: this.assignCard(form),
      ...(kbSource ? {
        kbSource, threadId: 'kb:' + JSON.stringify([kbSource.bankId, kbSource.docId]),
        replyToPeer: form.autoSend ? form.to : undefined
      } : { threadId: form.to, cardId: this.assignCardId(form) }),
      mode,
      note: document ? this.assignNote(form) : mode === 'context' ? form.prompt.trim() : this.assignNote(form),
      autoSend: form.autoSend
    }
    this.updateAssign({ busy: true, error: '' })
    try {
      let done = ''
      if (target.kind === 'bot') {
        await this.handoffToBot({
          bot: target.bot,
          host: target.host,
          ...(target.chat ? { chat: target.chat } : {}),
          ...source
        })
        done = target.chat ? t("已交给 bot {0} 的会话「{1}」", target.bot, target.chatTitle ?? target.chat) : t("已交给 bot {0}", target.bot)
      } else if (target.kind === 'agent') {
        let directError = ''
        if (target.handle) {
          // Direct mail needs a live sender terminal on this machine. Ask first so the one
          // click either goes direct or starts the worker, with the reason stated once.
          const ready = await this.canHandoff().catch((error: unknown) => ({ ok: false, reason: problem(error) }))
          if (this.core.s.assign?.agents !== form.agents) return
          if (ready.ok === false) {
            directError = ready.reason?.trim() || t('这台 Orca 上没有可用的身份终端')
          } else {
            try {
              await this.handoffAgent({
                handle: target.handle,
                workspaceName: target.workspaceName,
                agent: target.agent,
                host: target.host,
                ...source
              })
              done = t('已交给 {0}（{1}）', target.agent, target.workspaceName)
            } catch (error) {
              // Keep Orca's reason: the worker fallback is explained, not silent.
              directError = problem(error)
            }
          }
        }
        if (!done) {
          if (this.core.s.assign?.agents !== form.agents) return
          if (target.handle) {
            const fallback: AssignTarget = { kind: 'workspace', selector: target.workspace, name: target.workspaceName, host: target.host }
            this.updateAssign({ target: fallback, mode })
            await form.agents.use(agentScope(target.workspace, target.host))
            if (this.core.s.assign?.agents !== form.agents) return
          }
          const agent = form.agents.value
          if (!agent) throw Error((directError ? t('无法直达：') + directError + '。' : '') + t('请选择 Agent'))
          await this.startWorker({ workspace: target.workspace, workspaceName: target.workspaceName, agent, host: target.host, ...source })
          done = (directError ? t('无法直达（') + directError + '）；' : '') + t('已在「') + target.workspaceName + t('」启动 ') + agent + ' worker'
        }
      } else {
        await this.startWorker({
          workspace: target.selector,
          workspaceName: target.name,
          agent: form.agents.value,
          host: target.host,
          ...source
        })
        done = t('已在「{0}」启动 worker', target.name)
      }
      if (this.core.s.assign?.agents !== form.agents) return
      if (form.original && form.prompt === form.original && this.core.chat.text(form.to) === form.original) this.core.chat.type(form.to, '')
      this.cancelAssign()
      this.core.ui.toast(done)
      void this.loadHandoffs()
    } catch (error) {
      if (this.core.s.assign?.agents === form.agents) this.updateAssign({ busy: false, error: problem(error) })
    }
  }

  /** A tree push (or a manual load): keep the newest, never swap the model under a drag. */
  applyTree(tree: OrcaTree): void {
    const current = this.core.s.tree
    if (current && tree.at < current.at) return
    if (this.core.isHolding) {
      if (!this.pendingTree || tree.at >= this.pendingTree.at) this.pendingTree = tree
      return
    }
    this.core.update((s) => {
      s.tree = tree
      s.treeError = ''
    })
  }

  /** Applies a push that arrived during a drag. No notify: the caller is rendering. */
  flushTree(): boolean {
    const tree = this.pendingTree
    if (!tree) return false
    this.pendingTree = null
    const current = this.core.s.tree
    if (current && tree.at < current.at) return false
    this.core.update((s) => {
      s.tree = tree
      s.treeError = ''
    }, false)
    return true
  }
}
