// Podpost worker: wires the clients to panel requests and worker events. The panel
// has no network access, so every HTTP call goes through here. Orca transpiles this
// file when it loads; there is no build step.
import { McpAccount } from './mcp-account'
import { accountScope, accountStorage, backendCapabilities, DeviceIdentity, normalizeEndpoint } from './backend'
import { LiteClient, type FetchLike as LiteFetch, type SseEvent, type ServerStream } from './lite-client'
import { Attachments } from './attachments'
import { CLIENT_VERSION } from './client-version'
import { migrateAccountStorage } from './storage-migration'
import { SyncCoordinator } from './sync-coordinator'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { AgentSetupInfo, BackendConfig, BotAutoTriggerSettings, BotTriggerPage, ClientVersionPolicy, OrcaTree, PublicTarget, SessionLoginInput, SessionRegisterInput, SessionTestInput, SharedCard, WsState } from './protocol'
import { agentSetup } from './agent-ui'
import { OrcaBridge, OrcaCli, resolveOrcaCli, type SpawnLike } from './orca-bridge'
import { OrcaAgents } from './orca-agents'
import { OrcaAdapter } from './host/orca-adapter'
import type { HostAdapter, HostAdapterCallbacks } from './host/types'
import { McpBots } from './mcp-agents'
import { McpRemote, type sshProcess } from './mcp-remote'
import { McpService } from './mcp-service'
import { handoffUpdate } from './card-status'
import { WorkStore } from './work-store'
import { InboxStore } from './inbox'
import { TokenStore } from './token-store'
import { AvatarCache } from './avatar'
import { HiddenConversations, LiteHiddenPreferenceSync } from './hidden-conversations'
import { HindsightService } from './hindsight'
import { KbService } from './kb'
import { ChatService } from './chat'
import { RoomStore, RoomService, RoomPresenceQueries, bindLocalBot, encodedKey } from './rooms'
import { BotRouter } from './bot-router'
import { DraftService } from './drafts'
import { TaskRunner } from './tasks'
import { NotifyService } from './notify'
import type { NativeSpawn } from './native-notify'
import { SessionService } from './session'
import { asTrimmedString, codedError } from './util'
import { truncateTerminalText } from './card-text'

/** After `done`, how long to keep looking for the result file and how often: the agent
 *  often writes it a moment after its status turns done. */
const RESULT_WAIT_MS = 30_000
const RESULT_POLL_MS = 1_500
/** Test seams: `start(orca, options)` injects fakes; Orca calls `activate(orca)` with none. */
export type WorkerOptions = {
  accountHome?: string
  liteFetchImpl?: LiteFetch
  /** Test seams: shorten the post-done result-file wait and its poll interval. */
  resultWaitMs?: number
  credentialRetryMs?: number
  credentialReadTimeoutMs?: number
  resultPollMs?: number
  /** Test seam: runs the orca CLI for the Orca bridge. */
  orcaSpawn?: SpawnLike
  mcpSsh?: typeof sshProcess
  /** Test seams: the platform's notification command and the platform itself. */
  nativeSpawn?: NativeSpawn
  platform?: NodeJS.Platform
  /** Optional custom HostAdapter factory (e.g. CompositeAdapter in standalone daemon). */
  createHostAdapter?: (callbacks: HostAdapterCallbacks, storage: OrcaWorkerApi['storage']) => HostAdapter
  /** Always sync credentials to `~/.podpost/plugin-account/account.json` on login (used by standalone daemon). */
  syncPluginAccount?: boolean
  /** Test seam: override SyncCoordinator minimum interval (default 2000ms). */
  syncThrottleMs?: number
  /** Test seam: override Outbox backoff base (default 2000ms) and max attempts (default 5). */
  outboxBaseBackoffMs?: number
  outboxMaxAttempts?: number
  /** Test seam: override client version header (defaults to manifest version). */
  clientVersion?: string | null
}

// ---------------------------------------------------------------------------
// The plugin service: wires the clients to panel requests and worker events

