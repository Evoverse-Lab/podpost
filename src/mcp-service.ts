import { randomUUID } from 'node:crypto'
import { join, sep } from 'node:path'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import type { McpEntryStatus, McpLocalPreview, McpState, McpTargetStatus, OrcaInstalledAgent } from './protocol'
import { agentPayload, installer, type McpCredential, type McpNode, type McpPayload } from './mcp-installer'
import { agentRegistry, McpBots } from './mcp-agents'
import { McpRemote, type McpEnvironment, type McpRemoteBinding } from './mcp-remote'
import { codedError } from './util'

type AccountFile = { write(owner: string, url: string, token: string, backend?: McpCredential['backend']): void; clear(): void; read(): McpCredential | null }
type SyncInput = { environmentId: string; sshAlias?: string; consentId?: string }
type RemoteRecord = {
  binding: McpRemoteBinding
  owner: string
  auto: boolean
  clear: boolean
  remove: boolean
  account: McpTargetStatus['account']
  installedVersion?: string
  bots: Record<string, string>
}

type Settings = { localAuto: boolean; localPaths?: string[]; localBots: Record<string, string>; remotes: Record<string, RemoteRecord> }
type Deps = {
  storage: OrcaWorkerApi['storage']
  account: AccountFile
  home: string
  podpost: string
  remote: McpRemote
  bots: McpBots
  changed: (state: McpState) => void
  payload?: () => McpPayload
  probeNode?: () => McpNode | undefined
  retryMs?: number
}

const STORAGE = 'bundled-mcp'
const remoteUnavailable = { code: 'offline', message: '远端暂时不可用，待恢复后重试' }

export class McpService {
  private settings: Settings = { localAuto: false, localBots: {}, remotes: {} }
  private localPreview?: McpLocalPreview & { expires: number; epoch: number }
  private readonly views = new Map<string, McpTargetStatus>()
  private known: McpEnvironment[] = []
  private discovery?: Promise<void>
  private discovered = false
  private discoveryFailed = false
  private loading?: Promise<void>
  private initialLocalProbe?: Promise<void>
  private write = Promise.resolve()
  private active = false
  private queue = Promise.resolve()
  private credential?: McpCredential
  private savingAuthorization?: { record: RemoteRecord; wasAuto: boolean }
  private owner = ''
  private sessionEpoch = 0
  private payload?: McpPayload
  private version = ''
  private timer?: ReturnType<typeof setTimeout>
  private disposed = false
  private readonly installation: ReturnType<typeof installer.target>

  constructor(private readonly deps: Deps) {
    this.installation = installer.target(deps.podpost)
  }

  init() {
    this.loading ??= this.load().catch(error => {
      this.loading = undefined
      throw error
    })
    return this.loading
  }

  private async load() {
    const saved = await this.deps.storage.get(STORAGE) as Partial<Settings> | null
    if (saved) {
      this.settings = {
        // Older releases persisted default-on settings without recording consent.
        localAuto: saved.localAuto === true && Array.isArray(saved.localPaths) && saved.localPaths.every(p => typeof p === 'string'),
        localPaths: saved.localPaths,
        localBots: saved.localBots ?? {}, remotes: saved.remotes ?? {}
      }
    }
    try {
      this.payload = (this.deps.payload ?? agentPayload)()
      this.version = this.payload.version
    } catch { /* The local status reports the packaging failure. */ }
  }

