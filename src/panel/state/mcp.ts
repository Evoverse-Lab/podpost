import { t } from '../i18n'
import type { PluginRequestInput } from 'orca'
import type { McpEntryStatus, McpLocalPreview, McpRemotePreview, McpState, McpTargetStatus } from '../../protocol'
import { problem } from '../bridge'
import type { DeskState } from './core'

type Mode = McpRemotePreview['mode']
export type RemoteDraft = {
  mode: Mode
  alias: string
  preview?: McpRemotePreview
  loading: boolean
  submission?: 'running' | 'failed'
  error?: string
}

const binding = (target: McpTargetStatus) => JSON.stringify([target.sshAlias, target.remoteUser])
const unavailable = (target: McpTargetStatus) => target.account === 'pending_clear' || target.state === 'busy'
type Mutation = 'mcp.syncLocal' | 'mcp.setAutoInstall' | 'mcp.uninstallLocal' |
  'mcp.syncRemote' | 'mcp.setRemoteAuto' | 'mcp.removeRemote' | 'mcp.retryRemoteClear' | 'mcp.toggleBot'

export class McpStore {
  state?: McpState
  loading = false
  error = ''
  readonly expanded = new Set<string>()
  private revision = 0
  private readId = 0
  private accountEpoch = 0
  private readonly pending = new Map<string, symbol>()
  private readonly errors = new Map<string, string>()
  private readonly drafts = new Map<string, RemoteDraft>()

  constructor(private readonly core: DeskState) {}

  get local() { return this.state?.targets.find(target => target.isLocal) }
  get remotes() { return this.state?.targets.filter(target => !target.isLocal) ?? [] }
  targetError(id: string) { return this.errors.get(id) }
  targetBusy(target: McpTargetStatus) { return target.state === 'busy' || this.pending.has(target.environmentId) }
  draft(id: string) { return this.drafts.get(id) }

  get summary(): string {
    if (this.remotes.some(target => target.account === 'pending_clear')) return t('远端待清理')
    const local = this.local
    if (this.error || this.state?.targets.some(target => target.state === 'partial' ||
      target.state === 'needs_node' || target.entries.some(entry => entry.state === 'conflict' || entry.state === 'failed'))) return t('需要检查')
    if (!local) return t('读取安装状态')
    if (local.state === 'busy') return t('正在同步本机')
    if (local.state === 'ready' && local.installedVersion) {
      const attached = local.entries.filter(entry => entry.kind === 'agent' &&
        ['managed', 'existing', 'inherited'].includes(entry.state)).length
      return t('本机已就绪 · 已接 ') + attached + t(' 个 Agent')
    }
    return t('本机待安装')
  }

  resetView() {
    this.drafts.clear()
    this.expanded.clear()
  }

  resetAccount() {
    this.accountEpoch++
    this.readId++
    this.state = undefined
    this.loading = false
    this.error = ''
    this.errors.clear()
    this.pending.clear()
    this.resetView()
  }

  changed(state: McpState) {
    this.revision++
    for (const [id, draft] of this.drafts) {
      const before = this.remotes.find(target => target.environmentId === id)
      const after = state.targets.find(target => !target.isLocal && target.environmentId === id)
      // The submitting request can publish its newly approved binding before returning.
      if (!before || !after || after.account === 'pending_clear' ||
        (draft.submission !== 'running' && binding(before) !== binding(after))) this.drafts.delete(id)
    }
    this.state = state
    this.error = ''
    this.draw()
  }

  async load(refresh = false) {
    const readId = ++this.readId, revision = this.revision
    this.loading = true
    this.draw()
    try {
      const state = await this.core.request<McpState>('mcp.status', refresh ? { refresh: true } : {}, 30000)
      if (readId === this.readId && revision === this.revision) this.changed(state)
    } catch (error) {
      if (readId === this.readId && revision === this.revision) this.error = problem(error)
    } finally {
      if (readId === this.readId) { this.loading = false; this.draw() }
    }
  }

  private draw() { this.core.update(() => {}) }
  private remote(id: string) { return this.remotes.find(target => target.environmentId === id) }

