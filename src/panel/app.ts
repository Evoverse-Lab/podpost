import { initLocale, t } from './i18n'
// The panel shell: owns the store, the drag controller and the redraw loop.
import { contextText, defaultHandoffMode } from '../card-text'
import { podpostMark } from './brand'
import { roomScrollTop, type RoomScrollState } from './scroll'
import type { OrcaBotNode, PublicTarget } from '../protocol'
import { clear, h, icon, isComposing } from './dom'
import type { FrameApi } from './bridge'
import { agentScope, AgentSelection } from './state/agent-selection'
import { DragController } from './drag'
import { availableTabs, nextPrimaryTab, type Conversation } from './state/conversations'
import { contactsView, messagesView } from './views/conversations'
import { credentialsBanner, inlineNotice, upgradeBanner } from './views/notice'
import { welcomeView } from './views/account-connection'
import { archiveDialog } from './views/archive'
import { positionMenu } from './views/menu'
import { agentHandoffSpec, botHandoffSpec, dragClaimNotice, resolveDrop, selectedMode, terminalSpec, withClaimHint, workerPickerSpec, workerStartSpec } from './handoff'
import { homeChat } from '../orca-tree'
import { dialogView, toastView } from './pieces'
import { rowHost, type AgentEntry, type WorkspaceEntry } from './tree'
import { DeskState } from './state'
import { STYLES } from './styles'
import type { AppContext, DragCard, DropTarget } from './types'
import { assignView } from './views/assign'
import { groupFormView, roomView } from './views/rooms'
import { dropSheet } from './views/drop'
import { threadView } from './views/chat'
import { cardEditor } from './views/editor'
import { kbView } from './views/kb'
import { reviewView } from './views/review'
import { settingsView } from './views/settings'

type ScrollState = { top: number; fromBottom: number; room?: RoomScrollState & { anchor?: { id: string; offset: number } } }

export class App implements AppContext {
  readonly store: DeskState
  readonly drag: DragController
  private root: HTMLElement | null = null
  private composing = false
  private pendingRender = false
  /** A navigation or an unfold the person asked for by holding during a drag: it may
   *  redraw mid-drag, because the drag controller keeps the card and the ghost. */
  private dragRedraw = false
  private frame: FrameApi

  constructor(frame: FrameApi) {
    this.frame = frame
    this.store = new DeskState(frame.plugin, () => this.render(), () => this.drag.holding)
    this.drag = new DragController({
      sheet: () => document.querySelector<HTMLElement>('[data-sheet="drop"]'),
      layer: () => this.root,
      onDrop: (payload, target) => this.drop(payload, target),
      onNav: (zone) => this.navigate(zone),
      onExpand: (zone) => this.expand(zone),
      onCancel: () => this.render()
    })
  }