export class ContextDesk {
  ws: WsState = 'disconnected'
  private podpostAuthFailed = false
  private clientVersionPolicy?: ClientVersionPolicy
  private upgradeRequiredMessage?: string
  private syncCoordinator?: SyncCoordinator
  private localDataReady = false
  private scope = ''
  private localEpoch = 0
  private scopedStorage!: OrcaWorkerApi['storage']
  private files!: Attachments
  private lite: LiteClient | null = null
  private stream?: ServerStream
  private litePrefs?: LiteHiddenPreferenceSync
  private readonly cli: OrcaCli
  /** Last presence the panel reported: desktop notifications are skipped for the open thread. */
  presence = { visible: false, thread: '' }
  hidden!: HiddenConversations
  inbox!: InboxStore
  readonly tokens: TokenStore
  readonly ready: Promise<void>
  /** Stable Podpost device id: lets this install reconnect beside its other devices. */
  readonly device: DeviceIdentity
  /** terminalId of an agent this plugin launched -> the thread that asked for it. */
  work!: WorkStore
  /** Desktop notifications and the unread badge. */
  readonly notices: NotifyService
  /** Who is signed in, and where the token lives. */
  readonly session: SessionService
  readonly kb: KbService
  readonly hindsight: HindsightService
  /** Deterministic colleague avatars. */
  readonly avatars: AvatarCache
  /** Agent results: result file, terminal fallback, and the restart compensation pass. */
  tasks!: TaskRunner
  /** Threads, sending and the offline catch-up. */
  messaging!: ChatService
  /** 待审批: approving a draft sends it, rejecting returns it. */
  drafts!: DraftService
  /** Cards handed to Orca bots and orchestration workers. */
  bridge!: OrcaBridge
  /** Active host adapter (OrcaAdapter inside Orca; CompositeAdapter in standalone mode). */
  host!: HostAdapter
  readonly agents: OrcaAgents
  readonly mcp: McpService
  private roomSession?: { rooms: RoomService; bots: BotRouter; presence: RoomPresenceQueries; enabled: boolean }
  private roomTimer?: ReturnType<typeof setInterval>
  private readonly alerted = new Set<string>()

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly options: WorkerOptions = {}
  ) {
    this.device = new DeviceIdentity(orca.storage)
    this.tokens = new TokenStore(orca, options.credentialReadTimeoutMs)
    this.hindsight = new HindsightService(orca, () => orca.panels.post('session.changed', { username: this.session.username ?? '' }))
    this.kb = new KbService(this.hindsight)
    this.avatars = new AvatarCache()
    this.notices = new NotifyService({
      host: orca.host,
      storage: orca.storage,
      unread: () => this.messaging.list().unread,
      log: (message) => orca.log(message),
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.nativeSpawn ? { spawn: options.nativeSpawn } : {})
    })
    this.cli = new OrcaCli(options.orcaSpawn)
    const account = new McpAccount(options.accountHome)
    this.session = new SessionService({
      prepare: () => this.prepareLocalData(),
      retryMs: options.credentialRetryMs,
      storage: orca.storage,
      tokens: this.tokens,
      account: {
        clear: () => account.clear(),
        write: async (credential, current) => {
          if (options.syncPluginAccount) {
            if (current()) account.write(credential.owner, credential.url, credential.token, credential.backend)
            return
          }
          await this.mcp.init()
          if (current()) this.mcp.writeAccount(credential.owner, credential.url, credential.token)
        }
      },
      clearKnowledge: () => this.hindsight.disconnect(),
      disconnect: () => {
        this.mcp.suspendSession()
        void this.hidden.select(null)
        this.stopRooms()
        this.podpostAuthFailed = false
        this.clientVersionPolicy = undefined
        this.upgradeRequiredMessage = undefined
        this.stopLite()
        this.presence = { visible: false, thread: '' }
        this.ws = 'disconnected'
      },
      verify: async (token, config, username) => {
        if ((await this.makeLite(config.serverUrl, token).me()).username !== username) {
          throw codedError('unauthorized', 'Lite 登录账号与服务器返回的账号不一致')
        }
      },
      connect: (token, username) => this.connect(token, username),
      changed: (username) => {
        orca.panels.post('session.changed', { username })
        this.postChat()
        if (this.session.hasToken === false) {
          void this.mcp.setSession('').then(() => this.mcp.clearPending())
            .catch(() => orca.log('MCP 远端账号清理待重试'))
        }
      },
      statusBar: () => this.notices.statusBar(),
      log: message => orca.log(message)
    })
    const cli = this.cli
    const runOrca: OrcaCli['run'] = async (args, options) => {
      const setting = await orca.storage.get('orca-bin')
      const { info } = await resolveOrcaCli({ setting: typeof setting === 'string' ? setting : '', probe: bin => cli.probe(bin) })
      if (!info.found) throw new Error('找不到 Orca CLI，请在设置中检查路径')
      return cli.run(args, { ...options, bin: info.bin })
    }
    this.agents = new OrcaAgents(runOrca)
    this.mcp = new McpService({
      storage: orca.storage, account, home: options.accountHome ?? homedir(),
      podpost: options.accountHome ?? join(homedir(), '.podpost'),
      remote: new McpRemote(runOrca, options.mcpSsh), bots: new McpBots(runOrca),
      changed: state => orca.panels.post('mcp.changed', state)
    })
    this.configureLocal('')
    void this.mcp.init().catch(() => orca.log('warn MCP 初始化失败，将在下次调用重试'))
    this.ready = this.session.restore()
    void this.ready.then(async () => {
      if (this.session.hasToken === false) {
        await this.mcp.setSession('')
        await this.mcp.reconcile()
      }
    }).catch(() => orca.log('MCP 启动同步失败'))
  }

  private configureLocal(scope: string) {
    this.messaging?.dispose()
    this.host?.stop()
    this.scope = scope
    const epoch = ++this.localEpoch
    const current = () => epoch === this.localEpoch
    const me = () => current() ? this.session.username : null
    const { orca, options } = this
    const storage = this.scopedStorage = accountStorage(orca.storage, scope)
    const scopedOrca = { ...orca, storage }
    this.inbox = new InboxStore(scopedOrca)
    this.work = new WorkStore(scopedOrca)
    this.files = new Attachments(scope ? join(options.accountHome ?? join(homedir(), '.podpost'), 'outbox', scope) : undefined)
    this.hidden = new HiddenConversations(storage, {
      changed: value => { if (current()) orca.panels.post('conversations.changed', value) },
      persist: owner => {
        if (current() && owner === me()) void this.litePrefs?.publish().catch(() => orca.log('隐藏偏好将在重连后重试'))
      },
      read: async (owner, key, at) => {
        if (key.startsWith('dm:')) await messaging.clearLocalUnread(owner, key.slice(3), at)
      }
    })
    const messaging = this.messaging = new ChatService({
      ready: () => this.ready,
      storage,
      inbox: this.inbox,
      me,
      requireCredentials: () => this.session.requireCredentials(),
      client: () => current() ? this.lite : null,
      presence: () => this.presence,
      notify: (title, body) => this.notices.notify(title, body),
      statusBar: () => this.notices.statusBar(),
      postChat: () => { if (current()) this.postChat() },
      activity: (owner, key, at) => current() ? this.activity(owner, key, at) : Promise.resolve(undefined),
      onUpgradeRequired: message => {
        if (!current()) return
        if (this.upgradeRequiredMessage !== message) {
          this.upgradeRequiredMessage = message
          orca.panels.post('session.changed', { username: this.session.username ?? '' })
        }
      },
      log: (message) => orca.log(message),
      ...(options.outboxBaseBackoffMs !== undefined ? { outboxBaseBackoffMs: options.outboxBaseBackoffMs } : {}),
      ...(options.outboxMaxAttempts !== undefined ? { outboxMaxAttempts: options.outboxMaxAttempts } : {})
    }, this.files)
    this.drafts = new DraftService({
      ready: () => this.ready,
      me: () => { if (!me()) throw codedError('unauthorized', '账号已切换'); return this.session.require() },
      work: this.work,
      chat: messaging
    })
    const tasks = this.tasks = new TaskRunner({
      work: this.work,
      chat: messaging,
      me,
      notify: (title, body) => this.notices.notify(title, body),
      readTerminal: async (terminalId) => {
        const result = (await this.orca.host.call('terminal.read', { terminalId, maxLines: 200 })) as { lines?: string[] } | null
        return result?.lines ?? []
      },
      log: (message) => orca.log(message),
      deliverRoom: (owner, handoff) => current() ? this.withRooms(({ bots }) => bots.deliver(owner, handoff)) : Promise.resolve(),
      resultWaitMs: options.resultWaitMs ?? RESULT_WAIT_MS,
      resultPollMs: options.resultPollMs ?? RESULT_POLL_MS
    })
    const hostCallbacks: HostAdapterCallbacks = {
      log: (message) => orca.log(message),
      me,
      onHandoffChanged: (handoff) => { if (current()) orca.panels.post('orca.handoff.changed', handoff) },
      onSystemLine: (threadId, text) => messaging.systemLine(threadId, text),
      onMarkHandled: async (owner, id) => {
        await this.ready
        await messaging.markHandled(owner, id, true, true)
      },
      onPublishStatus: async (owner, h, delivered) => {
        const status = handoffUpdate(h, delivered)
        if (h.roomId) {
          if (current() && owner === me() && h.cardId && h.state === 'sent') {
            await this.withRooms(({ rooms }) => rooms.card('card_status', h.roomId!, h.cardId!, { ...status, botId: h.senderBotId }))
          }
        } else await messaging.statuses.publish(owner, h.cardId, h.threadId, status)
      },
      isIncomingCard: (owner, peer, id) => !!messaging.incomingCard(owner, peer, id),
      onDeliver: (owner, handoff, incomingCard, deliveryId) => tasks.deliverHandoff(owner, handoff, incomingCard, deliveryId),
      onDeliveryFailed: (owner, handoff, reason) => tasks.draftFailedHandoff(owner, handoff, reason),
      onTreeChanged: (tree) => {
        if (!current()) return
        orca.panels.post('orca.tree.changed', tree)
        if (this.ws === 'connected' && this.roomSession?.enabled) this.reportBots(tree)
      }
    }
    this.bridge = new OrcaBridge({
      cli: this.cli,
      storage,
      log: hostCallbacks.log,
      me: hostCallbacks.me,
      changed: hostCallbacks.onHandoffChanged!,
      systemLine: hostCallbacks.onSystemLine!,
      markHandled: hostCallbacks.onMarkHandled!,
      publishStatus: hostCallbacks.onPublishStatus,
      isIncomingCard: hostCallbacks.isIncomingCard,
      deliver: hostCallbacks.onDeliver!,
      deliverFallbackDraft: hostCallbacks.onDeliveryFailed,
      treeChanged: hostCallbacks.onTreeChanged
    })
    this.host = options.createHostAdapter
      ? options.createHostAdapter(hostCallbacks, storage)
      : new OrcaAdapter({
          bridge: this.bridge,
          agents: this.agents,
          sendTerminalText: async ({ terminalId, text, enter }) => {
            const result = (await this.orca.host.call('terminal.sendText', { terminalId, text, enter })) as { accepted?: boolean } | null
            return { accepted: result?.accepted === true }
          }
        })
  }

  private async activity(owner: string, key: string, at: number) {
    try { return await this.hidden.activity(owner, key, at) }
    catch (error) { this.orca.log('更新隐藏会话失败 ' + String(error)) }
  }

  private postChat(): void {
    const data = this.messaging.list()
    if (Buffer.byteLength(JSON.stringify(data)) < 240 * 1024) this.orca.panels.post('chat.changed', data)
    else this.orca.panels.post('chat.invalidated', { owner: this.session.username ?? '' })
  }

  private async prepareLocalData(): Promise<void> {
    const { username, config } = this.session
    const scope = config && username ? accountScope(config, username) : ''
    if (scope !== this.scope) {
      this.localDataReady = false
      this.configureLocal(scope)
    }
    if (this.localDataReady) return
    await migrateAccountStorage(this.scopedStorage, message => this.orca.log(message))
    await Promise.all([this.inbox.load(), this.messaging.init(), this.notices.init()])
    this.localDataReady = true
    this.host.start()
  }

  private makeLite(url: string, token: string | null, owner?: string) {
    return new LiteClient(url, token, this.options.liteFetchImpl, owner, this.options.clientVersion)
  }

  async withRooms<T>(work: (session: NonNullable<ContextDesk['roomSession']>) => Promise<T>): Promise<T> {
    await this.ready
    this.session.requireCredentials()
    if (!this.roomSession) throw codedError('unavailable', '群服务未就绪')
    return work(this.roomSession)
  }

  async recall() {
    const session = this.roomSession
    if (session?.enabled) {
      void session.rooms.syncAll().catch(e => this.orca.log('群同步 ' + String(e)))
      void session.bots.catchUpPending().catch(e => this.orca.log('Bot 补收 ' + String(e)))
    }
    return this.messaging.recallHistory()
  }

  private stopRooms() {
    clearInterval(this.roomTimer)
    this.roomSession?.bots.stop()
    this.roomSession = undefined
    this.alerted.clear()
  }

  private reportBots(tree?: OrcaTree) {
    const session = this.roomSession
    if (!session) return
    const report = session.bots.presence(tree).catch(error => {
      const code = (error as { code?: string }).code
      if (this.lite && (code === 'orca_cli_missing' || code === 'unavailable')) return []
      throw error
    })
    void report.then(async bots => {
      if (this.roomSession !== session) return
      if (this.lite) {
        const device = await this.device.get()
        if (this.roomSession === session) await this.lite.reportPresence(device, bots.map(bot => ({ ...bot, hostKey: bot.hostKey + ':' + encodedKey(bot.name) })))
      }
    }).catch(e => this.orca.log('Bot 在线状态 ' + String(e)))
  }

  private refreshRooms() {
    const session = this.roomSession
    if (!session) return
    const log = (e: unknown) => this.orca.log('群同步 ' + String(e))
    void session.rooms.syncAll().then(() => {
      if (this.roomSession !== session || session.enabled || this.ws !== 'connected') return
      session.enabled = true
      this.reportBots()
    }).catch(log)
    void session.bots.catchUpPending().catch(log)
    for (const roomId of session.presence.watched) {
      void session.presence.query(roomId).then(presence => this.orca.panels.post('room.presence.changed', {
        owner: session.rooms.owner, roomId, presence
      })).catch(log)
    }
  }

  private async roomHint(event: string, data: {roomId?: string; messageId?: string; cardId?: string} | null) {
    const session = this.roomSession
    if (!session || typeof data?.roomId !== 'string') return
    const { rooms } = session
    const { roomId } = data
    const { room } = await rooms.get(roomId)
    if (event === 'room_message' && typeof data.messageId === 'string') {
      const { message } = await rooms.message(roomId, data.messageId)
      const key = roomId + ':' + message.id
      if (message.type !== 'system' && message.from !== rooms.owner && message.seq > room.myReadSeq && !this.alerted.has(key)) {
        this.alerted.add(key)
        if (this.alerted.size > 1000) this.alerted.delete(this.alerted.values().next().value!)
        const mentioned = message.mentions?.some(m => m.kind === 'all' || (m.kind === 'human' && m.username === rooms.owner))
        if (!this.presence.visible || this.presence.thread !== 'room:' + roomId) {
          await this.notices.notify(mentioned ? room.name + ' 有人 @你' : room.name, (message.card?.title || message.text || '[附件]').slice(0, 200), 'room:' + roomId)
        }
      }
    }
    if (data.cardId && event === 'room_card_state') await rooms.message(roomId, data.cardId)
    await rooms.syncAll()
  }

  private connect(token: string, username: string): void {
    const config = this.session.config
    if (!config?.serverUrl) return
    this.stopLite()
    void this.mcp.setSession(username, {
      owner: username, url: config.serverUrl, backend: config.backend, token
    }).then(() => this.mcp.reconcile()).catch(() => this.orca.log('MCP 登录同步失败'))
    void this.hidden.select(username).catch(e => this.orca.log('读取隐藏会话失败 ' + String(e)))
    this.stopRooms()
    this.connectLite(config.serverUrl, token, username)
  }

  private createRooms(client: LiteClient, username: string, current: () => boolean) {
    const changed = (roomId?: string) => {
      if (!current()) return
      this.orca.panels.post('rooms.changed', { owner: username })
      if (roomId) this.orca.panels.post('room.messages.changed', { owner: username, roomId })
    }
    const rooms = new RoomService(username, client, new RoomStore(this.scopedStorage, username, line => this.orca.log(line)), {
      current: (): boolean => current() && this.roomSession?.rooms === rooms,
      bind: bot => bindLocalBot(bot, () => this.device.get(), hostname()), changed,
      log: line => this.orca.log(line)
    }, this.files)
    const bots = new BotRouter(rooms, this.host, this.scopedStorage, () => this.device.get(),
      (title, body) => this.notices.notify(title, body), line => this.orca.log(line), changed)
    return { rooms, bots }
  }

  private stopLite() {
    const stream = this.stream
    this.syncCoordinator?.dispose()
    this.syncCoordinator = undefined
    this.lite = null
    this.stream = undefined
    this.litePrefs = undefined
    stream?.close()
  }

  private applyClientVersionPolicy(policy: ClientVersionPolicy | undefined, username: string) {
    if (JSON.stringify(this.clientVersionPolicy ?? null) === JSON.stringify(policy ?? null)) return
    this.clientVersionPolicy = policy
    this.orca.panels.post('session.changed', { username })
  }

  private connectLite(url: string, token: string, username: string) {
    const client = this.lite = this.makeLite(url, token, username)
    const current = () => this.lite === client && this.session.username === username
    const cursorStorage = this.scopedStorage
    const messaging = this.messaging
    const hidden = this.hidden
    const prefs = this.litePrefs = new LiteHiddenPreferenceSync(username, hidden, client, current)
    const { rooms, bots } = this.createRooms(client, username, current)
    this.roomSession = { rooms, bots, presence: new RoomPresenceQueries(rooms), enabled: false }
    const sync = this.syncCoordinator = new SyncCoordinator({
      minIntervalMs: this.options.syncThrottleMs,
      log: line => this.orca.log(line),
      run: async () => {
        if (!current() || this.ws !== 'connected') return
        this.refreshRooms()
        await Promise.allSettled([
          client.me().then(me => {
            if (current()) this.applyClientVersionPolicy(me.clientVersionPolicy, username)
          }).catch(() => {}),
          prefs.publish().catch(() => this.orca.log('隐藏偏好将在下次同步时重试')),
          messaging.catchUp().catch(() => this.orca.log('Lite 私聊同步待重试')),
          messaging.resume().catch(() => this.orca.log('Lite 发件恢复待重试')),
          this.tasks.compensate().catch(() => this.orca.log('Lite 待回信任务恢复待重试'))
        ])
        if (current()) messaging.statuses.resume()
      }
    })
    this.roomTimer = setInterval(() => {
      if (this.ws !== 'connected') return
      this.reportBots()
      this.refreshRooms()
      void prefs.publish().catch(() => this.orca.log('隐藏偏好将在下次同步时重试'))
    }, 30_000)
    this.roomTimer.unref?.()
    this.stream = client.stream({
      loadCursor: async () => {
        const id = await cursorStorage.get('lite.sse-cursor')
        return typeof id === 'string' ? id : null
      },
      saveCursor: id => cursorStorage.set('lite.sse-cursor', id),
      onEvent: event => current() ? this.liteEvent(event, client, username) : undefined,
      onEventError: (event) => {
        if (current()) sync.trigger(`event_error:${event.event}`)
      },
      onState: state => {
        if (!current()) return
        this.ws = state
        this.orca.panels.post('ws.status', { state })
        if (state !== 'connected') {
          if (this.roomSession) this.roomSession.enabled = false
          return
        }
        this.podpostAuthFailed = false
        sync.trigger('connected')
      },
      onUnauthorized: () => {
        if (!current()) return
        this.podpostAuthFailed = true
        this.orca.panels.post('session.changed', { username })
      },
      log: line => this.orca.log(line)
    })
    this.stream.connect()
  }

  private async liteEvent(event: SseEvent, client: LiteClient, username: string) {
    const data = JSON.parse(event.data)
    if (this.lite !== client) return
    const session = this.roomSession
    if (event.event === 'hidden_updated') {
      await this.hidden.mergeSnapshot(data.entries, username)
    } else if (event.event === 'stream_reset') {
      if (session) {
        await session.rooms.syncAll()
        await session.bots.catchUpPending()
        await this.litePrefs?.publish()
        this.refreshRooms()
      }
      await this.messaging.recallHistory()
    } else if (session && event.event.startsWith('room_')) {
      const { roomId } = data
      if (typeof roomId !== 'string') return
      if (event.event === 'room_presence') {
        if (!session.presence.watched.has(roomId)) return
        const presence = await session.presence.query(roomId)
        if (this.lite === client) this.orca.panels.post('room.presence.changed', { owner: username, roomId, presence })
      } else if (event.event === 'room_trigger') {
        await session.bots.catchUpPending(roomId, data.triggerId)
      } else if (event.event === 'room_updated' && data.removed === true) {
        await session.rooms.store.remove(roomId)
        session.presence.watched.delete(roomId)
        if (this.lite === client) {
          this.orca.panels.post('rooms.changed', { owner: username })
          this.orca.panels.post('room.messages.changed', { owner: username, roomId })
        }
      } else {
        await this.roomHint(event.event, data).catch(error => {
          if ((error as {code?: string}).code !== 'not_found') throw error
        })
      }
    } else await this.messaging.receive(event.event, data)
  }

  async testBackend(input: SessionTestInput) {
    const health = await this.makeLite(normalizeEndpoint(input.url), null).health()
    return { ok: health.ok, api: health.api, capabilities: backendCapabilities(this.hindsight.status().configured) }
  }

  async login(input: SessionLoginInput, registration?: SessionRegisterInput) {
    await this.ready
    const config: BackendConfig = { backend: 'lite', serverUrl: normalizeEndpoint(input.url) }
    const username = asTrimmedString(input.username)
    if (!username || !input.password) throw codedError('invalid_params', '请填写用户名和密码')
    const client = this.makeLite(config.serverUrl, null)
    if (registration) {
      const invite = asTrimmedString(registration.inviteCode)
      if (!invite) throw codedError('invalid_params', '请输入邀请码')
      await client.register({ username, password: input.password, invite })
    }
    const { username: owner, token } = await client.login({ username, password: input.password })
    if (owner !== username || !token) throw codedError('unauthorized', 'Podpost 登录响应无效')
    await this.session.save({ username, token }, config)
    return { ok: true as const, username }
  }

  async logout() {
    await this.ready
    const lite = this.lite
    const result = await this.session.logout()
    await this.mcp.setSession('')
    if (lite) await lite.logout().catch(() => this.orca.log('Lite 服务端退出暂不可用，本地凭据已清除'))
    return result
  }

  async reconnect() {
    await this.ready
    await this.session.restore(true)
    this.session.requireCredentials()
    return { ok: true as const }
  }

  async sessionState(reload = false) {
    await Promise.all([reload ? this.session.restore(true) : this.ready, this.hindsight.ready])
    const state = this.session.state(this.ws, this.hindsight.status())
    state.clientVersion = this.options.clientVersion ?? CLIENT_VERSION
    if (this.clientVersionPolicy) state.clientVersionPolicy = this.clientVersionPolicy
    if (this.upgradeRequiredMessage) state.upgradeRequiredMessage = this.upgradeRequiredMessage
    if (this.podpostAuthFailed) {
      state.syncError = [state.syncError, 'Podpost 凭据已失效，请重新登录。'].filter(Boolean).join(' ')
    }
    return state
  }

  /** Types one card into an agent's terminal. Enter stays off unless explicitly asked:
   *  a stray newline would submit someone else's running prompt. */
  async sendToTerminal(input: { terminalId: string; text: string; enter?: boolean; cardId?: string; target?: PublicTarget }): Promise<{ accepted: boolean }> {
    await this.ready
    const terminalId = asTrimmedString(input.terminalId)
    if (!terminalId) throw codedError('invalid_params', '该 agent 没有可写入的终端')
    const text = truncateTerminalText(typeof input.text === 'string' ? input.text : '')
    if (!text.trim()) throw codedError('invalid_params', '卡片内容为空')
    const owner = input.cardId ? this.session.require() : null
    const result = this.host.sendToTerminal
      ? await this.host.sendToTerminal({ terminalId, text, enter: input.enter === true, cardId: input.cardId, target: input.target })
      : ((await this.orca.host.call('terminal.sendText', {
          terminalId,
          text,
          enter: input.enter === true
        })) as { accepted?: boolean } | null)
    if (result?.accepted && input.cardId && owner) {
      await this.messaging.markHandled(owner, input.cardId, true, true)
      const source = this.inbox.find(input.cardId)
      if (source) await this.messaging.statuses.publish(owner, input.cardId, source.threadId, { ...input.target, state: 'context' })
    }
    return { accepted: result?.accepted === true }
  }

  /** What an agent operator calls Podpost with. The token is never part of it. */
  agentInfo(): AgentSetupInfo {
    return agentSetup({
      backend: 'lite',
      url: this.session.config?.serverUrl ?? '',
      host: hostname().split('.')[0],
      env: process.env
    })
  }

  dispose(): void {
    this.stopRooms()
    this.stopLite()
    this.localEpoch++
    this.session.dispose()
    this.mcp.dispose()
    this.messaging.dispose()
    this.host.stop()
    this.hindsight.dispose()
  }
}