  private async mutate<Name extends Mutation>(target: McpTargetStatus, name: Name, input: PluginRequestInput<Name>) {
    if (this.targetBusy(target) || this.core.s.settingsBusy) return
    const id = target.environmentId, pending = Symbol(), epoch = this.accountEpoch, revision = this.revision
    this.pending.set(id, pending)
    this.errors.delete(id)
    this.draw()
    try {
      const state = await this.core.request<McpState>(name, input, 120000)
      if (epoch !== this.accountEpoch) return
      if (revision === this.revision) this.changed(state)
      else await this.load()
      if (epoch === this.accountEpoch) return state
    } catch (error) {
      if (epoch === this.accountEpoch) this.errors.set(id, problem(error))
    } finally {
      if (this.pending.get(id) === pending) { this.pending.delete(id); this.draw() }
    }
  }

  setLocalAuto(enabled: boolean) {
    const local = this.local
    if (enabled) return this.authorizeLocal('auto')
    if (local) return this.mutate(local, 'mcp.setAutoInstall', { enabled: false })
  }
  syncLocal() {
    return this.authorizeLocal('once')
  }

  private async authorizeLocal(mode: Mode) {
    const local = this.local, epoch = this.accountEpoch
    if (!local || this.targetBusy(local) || this.core.s.settingsBusy) return
    try {
      const preview = await this.core.request<McpLocalPreview>('mcp.localPreview', { mode }, 30000)
      if (epoch !== this.accountEpoch) return
      const paths = [preview.runtimePath, preview.accountPath, ...preview.configPaths].map(path =>
        preview.homePrefix && path.startsWith(preview.homePrefix) ? '~' + path.slice(preview.homePrefix.length - 1) : path)
      this.core.ui.ask({
        title: t('授权本机 MCP'),
        body: t('Podpost 将在以下位置安装运行时、同步当前登录凭据并注册已检测到的 Agent。') + '\n\n' + paths.join('\n'),
        note: mode === 'auto' ? t('开启后，在以后启动时自动同步已授权的配置路径。') : t('此次授权仅用于本次同步。'),
        confirmLabel: mode === 'auto' ? t('确认开启自动同步') : t('确认本次同步'),
        run: async () => {
          if (epoch !== this.accountEpoch) return
          const consentId = preview.consentId
          if (mode === 'once') await this.mutate(local, 'mcp.syncLocal', { consentId })
          else await this.mutate(local, 'mcp.setAutoInstall', { enabled: true, consentId })
        }
      })
    } catch (error) {
      if (epoch === this.accountEpoch) { this.errors.set('local', problem(error)); this.draw() }
    }
  }
  askUninstallLocal() {
    const local = this.local
    if (!local || this.targetBusy(local)) return
    const epoch = this.accountEpoch
    this.core.ui.ask({
      title: t('卸载本机托管'),
      body: t('将关闭自动安装，清除本机由 Podpost 托管的 MCP 注册、程序和同步的账号文件。'),
      confirmLabel: t('确认卸载'), tone: 'danger',
      run: async () => {
        const current = this.local
        if (epoch === this.accountEpoch && current) await this.mutate(current, 'mcp.uninstallLocal', undefined)
      }
    })
  }

  setRemoteAuto(id: string, enabled: boolean) {
    const target = this.remote(id)
    if (!target || unavailable(target) || this.targetBusy(target) || this.core.s.settingsBusy) return
    if (enabled) return this.beginPreview(id, 'auto')
    this.drafts.delete(id)
    return this.mutate(target, 'mcp.setRemoteAuto', { environmentId: id, enabled: false })
  }