  async start(): Promise<void> {
    initLocale(this.frame.locale)
    const style = document.createElement('style')
    style.textContent = STYLES
    document.head.append(style)
    document.title = 'Podpost'
    document.body.replaceChildren()
    const root = h('div', { class: 'desk' })
    document.body.append(root)
    this.root = root
    this.root.addEventListener('compositionstart', () => { this.composing = true })
    this.root.addEventListener('compositionend', () => {
      this.composing = false
      if (this.pendingRender) this.render()
    })
    this.root.addEventListener('input', (event) => {
      if (isComposing(event)) this.composing = true
    })
    this.root.addEventListener('click', (event) => {
      const link = (event.target as HTMLElement | null)?.closest<HTMLAnchorElement>('a[data-url]')
      if (!link) return
      event.preventDefault()
      this.openLink(link.dataset.url ?? '')
    })
    document.addEventListener('click', event => {
      if (this.store.ui.menu && !(event.target as Element)?.closest('[data-menu]')) {
        this.store.ui.menu = ''
        this.render()
      }
    })
    root.addEventListener('scroll', () => positionMenu(root), true)
    window.addEventListener('resize', () => positionMenu(root))
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.store.ui.menu) {
        const key = this.store.ui.menu
        this.store.ui.menu = ''
        this.render()
        root.querySelector<HTMLElement>(`[data-menu="${CSS.escape(key)}"] > button`)?.focus()
        return
      }
      if (event.key === 'Escape' && this.store.s.dialog) this.store.ui.closeDialog()
      else if (event.key === 'Escape' && this.store.rooms.archives.active)
        this.store.rooms.archives.cancel(this.store.rooms.archives.active)
    })
    document.addEventListener('visibilitychange', () => {
      this.store.session.setVisible(document.visibilityState !== 'hidden')
    })
    this.store.session.setVisible(true)
    this.store.setup()
    window.setInterval(() => {
      if (this.store.session.isVisible) void this.store.rooms.refresh(true)
    }, 60000)
    this.render()
  }

  toast(text: string, tone: 'ok' | 'error' = 'ok'): void {
    this.store.ui.toast(text, tone)
  }

  openLink(url: string): void {
    if (!/^https?:\/\//i.test(url)) return
    void this.frame.host?.call('shell.openExternal', { url }).catch((error: unknown) => {
      this.toast(error instanceof Error ? error.message : String(error), 'error')
    })
  }

  confirmSendCard(payload: DragCard, peer: string): void {
    const id = crypto.randomUUID()
    this.store.ui.ask({
      title: t('发送卡片'),
      body: t("把《{0}》发给 {1}？发送后会实时通知对方。", payload.card.title, peer),
      confirmLabel: t('发送'),
      run: async () => {
        await this.store.chat.sendCard(peer, payload.card, id)
        this.toast(t("已发送给 {0}", peer))
      }
    })
  }

  /** Goes back a page at the person's request, possibly while a card is in hand. */
  private navigate(zone: HTMLElement): void {
    this.redrawDuringDrag(zone)
  }

  /** Unfolds a folded group under the held pointer, keeping the card in hand. */
  private expand(zone: HTMLElement): void {
    this.redrawDuringDrag(zone)
  }

  /** Runs the header's own click through the drag guard. The drag controller keeps the
   *  ghost and the payload; only the re-drawn targets need refreshing. */
  private redrawDuringDrag(zone: HTMLElement): void {
    this.dragRedraw = true
    try {
      zone.click()
    } finally {
      this.dragRedraw = false
    }
    // Only a hold keeps the drag alive; a release has already ended it.
    if (this.drag.dragging) this.drag.afterRedraw()
  }

  private drop(payload: DragCard, target: DropTarget): void {
    if (target.kind === 'room') {
      const room = this.store.rooms.list.find(item => item.id === target.roomId && !item.dissolvedAt)
      if (!room) return
      const id = crypto.randomUUID()
      this.store.ui.ask({ roomId: room.id, title: t('转发卡片'), body: t('把《') + payload.card.title + t('》发给「') + room.name + '」？',
        confirmLabel: t('发送'), run: () => this.store.rooms.forward(room, payload.card, id) })
      return
    }
    const action = resolveDrop(this.store.orca.treeModel(), target)
    if (!action) {
      this.toast(t('这个目标已经不在了'), 'error')
      return
    }
    if (action.kind === 'peer') {
      // A dropped card goes through the same confirmation as a peer drop.
      this.confirmSendCard(payload, action.peer)
      return
    }
    if (action.kind === 'picker') {
      this.openWorkerPicker(payload)
      return
    }
    if (action.kind === 'bot') {
      this.confirmBotHandoff(payload, action.bot)
      return
    }
    if (action.kind === 'workspace') {
      this.confirmWorkerStart(payload, action.entry)
      return
    }
    this.confirmAgentHandoff(payload, action.entry)
  }

  /** A specific agent row: hand off through Orca when it has a handle and Orca can carry
   *  the mail, otherwise start a worker on its workspace. The confirmation asks
   *  first, so an unavailable direct path is stated once instead of failing into a second
   *  dialog. */
  async confirmAgentHandoff(payload: DragCard, entry: AgentEntry): Promise<void> {
    const { agent, workspace } = entry
    const handle = agent.handle
    const ownerKey = this.store.key(payload.threadId)
    const host = rowHost(workspace, entry.bot)
    const terminalId = agent.terminalId
    const label = `${workspace.name} / ${agent.agent}`
    const notice = this.claimWarning(payload)
    // Orca needs a live terminal or chat agent on this machine to receive replies; a closed
    // identity tab makes every direct send fail. Check before asking, not after.
    let unavailable = ''
    if (handle) {
      const ready = await this.store.orca.canHandoff().catch((error: unknown) => ({
        ok: false,
        reason: error instanceof Error ? error.message : String(error)
      }))
      if (ready.ok === false) unavailable = ready.reason?.trim() || t('这台 Orca 上没有可用的身份终端')
    }
    if (this.store.key(payload.threadId) !== ownerKey) return
    const direct = !!handle && !unavailable
    const agents = new AgentSelection(this.store)
    const scope = agentScope(workspace.selector, host)
    if (!direct) void agents.use(scope)
    const start = async () => {
      const chosen = agents.value
      if (!chosen) throw Error(t('请选择 Agent'))
      await this.store.orca.startWorker({ workspace: workspace.selector, workspaceName: workspace.name, agent: chosen, host,
        threadId: payload.threadId, card: payload.card, cardId: payload.messageId, ...this.handoffOptions() })
      this.toast(t('已在「') + workspace.name + t('」启动 ') + chosen + ' worker')
    }
    const terminal = terminalId ? { runSecondary: async () => this.confirmCardToTerminal(payload, terminalId, label, { agent: agent.agent, workspaceName: workspace.name, host: host.kind === 'remote' ? host.environment : undefined }) } : {}
    this.store.ui.ask({
      agents: direct ? undefined : agents,
      ...withClaimHint(agentHandoffSpec(payload.card.title, agent.agent, workspace.name, payload.threadId, direct, !!terminalId, defaultHandoffMode(payload.card, direct), unavailable), notice),
      run: async () => {
        if (!direct) {
          await start()
          return
        }
        const dialog = this.store.s.dialog
        try {
          await this.store.orca.handoffAgent({
            handle: handle!,
            workspaceName: workspace.name,
            agent: agent.agent,
            host,
            threadId: payload.threadId,
            card: payload.card,
            ...(payload.messageId ? { cardId: payload.messageId } : {}),
            ...this.handoffOptions()
          })
          this.toast(t("已交给 {0}（{1}）", agent.agent, workspace.name))
        } catch (error) {
          if (this.store.s.dialog !== dialog) return
          const options = this.handoffOptions()
          await agents.use(scope)
          if (this.store.s.dialog !== dialog) return
          const reason = error instanceof Error ? error.message : String(error)
          if (agents.value) {
            await start()
            this.toast(t('直达失败：') + reason + t('；已改为起 ') + agents.value + ' worker')
            return
          }
          const spec = agentHandoffSpec(payload.card.title, agent.agent, workspace.name, payload.threadId, false, !!terminalId, options.mode, reason)
          this.store.ui.ask({ ...withClaimHint(spec, notice), toggle: { label: spec.toggle!.label, checked: options.autoSend },
            agents, run: start, ...terminal })
        }
      },
      ...terminal
    })
  }

  private handoffOptions() {
    const dialog = this.store.s.dialog
    return { mode: selectedMode(dialog?.fields), autoSend: dialog?.toggle?.checked ?? true }
  }

  /** The warning a handoff dialog shows when an agent already holds the card. */
  private claimWarning(payload: DragCard): string | undefined {
    return dragClaimNotice(this.store.s.messages, payload.messageId)
  }

  /** Hands the card to one bot, with Orca tracking the handoff. The card goes to the bot's
   *  Home chat — the conversation it already runs in — never to a freshly started one. */
  confirmBotHandoff(payload: DragCard, bot: OrcaBotNode): void {
    const home = bot.chats ? homeChat(bot.chats) : null
    this.store.ui.ask({
      ...withClaimHint(
        botHandoffSpec(payload.card.title, bot.name, payload.threadId, home ? { title: home.title, home: home.home } : undefined),
        this.claimWarning(payload)
      ),
      run: async () => {
        // The chat is left out on purpose: the bridge reads `bot chats` and resolves the Home
        // chat itself, so a stale panel tree can never pin the card to a vanished chat.
        await this.store.orca.handoffToBot({
          bot: bot.name,
          host: bot.host,
          threadId: payload.threadId,
          card: payload.card,
          ...(payload.messageId ? { cardId: payload.messageId } : {}),
          ...this.handoffOptions()
        })
        this.toast(home ? t("已交给 bot {0} 的{1}「{2}」", bot.name, home.home ? t('主对话') : t('会话'), home.title) : t("已交给 bot {0}", bot.name))
      }
    })
  }

  confirmWorkerStart(payload: DragCard, entry: WorkspaceEntry): void {
    this.askWorker(payload, [entry], false)
  }

  openWorkerPicker(payload: DragCard): void {
    const entries = this.store.orca.treeModel(true)?.workspaces ?? []
    if (!entries.length) {
      this.toast(t('还没拿到工作区，先刷新 Orca 层级'), 'error')
      void this.store.orca.loadTree(true)
      return
    }
    this.askWorker(payload, entries, true)
  }

  private askWorker(payload: DragCard, entries: WorkspaceEntry[], pickWorkspace: boolean) {
    const previous = pickWorkspace ? this.store.s.assign?.agents : undefined
    const agents = new AgentSelection(this.store, previous)
    const scopeOf = ({ workspace, bot }: WorkspaceEntry) => agentScope(workspace.selector, rowHost(workspace, bot))
    const selected = entries.find(entry => {
      const scope = scopeOf(entry)
      return scope.environment === previous?.scope?.environment && scope.worktree === previous.scope.worktree
    })
    const ordered = selected ? [selected, ...entries.filter(entry => entry !== selected)] : entries
    let entry = ordered[0]!
    const useWorkspace = (index: string) => {
      entry = ordered[Number(index)]!
      void agents.use(scopeOf(entry))
    }
    useWorkspace('0')
    const options = ordered.map((entry, index) => {
      const { environment } = scopeOf(entry)
      const label = [environment === 'local' ? t('本机') : environment, entry.bot?.name, entry.workspace.name].filter(Boolean).join(' / ')
      return { value: String(index), label }
    })
    const spec = pickWorkspace ? workerPickerSpec(payload.card.title, payload.threadId, options)
      : workerStartSpec(payload.card.title, entry.workspace.name, payload.threadId)
    this.store.ui.ask({ ...withClaimHint(spec, this.claimWarning(payload)), agents, onWorkspace: useWorkspace,
      run: async () => {
        const agent = agents.value
        if (!agent) throw Error(t('请选择 Agent'))
        const { workspace, bot } = entry
        await this.store.orca.startWorker({ workspace: workspace.selector, workspaceName: workspace.name, agent,
          host: rowHost(workspace, bot), threadId: payload.threadId, card: payload.card, cardId: payload.messageId, ...this.handoffOptions() })
        this.toast(t('已在「') + workspace.name + t('」启动 ') + agent + ' worker')
      } })
  }

  /** Delivering a card types into the agent's terminal; Enter is a separate choice. */
  confirmCardToTerminal(payload: DragCard, terminalId: string, label: string, target?: PublicTarget): void {
    const text = contextText(payload.card, payload.threadId)
    const deliver = async (enter: boolean) => {
      await this.store.chat.sendToTerminal(terminalId, text, enter, payload.messageId, target)
      this.toast(enter ? t("已投递并回车到 {0}", label) : t("已投递到 {0}（未回车）", label))
    }
    this.store.ui.ask({
      ...terminalSpec(payload.card.title, label),
      run: () => deliver(false),
      runSecondary: () => deliver(true)
    })
  }

  // ------------------------------------------------------------------
  // Redraw

  render(): void {
    if (!this.root) return
    // Apply a tree push that arrived during a drag only once the card is released, so the
    // drop targets still point at the tree the person saw.
    if (!this.drag.holding) this.store.orca.flushTree()
    // A drag defers redraws so the card under the press is not replaced, except for the
    // navigation or unfold the person asked for by holding: the drag survives it.
    if (deferRender(this.drag.dragging, this.drag.holding, this.dragRedraw)) {
      this.pendingRender = true
      return
    }
    if (this.composing) {
      this.pendingRender = true
      return
    }
    this.pendingRender = false
    const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null
    const focusAttribute = active?.dataset?.focusKey ? 'data-focus-key' : 'data-focus'
    const focusKey = active?.dataset?.focusKey ?? active?.dataset?.focus
    const selection = active && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null
    // The row the person just unfolded stays under the pointer: remember where it was
    // before the rows above it change height.
    const anchor = this.store.orca.anchor
    let anchorState: { selector: string; top: number; scrollKey: string | null } | null = null
    if (anchor) {
      const selector =
        anchor.kind === 'project' ? `[data-tree-project="${CSS.escape(anchor.key)}"]` : '[data-expand="unowned"]'
      const element = this.root.querySelector<HTMLElement>(selector)
      if (element) {
        anchorState = {
          selector,
          top: element.getBoundingClientRect().top,
          scrollKey: element.closest<HTMLElement>('[data-scroll]')?.dataset.scroll ?? null
        }
      }
    }
    const scrolls = new Map<string, ScrollState>()
    for (const scroller of Array.from(this.root.querySelectorAll<HTMLElement>('[data-scroll]'))) {
      const key = scroller.dataset.scroll!
      const saved: ScrollState = { top: scroller.scrollTop, fromBottom: scroller.scrollHeight - scroller.scrollTop }
      if (key.startsWith('room-messages:') || key.startsWith('messages:')) {
        const top = scroller.getBoundingClientRect().top
        const nodes = Array.from(scroller.querySelectorAll<HTMLElement>('[data-message]'))
        const row = nodes.find(node => node.getBoundingClientRect().bottom > top)
        saved.room = { top: saved.top, distance: saved.fromBottom - scroller.clientHeight, height: scroller.scrollHeight,
          firstSeq: Number(nodes.find(node => !node.hasAttribute('data-room-root'))?.dataset.roomSeq) || undefined,
          anchor: row ? { id: row.dataset.message!, offset: row.getBoundingClientRect().top - top } : undefined }
      }
      scrolls.set(key, saved)
    }
    const hadInvalidToken = !!this.root.querySelector('[data-focus="settings-password"][aria-invalid="true"]')
    clear(this.root)
    this.root.append(...this.shell())
    for (const scroller of Array.from(this.root.querySelectorAll<HTMLElement>('[data-scroll]'))) {
      const key = scroller.dataset.scroll!
      const saved = scrolls.get(key)
      if (key.startsWith('room-messages:') || key.startsWith('messages:')) {
        const anchor = saved?.room?.anchor
        const row = anchor && scroller.querySelector<HTMLElement>(`[data-message="${CSS.escape(anchor.id)}"]`)
        scroller.scrollTop = roomScrollTop(saved?.room, {
          height: scroller.scrollHeight,
          firstSeq: Number(scroller.querySelector<HTMLElement>('[data-room-seq]:not([data-room-root])')?.dataset.roomSeq) || undefined,
          anchorTop: row && anchor ? row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset : undefined
        })
      } else if (saved) {
        scroller.scrollTop = saved.top
      }
    }
    // Keep the unfolded header where it was in the viewport (pixel restore alone jumps
    // when rows above it gained height).
    if (anchorState) {
      const next = this.root.querySelector<HTMLElement>(anchorState.selector)
      const scroller = next?.closest<HTMLElement>('[data-scroll]')
      if (next && scroller && scroller.dataset.scroll === anchorState.scrollKey) {
        scroller.scrollTop += next.getBoundingClientRect().top - anchorState.top
      }
    }
    if (anchor) this.store.orca.anchor = null
    const invalidToken = this.root.querySelector<HTMLInputElement>('[data-focus="settings-password"][aria-invalid="true"]')
    if (invalidToken && !hadInvalidToken) {
      invalidToken.focus()
    } else if (focusKey) {
      const next = this.root.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[${focusAttribute}="${CSS.escape(focusKey)}"]`)
      if (next) {
        next.focus({ preventScroll: true })
        if (selection && next.setSelectionRange) {
          const [start, end] = selection
          try {
            next.setSelectionRange(start ?? null, end ?? null)
          } catch {
            // Inputs without a text selection ignore this.
          }
        }
      }
    }
    positionMenu(this.root)
  }

  private shell(): HTMLElement[] {
    const s = this.store.s
    const active = this.store.conversations.active()
    const unread = active.reduce((total, item) => total + item.unread, 0)
    // Seed avatars for everyone the shell can show; the worker fetches them once.
    const names = [...s.peers, ...active.filter(item => !item.room).map(item => item.name)]
    if (s.peer) names.push(s.peer)
    for (const member of this.store.rooms.active?.members ?? []) {
      if (member.kind === 'human') names.push(member.username)
    }
    if (s.tab === 'settings' && s.username) names.push(s.username)
    this.store.ui.ensureAvatars([...new Set(names)])
    const top = h(
      'header',
      { class: 'top' },
      h('span', { class: 'brand' }, podpostMark(), 'Podpost'),
      h(
        'button',
        {
          class: 'conn',
          attrs: { title: t('连接状态'), 'aria-label': t("连接状态：{0}", s.ws), disabled: s.backend === null },
          on: { click: () => this.store.session.choose('settings') }
        },
        h('span', { class: `dot ${s.ws === 'connected' ? 'ok' : s.ws === 'connecting' ? 'warn' : 'off'}` }),
        s.ws === 'connected' ? t('已连接') : s.ws === 'connecting' ? t('连接中') : t('未连接')
      )
    )

    const credentials = s.backend !== null && (s.tab !== 'settings' || this.store.settings.page !== 'home' || this.store.ui.reviewing)
      ? credentialsBanner(this.store) : null
    const upgrade = s.backend !== null ? upgradeBanner(this) : null
    const alert = s.alert
      ? h(
          'div',
          { class: 'alert' },
          icon('bell', 13),
          h('span', { class: 'grow', text: t("{0} 发来新消息", s.alert.from) }),
          h('button', { class: 'btn sm', on: { click: () => void this.store.conversations.open(s.alert!.from) } }, t('查看')),
          h('button', { class: 'icon-btn', attrs: { title: t('关闭'), 'aria-label': t('关闭提醒') }, on: { click: () => this.store.session.dismissAlert() } }, icon('close', 12))
        )
      : null

    const knowledge = this.store.session.supports('knowledge')
    const tabs = h('nav', { class: 'tabs', attrs: { role: 'tablist', 'aria-label': t('主导航') } })
    tabs.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      const step = event.key === 'ArrowLeft' ? -1 : 1
      event.preventDefault()
      this.store.session.choose(nextPrimaryTab(this.store.s.tab, step, knowledge))
      this.root?.querySelector<HTMLElement>('[role=tab][aria-selected=true]')?.focus()
    })
    for (const tab of availableTabs(knowledge)) {
      const badge = tab.value === 'chat' ? unread : 0
      tabs.append(
        h(
          'button',
          {
            class: `tab${s.tab === tab.value ? ' active' : ''}`,
            attrs: { role: 'tab', 'aria-selected': String(s.tab === tab.value), tabindex: s.tab === tab.value ? 0 : -1,
              'data-focus-key': 'tab:' + tab.value },
            on: { click: () => this.store.session.choose(tab.value) }
          },
          h('span', { class: 'nowrap', text: t(tab.label) }),
          badge ? h('span', { class: `tab-count${tab.value === 'chat' ? ' on' : ''}`, text: badge > 99 ? '99+' : String(badge) }) : null
        )
      )
    }

    const view = h('main', { class: 'view' })
    view.append(this.screen(active))
    const drops = dropSheet(this, this.drag.dragging)
    const dialog = dialogView(this) ?? archiveDialog(this)
    const toast = toastView(this)
    return [top, credentials, upgrade, alert, s.backend === null ? null : tabs, view, drops, dialog, toast].filter((node): node is HTMLElement => node !== null)
  }

  private screen(active: Conversation[]): HTMLElement {
    const s = this.store.s
    if (s.backend === null) return welcomeView(this.store)
    if (s.editor) return cardEditor(this)
    if (s.assign) return assignView(this)
    if ((s.tab === 'contacts' || s.tab === 'chat') && this.store.rooms.group) return groupFormView(this)
    if (s.tab === 'contacts') return contactsView(this)
    if (s.tab === 'chat') {
      if (s.initial && !s.messages.length) return this.loading(t('加载消息'))
      if (s.initError) {
        return inlineNotice(s.initError, t('消息加载失败'), h('button', { class: 'btn sm', on: { click: () => void this.store.session.load() } }, t('重试')))
      }
      if (this.store.rooms.active) return roomView(this, this.store.rooms.active)
      return s.peer ? threadView(this, s.peer) : messagesView(this, active)
    }
    if (s.tab === 'kb' && this.store.session.supports('knowledge')) return kbView(this)
    if (this.store.ui.reviewing) return reviewView(this)
    return settingsView(this)
  }

  private loading(text: string): HTMLElement {
    return h(
      'div',
      { class: 'loading', style: { padding: '18px 14px' } },
      h('span', { class: 'small muted', text }),
      h('div', { class: 'skeleton row' }),
      h('div', { class: 'skeleton w80' }),
      h('div', { class: 'skeleton row' }),
      h('div', { class: 'skeleton w60' })
    )
  }
}

/** Whether a redraw must wait for the release. The navigation or unfold the person asked
 *  for by holding is the one exception: the drag controller keeps the card in hand. */
export function deferRender(dragging: boolean, holding: boolean, redrawDuringDrag: boolean): boolean {
  return (dragging || holding) && !redrawDuringDrag
}

/** Boots the panel once Orca's frame script has injected `window.orca`. */
export function startApp(frame: NonNullable<ReturnType<typeof import('./bridge').frameApi>>): App {
  const app = new App(frame)
  void app.start()
  return app
}