  private save(local?: Pick<Settings, 'localAuto' | 'localPaths'>) {
    const remoteSnapshot = { localBots: this.settings.localBots, remotes: this.settings.remotes }
    const records = JSON.parse(JSON.stringify(remoteSnapshot))
    const result = this.write.then(async () => {
      const consent = local ?? { localAuto: this.settings.localAuto, localPaths: this.settings.localPaths }
      const value = { ...records, localAuto: consent.localAuto, ...(consent.localPaths && { localPaths: consent.localPaths }) }
      await this.deps.storage.set(STORAGE, value as JsonValue)
      if (local) Object.assign(this.settings, local)
    })
    this.write = result.catch(() => {})
    return result
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      await this.init()
      if (this.disposed) throw codedError('unavailable', 'MCP 服务已停止')
      this.active = true
      try { return await operation() } finally { this.active = false }
    })
    this.queue = result.then(() => {}, () => {})
    return result
  }

  private local(): McpTargetStatus {
    return { environmentId: 'local', name: '本机', isLocal: true, auto: this.settings.localAuto,
      bundledVersion: this.version, account: 'unknown', entries: [], state: 'ready', ...this.views.get('local') }
  }

  private remote(id: string, name?: string): McpTargetStatus {
    const record = this.settings.remotes[id]
    const saving = this.savingAuthorization
    const auto = record?.auto === true && (saving?.record !== record || saving.wasAuto)
    const { pendingClearMode, ...view } = this.views.get(id) ?? {}
    const observed = this.known.find(target => target.id === id)
    const sshAlias = record?.binding.sshAlias ?? observed?.sshAlias
    return {
      environmentId: id, name: name ?? record?.binding.name ?? id, isLocal: false, bundledVersion: this.version,
      entries: [], state: record ? 'ready' : 'needs_consent', ...view,
      auto, account: record?.clear || record?.remove ? 'pending_clear' : record?.account ?? 'unknown',
      ...(record?.clear || record?.remove ? { pendingClearMode: record.remove ? 'remove' as const : 'account' as const } : {}),
      ...(sshAlias && { sshAlias }),
      ...(typeof observed?.connected === 'boolean' && { connected: observed.connected }),
      ...(record && {
        remoteUser: record.binding.probe.user, node: record.binding.probe.node,
        ...(record.installedVersion && { installedVersion: record.installedVersion })
      })
    }
  }

  private snapshot(): McpState {
    const ids = new Map(this.known.map(({ id, name }) => [id, name]))
    for (const id of Object.keys(this.settings.remotes)) if (!ids.has(id)) ids.set(id, this.settings.remotes[id].binding.name)
    const local = this.local()
    const discoveryError = this.discoveryFailed && !local.error
      ? { error: { code: 'remote_discovery_failed', message: '无法读取 Orca 的配对主机，请刷新重试' } } : {}
    return { localAuto: this.settings.localAuto, bundledVersion: this.version, launcherPath: this.installation.launcher,
      targets: [{ ...local, auto: this.settings.localAuto, ...discoveryError }, ...[...ids].map(([id, name]) => this.remote(id, name))] }
  }

  private discover() {
    this.discovery ??= this.deps.remote.environments().then(known => {
      this.known = known
      this.discovered = true
      this.discoveryFailed = false
    }).catch(() => { this.discoveryFailed = true }).finally(() => { this.discovery = undefined })
    return this.discovery
  }

  private remoteId(selector: string) {
    if (Object.hasOwn(this.settings.remotes, selector)) return selector
    const matches = Object.values(this.settings.remotes).filter(record => record.binding.name === selector)
    return matches.length === 1 ? matches[0].binding.environmentId : selector
  }

  private emit() {
    const state = this.snapshot()
    if (!this.disposed) this.deps.changed(state)
    return state
  }

  private view(id: string, changes: Partial<McpTargetStatus>) {
    const target = id === 'local' ? this.local() : this.remote(id)
    this.views.set(id, { ...target, ...changes })
    this.emit()
  }

  private reset(id: string, changes: Partial<McpTargetStatus>) {
    const previous = this.views.get(id)
    this.views.delete(id)
    this.view(id, { ...(previous && { entries: previous.entries }), ...changes })
  }

  private failure(id: string, error: unknown) {
    const code = (error as {code?: string} | null)?.code
    if (code === 'offline') this.view(id, { state: 'offline', error: remoteUnavailable })
    else if (code === 'needs_link') this.view(id, { state: 'needs_link', error: { code, message: '请检查并重新绑定 SSH 目标' } })
    else if (code === 'needs_consent') this.view(id, { state: 'needs_consent' })
    else if (code === 'needs_node') this.view(id, { state: 'needs_node', error: { code, message: '需要 Node 20 或更新版本' } })
    else this.view(id, { state: 'partial', error: { code: 'mcp_operation_failed', message: 'MCP 操作未完成，请核对安装目录、访问权限和注册状态后重试' } })
  }

  private finish(id: string, entries: McpEntryStatus[], changes: Partial<McpTargetStatus> = {}) {
    const partial = entries.some(entry => entry.state === 'failed' || entry.state === 'conflict')
    this.reset(id, { entries, state: partial ? 'partial' : 'ready', ...changes })
  }

  private payloadForInstall() {
    if (!this.payload) throw new Error('missing_payload')
    return this.payload
  }

  private async botStatuses(environment: string, owned: Record<string, string>, installed: boolean) {
    const entries: McpEntryStatus[] = []
    const names = await this.deps.bots.list(environment)
    for (const name of names) {
      try {
        const status = await this.deps.bots.status(environment, name, owned[name])
        entries.push({ ...status, canToggle: !!status.canToggle && (installed || status.managedByPodpost === true) })
      } catch {
        entries.push({ id: name, label: name, kind: 'bot', state: 'failed', code: 'bot_tools_unavailable' })
      }
    }
    return entries
  }

  async status(refresh = false) {
    await this.init()
    if (refresh || !this.discovered) await this.discover()
    if (!refresh) {
      if (!this.active && !this.settings.localAuto && !this.initialLocalProbe) {
        return this.run(async () => { await this.probeInitialLocal(); return this.snapshot() })
      }
      await this.initialLocalProbe
      return this.snapshot()
    }
    return this.run(async () => {
      await this.localSync(false)
      for (const record of Object.values(this.settings.remotes)) {
        const id = record.binding.environmentId
        if (record.clear || record.remove) continue
        try {
          const installed = await this.deps.remote.execute(record.binding, { action: 'status' })
          this.setRemoteVersion(record, installed.version)
          record.account = installed.account ?? 'unknown'
          await this.save()
          const agents = await this.deps.remote.agents(record.binding.name)
          const { entries = [] } = await this.deps.remote.execute(record.binding, { action: 'agents', agents, write: false })
          this.finish(id, [...entries, ...await this.botStatuses(id, record.bots, !!installed.version)])
        } catch (error) { this.failure(id, error) }
      }
      return this.emit()
    })
  }

  writeAccount(owner: string, url: string, token: string) {
    if (this.settings.localAuto) this.deps.account.write(owner, url, token, 'lite')
  }

  /** Update the upload gate and journal revocation without waiting for a network operation. */
  async setSession(owner: string, credential?: McpCredential) {
    const changed = this.owner !== owner || this.credential?.token !== credential?.token ||
      this.credential?.url !== credential?.url || this.credential?.backend !== credential?.backend
    this.owner = owner
    this.credential = credential
    if (changed) {
      this.sessionEpoch++
      this.localPreview = undefined
      this.deps.remote.discardPreviews()
    }
    await this.init()
    let dirty = false
    for (const record of Object.values(this.settings.remotes)) {
      if (record.owner === this.owner && this.owner !== '') continue
      if (record.auto) { record.auto = false; dirty = true }
      if (!record.clear && record.account !== 'absent') { record.clear = true; dirty = true }
    }
    if (dirty || Object.values(this.settings.remotes).some(record => record.clear)) await this.save()
    try { this.view('local', { account: this.deps.account.read() ? 'synced' : 'absent' }) }
    catch { this.view('local', { account: 'unknown' }) }
    this.schedule()
  }

  suspendSession() {
    this.sessionEpoch++
    this.credential = undefined
    this.localPreview = undefined
    this.deps.remote.discardPreviews()
  }

  /** On startup and when login changes, run both sides using the current verified session. */
  reconcile() {
    return this.run(async () => {
      await this.discover()
      if (this.settings.localAuto) await this.localSync(true)
      else await this.probeInitialLocal()
      await this.reconcileRemotes(true)
      return this.emit()
    })
  }

  private probeInitialLocal() {
    this.initialLocalProbe ??= this.localSync(false)
    return this.initialLocalProbe
  }

  clearPending() {
    return this.run(() => this.reconcileRemotes(false))
  }

  private async localSync(write: boolean, paths = this.settings.localPaths ?? []) {
    const id = 'local'
    try {
      if (write) this.view(id, { state: 'busy' })
      let installedVersion = this.installation.installed()
      const previousVersion = installedVersion
      const node = (this.deps.probeNode ?? (() => installer.probeNode(this.deps.home)))()
      const account = this.deps.account.read() ? 'synced' : 'absent'
      if (!node) { this.reset(id, { state: 'needs_node', account, ...(installedVersion && { installedVersion }) }); return }
      if (write) installedVersion = this.installation.install(this.payloadForInstall())
      if (installedVersion) this.view(id, { installedVersion, node, account })
      const agents = await this.deps.remote.agents(id)
      const registry = agentRegistry.registry(this.deps.home, this.deps.podpost, node.path)
      const candidates = registry.preview(agents)
      const approved = new Set(candidates.filter(e => e.configPath && paths.includes(e.configPath)).map(e => e.id))
      const checked = write || this.settings.localAuto
        ? registry.reconcile(agents.filter(agent => approved.has(agent.id)), write) : []
      const entries = candidates.map(entry => checked.find(item => item.id === entry.id) ?? entry)
      const bots = await this.botStatuses(id, this.settings.localBots, !!installedVersion)
      const upgrade = previousVersion && previousVersion !== installedVersion
      this.finish(id, [...entries, ...bots], {
        node, account, ...(installedVersion && { installedVersion }),
        ...(upgrade && { restartHint: '重连或重启 Agent 后使用新版本 MCP' })
      })
    } catch (error) { this.failure(id, error) }
  }

  previewLocal(mode: McpLocalPreview['mode']) {
    return this.run(async () => {
      if (mode !== 'once' && mode !== 'auto') throw codedError('invalid_params', '本机同步模式无效')
      const epoch = this.sessionEpoch
      const agents = await this.deps.remote.agents('local')
      const registry = agentRegistry.registry(this.deps.home, this.deps.podpost)
      const configPaths = [...new Set(registry.preview(agents).flatMap(entry => entry.configPath ? [entry.configPath] : []))]
      const preview: McpLocalPreview = { homePrefix: this.deps.home + sep, consentId: randomUUID(), mode, configPaths,
        runtimePath: this.installation.root, accountPath: join(this.deps.podpost, 'plugin-account', 'account.json') }
      this.localPreview = { ...preview, epoch, expires: Date.now() + 300_000 }
      return preview
    })
  }

  private consumeLocal(consentId: string | undefined, mode: McpLocalPreview['mode']) {
    const preview = this.localPreview
    if (!preview || preview.consentId !== consentId || preview.mode !== mode ||
        preview.expires <= Date.now() || preview.epoch !== this.sessionEpoch) {
      throw codedError('needs_consent', '请重新预览并确认本机 MCP 设置')
    }
    this.localPreview = undefined
    return preview.configPaths
  }

  private async installLocal(paths: string[]) {
    const credential = this.credential
    if (credential) this.deps.account.write(credential.owner, credential.url, credential.token, 'lite')
    await this.localSync(true, paths)
    return this.emit()
  }

  syncLocal(consentId?: string) {
    return this.run(() => this.installLocal(this.consumeLocal(consentId, 'once')))
  }

  setAutoInstall(enabled: boolean, consentId?: string) {
    return this.run(async () => {
      if (typeof enabled !== 'boolean') throw codedError('invalid_params', '本机同步模式无效')
      const paths = enabled ? this.consumeLocal(consentId, 'auto') : undefined
      await this.save({ localAuto: enabled, localPaths: paths })
      return paths ? this.installLocal(paths) : this.emit()
    })
  }

  uninstallLocal() {
    return this.run(async () => {
      this.localPreview = undefined
      await this.save({ localAuto: false, localPaths: undefined })
      try {
        this.deps.account.clear()
        for (const [name, owned] of Object.entries(this.settings.localBots)) {
          await this.deps.bots.toggle('local', name, false, owned)
          delete this.settings.localBots[name]
          await this.save()
        }
        agentRegistry.registry(this.deps.home, this.deps.podpost).uninstall()
        this.installation.uninstall()
        this.reset('local', { entries: [], account: 'absent', state: 'ready' })
      } catch (error) { this.failure('local', error) }
      return this.emit()
    })
  }

  async preview(input: {environmentId: string; sshAlias?: string; mode: 'once' | 'auto'}) {
    await this.init()
    const epoch = this.sessionEpoch
    const preview = await this.deps.remote.preview(input.environmentId, input.sshAlias, input.mode, this.owner, !!this.credential)
    if (this.sessionEpoch !== epoch) {
      this.deps.remote.discardPreviews()
      throw codedError('invalid_params', '账号已切换，请重新预览')
    }
    return preview
  }

  syncRemote(input: SyncInput & { consentId: string }) { return this.authorized(input, 'once') }

  setRemoteAuto(input: SyncInput & {enabled: boolean}) {
    return input.enabled ? this.authorized(input, 'auto') : this.stopRemote(input.environmentId, false)
  }

  removeRemote(environmentId: string) { return this.stopRemote(environmentId, true) }

  retryRemoteClear(environmentId: string) {
    return this.run(async () => {
      const id = this.remoteId(environmentId)
      const record = Object.hasOwn(this.settings.remotes, id) ? this.settings.remotes[id] : undefined
      if (record?.clear || record?.remove) await this.clean(record)
      this.schedule()
      return this.emit()
    })
  }

  private authorized(input: SyncInput, mode: 'once' | 'auto') {
    const epoch = this.sessionEpoch
    return this.run(async () => {
      if (this.sessionEpoch !== epoch) throw codedError('invalid_params', '账号已切换，请重新预览')
      const { binding, agents } = await this.deps.remote.consume(input, mode, this.owner)
      if (this.sessionEpoch !== epoch) throw codedError('invalid_params', '账号已切换，请重新预览')
      const id = binding.environmentId
      let record = this.settings.remotes[id]
      if (record && (record.clear || record.remove || record.owner !== this.owner || record.binding.probe.identity !== binding.probe.identity)) {
        if (record.account !== 'absent') record.clear = true
        if (record.binding.probe.identity !== binding.probe.identity) record.remove = true
        record.auto = false
        await this.save()
        await this.clean(record)
        if (record.clear || record.remove) return this.emit()
        record = this.settings.remotes[id]
      }
      if (this.sessionEpoch !== epoch) throw codedError('invalid_params', '账号已切换，请重新预览')
      const previous = record
      const wasAuto = previous?.auto === true && previous.binding.anchor === binding.anchor &&
        previous.binding.config === binding.config && previous.binding.probe.identity === binding.probe.identity
      const auto = mode === 'auto' || wasAuto
      record = { binding, owner: this.owner, auto, clear: false, remove: false,
        account: record?.account ?? 'absent', bots: record?.bots ?? {},
        ...(record?.installedVersion && { installedVersion: record.installedVersion }) }
      this.settings.remotes[id] = record
      this.savingAuthorization = { record, wasAuto }
      try {
        await this.save()
      } catch {
        // A concurrent sign-out or revocation must keep its cleanup journal.
        if (this.sessionEpoch === epoch && !record.clear && !record.remove) {
          if (previous) this.settings.remotes[id] = previous
          else delete this.settings.remotes[id]
        } else record.auto = false
        throw codedError('unavailable', '无法保存远端同步授权，请重新预览')
      } finally {
        this.savingAuthorization = undefined
      }
      await this.remoteSync(record, epoch, agents)
      this.schedule()
      return this.emit()
    })
  }

  private async stopRemote(selector: string, remove: boolean) {
    if (!selector || selector === 'local') throw codedError('invalid_params', '请选择远端环境')
    await this.init()
    const id = this.remoteId(selector)
    this.deps.remote.discardPreviews()
    const record = Object.hasOwn(this.settings.remotes, id) ? this.settings.remotes[id] : undefined
    if (!record) return this.snapshot()
    record.auto = false
    record.clear = true
    record.remove ||= remove
    await this.save()
    this.schedule()
    return this.run(async () => {
      await this.clean(record)
      return this.emit()
    })
  }

  private setRemoteVersion(record: RemoteRecord, version?: string) {
    if (version) record.installedVersion = version
    else delete record.installedVersion
  }

  private async remoteSync(record: RemoteRecord, epoch: number, selected?: OrcaInstalledAgent[]) {
    const id = record.binding.environmentId
    const current = () => epoch === this.sessionEpoch && !record.clear && !record.remove && record.owner === this.owner && !this.disposed
    if (!current()) return
    this.view(id, { state: 'busy' })
    try {
      const previous = record.installedVersion
      const payload = this.payloadForInstall()
      const release = await this.deps.remote.execute(record.binding, { action: 'install', payload })
      this.setRemoteVersion(record, release.version)
      await this.save()
      if (!current()) return
      const credential = this.credential
      if (credential) {
        // An interrupted write must be treated as possibly delivered on restart.
        record.account = 'unknown'
        await this.save()
        if (!current()) return
        await this.deps.remote.execute(record.binding, { action: 'account', credential }, false, current)
        if (!current()) return
        record.account = 'synced'
        await this.save()
      }
      if (!current()) return
      const agents = selected ?? await this.deps.remote.agents(record.binding.name)
      if (!current()) return
      const { entries = [] } = await this.deps.remote.execute(record.binding, { action: 'agents', agents, write: true })
      const bots = await this.botStatuses(id, record.bots, true)
      if (!current()) return
      this.finish(id, [...entries, ...bots], previous && previous !== release.version ? { restartHint: '重连或重启 Agent 后使用新版本 MCP' } : {})
    } catch (error) { if (current()) this.failure(id, error) }
  }

  private async clean(record: RemoteRecord) {
    const id = record.binding.environmentId
    try {
      if (record.clear) {
        await this.deps.remote.execute(record.binding, { action: 'clear' }, true)
        record.clear = false
        record.account = 'absent'
        await this.save()
      }
      if (record.remove) {
        for (const [name, owned] of Object.entries(record.bots)) {
          await this.deps.remote.validate(record.binding)
          await this.deps.bots.toggle(id, name, false, owned)
          delete record.bots[name]
          await this.save()
        }
        await this.deps.remote.execute(record.binding, { action: 'uninstall' }, true)
        delete this.settings.remotes[id]
        record.remove = false
        await this.save()
        this.views.delete(id)
      } else this.reset(id, { state: 'needs_consent' })
    } catch (error) { this.failure(id, error) }
  }

  private async reconcileRemotes(auto: boolean) {
    const records = Object.values(this.settings.remotes)
    for (const record of records) if (record.clear || record.remove) await this.clean(record)
    if (auto) for (const record of records) if (record.auto && !record.clear && !record.remove) await this.remoteSync(record, this.sessionEpoch)
    this.schedule()
  }

  private schedule() {
    if (this.disposed || this.timer) return
    if (!Object.values(this.settings.remotes).some(record => record.clear || record.remove ||
        (record.auto && this.views.get(record.binding.environmentId)?.state === 'offline'))) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.run(() => this.reconcileRemotes(true)).catch(() => this.schedule())
    }, this.deps.retryMs ?? 30_000)
    this.timer.unref?.()
  }

  toggleBot(input: { environmentId: string; botName: string; enabled: boolean }) {
    return this.run(async () => {
      const id = this.remoteId(input.environmentId)
      const name = input.botName
      if (!name || /[\0\r\n]/.test(name)) throw codedError('invalid_params', '请选择有效的 Bot')
      const local = id === 'local'
      const record = Object.hasOwn(this.settings.remotes, id) ? this.settings.remotes[id] : undefined
      if (!local && (!record || record.clear || record.remove)) throw codedError('invalid_params', '请先授权并同步远端环境')
      const owned = record?.bots ?? this.settings.localBots
      try {
        if (!(await this.deps.bots.list(id)).includes(name)) throw codedError('invalid_params', '找不到该 Bot')
        const node = record?.binding.probe.node ?? (this.deps.probeNode ?? (() => installer.probeNode(this.deps.home)))()
        const installation = record
          ? await this.deps.remote.execute(record.binding, { action: 'status' })
          : { version: this.installation.installed(), launcher: this.installation.launcher }
        const command = node && installation.version ? { node: node.path, launcher: installation.launcher } : undefined
        const hash = await this.deps.bots.toggle(id, name, input.enabled, owned[name], command)
        if (hash) Object.defineProperty(owned, name, { value: hash, writable: true, enumerable: true, configurable: true })
        else delete owned[name]
        await this.save()
        const view = local ? this.local() : this.remote(id)
        this.finish(id, [...view.entries.filter(entry => entry.kind === 'agent'), ...await this.botStatuses(id, owned, !!command)],
          local && command && node ? { node, installedVersion: installation.version! } : {})
      } catch (error) { this.failure(id, error) }
      return this.emit()
    })
  }

  dispose() {
    this.disposed = true
    this.credential = undefined
    this.localPreview = undefined
    this.deps.remote.discardPreviews()
    clearTimeout(this.timer)
  }
}