  beginPreview(id: string, mode: Mode) {
    const target = this.remote(id)
    if (!target || unavailable(target) || this.targetBusy(target) || this.core.s.settingsBusy) return
    this.drafts.set(id, { mode, alias: target.sshAlias ?? '', loading: false })
    return this.preview(id)
  }
  editAlias(id: string, alias: string) {
    const draft = this.drafts.get(id)
    if (!draft || draft.alias === alias) return
    this.drafts.set(id, { mode: draft.mode, alias, loading: false })
    this.draw()
  }
  cancelPreview(id: string) {
    this.drafts.delete(id)
    this.draw()
  }
  async preview(id: string) {
    const target = this.remote(id), draft = this.drafts.get(id)
    if (!target || unavailable(target) || !draft || draft.loading || this.targetBusy(target) || this.core.s.settingsBusy) return
    const attempt: RemoteDraft = { mode: draft.mode, alias: draft.alias, loading: true }
    this.drafts.set(id, attempt)
    this.errors.delete(id)
    this.draw()
    try {
      const preview = await this.core.request<McpRemotePreview>('mcp.remotePreview', {
        environmentId: id, mode: draft.mode, ...(draft.alias.trim() ? { sshAlias: draft.alias.trim() } : {})
      } satisfies PluginRequestInput<'mcp.remotePreview'>, 60000)
      if (this.drafts.get(id) !== attempt) return
      if (preview.environmentId !== id || preview.mode !== attempt.mode || !preview.consentId) throw Error(t('授权预览已失效，请重新预览'))
      this.drafts.set(id, { ...attempt, loading: false, alias: preview.sshAlias, preview })
    } catch (error) {
      if (this.drafts.get(id) === attempt) this.drafts.set(id, { ...attempt, loading: false, error: problem(error) })
    } finally { this.draw() }
  }
  async confirmPreview(id: string) {
    const target = this.remote(id), draft = this.drafts.get(id), preview = draft?.preview
    if (!target || unavailable(target) || !preview || draft.submission === 'running' ||
      this.targetBusy(target) || this.core.s.settingsBusy) return
    const attempt: RemoteDraft = { ...draft, submission: 'running' }
    this.drafts.set(id, attempt)
    const input = { environmentId: id, sshAlias: preview.sshAlias, consentId: preview.consentId }
    const state = draft.mode === 'auto'
      ? await this.mutate(target, 'mcp.setRemoteAuto', { ...input, enabled: true })
      : await this.mutate(target, 'mcp.syncRemote', input)
    if (this.drafts.get(id) !== attempt) return
    const current = state?.targets.find(item => !item.isLocal && item.environmentId === id)
    const error = this.targetError(id) ?? current?.error?.message ??
      (current?.state === 'partial' ? '远端 MCP 部分操作未完成，请检查远端状态后重试'
        : !current ? '无法确认远端同步结果，请刷新安装状态'
        : draft.mode === 'auto' && !current.auto ? '自动升级尚未开启，请重新授权' : undefined)
    // Keep the error in the form, but the consent ID is single-use even on failure.
    if (error) this.drafts.set(id, { mode: draft.mode, alias: draft.alias, loading: false, submission: 'failed', error })
    else this.drafts.delete(id)
    this.draw()
  }
  askRemoveRemote(id: string) {
    const target = this.remote(id)
    if (!target || this.targetBusy(target)) return
    const epoch = this.accountEpoch
    this.core.ui.ask({
      title: t('移除远端安装'),
      body: t('将撤销 ') + target.name + t(' 的授权，清除同步的账号文件和 Podpost 托管安装。'),
      note: t('服务器离线时，会在重新连接后优先清理。'),
      confirmLabel: t('确认移除'), tone: 'danger',
      run: async () => {
        const current = this.remote(id)
        if (epoch === this.accountEpoch && current && binding(current) === binding(target)) {
          this.drafts.delete(id)
          await this.mutate(current, 'mcp.removeRemote', { environmentId: id })
        }
      }
    })
  }
  retryClear(id: string) {
    const target = this.remote(id)
    if (target?.account === 'pending_clear') return this.mutate(target, 'mcp.retryRemoteClear', { environmentId: id })
  }

  toggleBot(target: McpTargetStatus, entry: McpEntryStatus, enabled: boolean) {
    const current = this.state?.targets.find(item => item.environmentId === target.environmentId)
    const bot = current?.entries.find(item => item.kind === 'bot' && item.id === entry.id)
    if (current && !unavailable(current) && bot?.canToggle && bot.state !== 'inherited' && bot.state !== 'existing') {
      return this.mutate(current, 'mcp.toggleBot', { environmentId: current.environmentId, botName: bot.id, enabled })
    }
  }
}