// ---------------------------------------------------------------------------
// Orca entry points

let active: ContextDesk | null = null

/** `options` inject fakes in tests; Orca itself calls this with none. */
export function start(orca: OrcaWorkerApi, options: WorkerOptions = {}): ContextDesk {
  const service = new ContextDesk(orca, options)
  orca.panels.handle('conversations.hidden', async () => { await service.ready; return service.hidden.list() })
  orca.panels.handle('conversations.hide', async input => { await service.ready; return service.hidden.change('hide', input?.key) })
  orca.panels.handle('conversations.unhide', async input => { await service.ready; return service.hidden.change('unhide', input?.key) })
  orca.panels.handle('session.get', () => service.sessionState())
  orca.panels.handle('session.reloadToken', () => service.sessionState(true))
  orca.panels.handle('session.login', input => service.login(input))
  orca.panels.handle('session.register', input => service.login(input, input))
  orca.panels.handle('session.test', input => service.testBackend(input))
  orca.panels.handle('session.reconnect', () => service.reconnect())
  orca.panels.handle('session.logout', () => service.logout())
  orca.panels.handle('hindsight.get', async () => { await service.hindsight.ready; return service.hindsight.status() })
  orca.panels.handle('hindsight.test', input => service.hindsight.test(input))
  orca.panels.handle('hindsight.configure', async input => { await service.hindsight.configure(input); return service.sessionState() })
  orca.panels.handle('hindsight.disconnect', async () => { await service.hindsight.disconnect(); return service.sessionState() })
  orca.panels.handle('agent.info', () => service.agentInfo())
  orca.panels.handle('mcp.status', async input => { await service.ready; return service.mcp.status(input?.refresh === true) })
  orca.panels.handle('mcp.localPreview', async input => { await service.ready; return service.mcp.previewLocal(input.mode) })
  orca.panels.handle('mcp.syncLocal', async input => { await service.ready; return service.mcp.syncLocal(input?.consentId) })
  orca.panels.handle('mcp.setAutoInstall', async input => { await service.ready; return service.mcp.setAutoInstall(input.enabled, input.consentId) })
  orca.panels.handle('mcp.uninstallLocal', async () => { await service.ready; return service.mcp.uninstallLocal() })
  orca.panels.handle('mcp.remotePreview', async input => { await service.ready; return service.mcp.preview(input) })
  orca.panels.handle('mcp.syncRemote', async input => { await service.ready; return service.mcp.syncRemote(input) })
  orca.panels.handle('mcp.setRemoteAuto', async input => { await service.ready; return service.mcp.setRemoteAuto(input) })
  orca.panels.handle('mcp.removeRemote', async input => { await service.ready; return service.mcp.removeRemote(input.environmentId) })
  orca.panels.handle('mcp.retryRemoteClear', async input => { await service.ready; return service.mcp.retryRemoteClear(input.environmentId) })
  orca.panels.handle('mcp.toggleBot', async input => { await service.ready; return service.mcp.toggleBot(input) })
  orca.panels.handle('peers.list', () => service.messaging.peers())
  orca.panels.handle('chat.page', async input => { await service.ready; return service.messaging.page(input?.after) })
  orca.panels.handle('chat.list', async () => {
    await service.ready
    return service.messaging.list()
  })
  orca.panels.handle('chat.markRead', (input) => service.messaging.markThreadRead(input))
  orca.panels.handle('chat.recall', () => service.recall())
  orca.panels.handle('chat.retry', (input) => service.messaging.retry(input.id))
  orca.panels.handle('chat.discard', (input) => service.messaging.discard(input.id))
  orca.panels.handle('attachment.stage', input => service.messaging.stage(input))
  orca.panels.handle('attachment.read', async input => {
    await service.ready
    if (service.messaging.list().messages.some(m => m.id === input.messageId && m.attachments?.includes(input.id))) {
      return service.messaging.readAttachment(input)
    }
    return service.withRooms(({ rooms }) => rooms.readAttachment(input))
  })
  orca.panels.handle('rooms.list', i => service.withRooms(({ rooms }) => rooms.list(i)))
  orca.panels.handle('rooms.get', i => service.withRooms(({ rooms }) => rooms.get(i.roomId)))
  orca.panels.handle('rooms.create', i => service.withRooms(({ rooms }) => rooms.create(i)))
  orca.panels.handle('rooms.rename', i => service.withRooms(({ rooms }) => rooms.update('room_rename', i)))
  orca.panels.handle('rooms.convertToGroup', i => service.withRooms(({ rooms }) => rooms.update('room_convert_to_group', i)))
  orca.panels.handle('rooms.dissolve', i => service.withRooms(({ rooms }) => rooms.end('room_dissolve', i.roomId)))
  orca.panels.handle('rooms.addMembers', i => service.withRooms(({ rooms }) => rooms.update('member_add', i)))
  orca.panels.handle('rooms.removeMember', i => service.withRooms(({ rooms }) => rooms.update('member_remove', i)))
  orca.panels.handle('rooms.leave', i => service.withRooms(({ rooms }) => rooms.end('member_leave', i.roomId)))
  orca.panels.handle('rooms.addBot', i => service.withRooms(({ rooms }) => rooms.addBot(i.roomId, i.bot)))
  orca.panels.handle('rooms.removeBot', i => service.withRooms(({ rooms }) => rooms.update('bot_remove', i)))
  orca.panels.handle('rooms.setBotConfig', i => service.withRooms(({ rooms }) => rooms.update('bot_config', i)))
  orca.panels.handle('rooms.messages', i => service.withRooms(({ rooms }) => rooms.messages(i)))
  orca.panels.handle('rooms.send', i => service.withRooms(({ rooms }) => rooms.sendMessage(i.roomId, { ...i, type: 'text' })))
  orca.panels.handle('rooms.sendCard', i => service.withRooms(({ rooms }) => rooms.sendCard(i.roomId, i)))
  orca.panels.handle('rooms.markRead', i => service.withRooms(({ rooms }) => rooms.markRead(i.roomId, i.upToSeq)))
  orca.panels.handle('rooms.cardMarkHandled', i => service.withRooms(({ rooms }) => rooms.handled(i.roomId, i.cardId, i.handled)))
  orca.panels.handle('rooms.cardClose', i => service.withRooms(({ rooms }) => rooms.close(i.roomId, i.cardId)))
  orca.panels.handle('rooms.cardReopen', i => service.withRooms(({ rooms }) => rooms.card('card_reopen', i.roomId, i.cardId)))
  orca.panels.handle('rooms.cardArchive', i => service.withRooms(({ rooms }) => service.kb.archiveRoomCard(rooms, i)))
  orca.panels.handle('rooms.threadArchive', i => service.withRooms(({ rooms }) => service.kb.archiveThread(rooms, i)))
  orca.panels.handle('card.archive', async i => {
    await service.ready
    service.session.requireCredentials()
    const message = service.messaging.list().messages.find(item => item.id === i.id)
    if (!message?.card) throw codedError('not_found', '卡片不存在')
    return service.kb.archiveCard(i.bank, 'podpost:dm:card:' + i.id, message.card, { cardId: i.id })
  })
  orca.panels.handle('rooms.botTriggers', i => service.withRooms(({ rooms }) => rooms.call<BotTriggerPage>('bot_trigger_list', i)))
  orca.panels.handle('rooms.botApprove', i => service.withRooms(({ bots }) => bots.decide(i.roomId, i.triggerId, true)))
  orca.panels.handle('rooms.botReject', i => service.withRooms(({ bots }) => bots.decide(i.roomId, i.triggerId, false)))
  orca.panels.handle('rooms.botSettings', () => service.withRooms(({ rooms }) => rooms.call<BotAutoTriggerSettings>('bot_settings_get')))
  orca.panels.handle('rooms.setBotSettings', i => service.withRooms(({ rooms }) => rooms.call<BotAutoTriggerSettings>('bot_settings_set', i)))
  orca.panels.handle('rooms.presence', i => service.withRooms(({ presence }) => presence.query(i.roomId)))
  orca.panels.handle('message.send', (input) => service.messaging.sendMessage(input))
  orca.panels.handle('card.statusSettings', async () => {
    await service.ready
    return { details: await service.messaging.statuses.details(service.session.require()) }
  })
  orca.panels.handle('card.setStatusSettings', async input => {
    await service.ready
    await service.messaging.statuses.setDetails(service.session.require(), input.details)
    return { ok: true as const }
  })
  orca.panels.handle('card.markHandled', input => service.drafts.markHandled(input))
  orca.panels.handle('card.send', input => service.messaging.sendMessage(input))
  orca.panels.handle('work.list', async () => { await service.ready; return service.work.list(service.session.username) })
  orca.panels.handle('draft.save', async input => { await service.ready; return service.work.save(service.session.require(), input.id, input.version, input.card) })
  orca.panels.handle('draft.approve', input => service.drafts.approve(input))
  orca.panels.handle('draft.reject', input => service.drafts.reject(input))
        orca.panels.handle('presence.update', (input) => {
    service.presence = { visible: !!input.visible, thread: typeof input.thread === 'string' ? input.thread : '' }
    return { ok: true as const }
  })
  orca.panels.handle('orca.settings', async () => {
    await service.ready
    const base = service.host.settings
      ? await service.host.settings()
      : { identity: null, workspaces: [], cli: { bin: 'orca', source: 'missing' as const, found: false } }
    return { ...base, notifications: service.notices.enabled }
  })
  orca.panels.handle('orca.saveSettings', async (input) => {
    await service.ready
    const result = service.host.saveSettings ? await service.host.saveSettings(input) : { ok: true as const }
    if (typeof input?.notifications === 'boolean') await service.notices.setEnabled(input.notifications)
    return result
  })
  orca.panels.handle('orca.testCli', async () => service.host.testCli
    ? service.host.testCli()
    : { ok: false, command: 'orca status --json', output: '当前宿主未启用 Orca CLI' })
  orca.panels.handle('kb.banks', () => service.kb.banks())
  orca.panels.handle('kb.search', (input) => service.kb.search(input))
  orca.panels.handle('kb.page', (input) => service.kb.page(input))
  orca.panels.handle('kb.get', (input) => service.kb.get(input))
  orca.panels.handle('avatar.get', (input) => service.avatars.get(input.name))
  orca.panels.handle('terminal.send', (input) => service.sendToTerminal(input))
  orca.panels.handle('orca.tree', (input) => service.host.tree(input?.refresh === true))
  orca.panels.handle('orca.agents', input => service.host.installedAgents(input))
  orca.panels.handle('orca.handoffBot', async (input) => { await service.ready; if ('roomId' in input || 'botTriggerId' in input) throw codedError('invalid_params', '群 Bot 需要有效触发记录'); return service.host.handoffBot(input) })
  orca.panels.handle('orca.startWorker', async (input) => { await service.ready; if ('roomId' in input || 'botTriggerId' in input) throw codedError('invalid_params', '群 Bot 需要有效触发记录'); return service.host.startWorker(input) })
  orca.panels.handle('orca.handoffAgent', async (input) => { await service.ready; if ('roomId' in input || 'botTriggerId' in input) throw codedError('invalid_params', '群 Bot 需要有效触发记录'); return service.host.handoffAgent(input) })
  orca.panels.handle('orca.canHandoff', async () => { await service.ready; return service.host.canHandoff() })
  orca.panels.handle('orca.handoffs', async () => { await service.ready; return { handoffs: await service.host.handoffs() } })
  orca.events.on('agent.status.changed', async (event) => {
    await service.ready
    service.host.noteStatus?.(event.terminalId)
    return service.tasks.onStatus(event).catch(error => orca.log(`task status: ${String(error)}`))
  })
  return service
}

export default function activate(orca: OrcaWorkerApi): void {
  active = start(orca)
}

export function deactivate(): void {
  active?.dispose()
  active = null
}
