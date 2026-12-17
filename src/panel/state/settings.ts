import { t } from '../i18n'
import { problem } from '../bridge'
import type { AgentSetupInfo, BackendCapabilities, OrcaSettings, SessionLoginInput, SessionRegisterInput } from '../../protocol'
import type { DeskState } from './core'
import { httpEndpoint } from '../endpoint'

type SettingsPage = 'home' | 'agent' | 'orca'
type ConnectionDraft = {
  url: string
  username: string
  secret: string
  inviteCode: string
  mode: 'login' | 'register'
}

export class SettingsStore {
  page: SettingsPage = 'home'
  private editingCredentials = false
  confirmingLogout = false
  connection: ConnectionDraft
  testingConnection = false
  connectionResult: { text: string; ok: boolean } | null = null

  get connectionBusy() { return this.core.s.settingsBusy || this.testingConnection }

  private initialConnection(): ConnectionDraft {
    const { username, serverUrl } = this.core.s
    return { url: serverUrl ?? '', username, secret: '', inviteCode: '', mode: 'login' }
  }

  resetConnection() {
    this.connection = this.initialConnection()
    this.connectionResult = null
  }

  selectLoginMode(mode: ConnectionDraft['mode']) {
    if (this.connectionBusy || mode === this.connection.mode) return
    this.connection.mode = mode
    this.connection.secret = ''
    this.connection.inviteCode = ''
    this.core.update(s => { s.settingsError = ''; s.settingsSaved = false })
  }

  get canSubmitConnection() {
    const { connection: draft } = this
    if (this.connectionBusy || !draft.username.trim()) return false
    if (!httpEndpoint(draft.url)) return false
    return Boolean(draft.secret && (draft.mode === 'login' || draft.inviteCode.trim()))
  }

  async testConnection(): Promise<void> {
    if (this.connectionBusy) return
    const draft = this.connection
    const url = httpEndpoint(draft.url)
    if (!url) {
      this.connectionResult = { ok: false, text: t('请填写有效的服务器地址。地址中不能包含凭据、查询参数或片段。') }
      this.refresh()
      return
    }
    this.testingConnection = true
    this.connectionResult = null
    this.refresh()
    try {
      const result = await this.core.request<{ ok: true; capabilities?: BackendCapabilities }>('session.test', { url }, 30_000)
      if (this.connection === draft) this.connectionResult = { ok: true, text: t('连接测试通过') +
        (result.capabilities?.rooms === false ? t(' · 该服务器未启用群聊') : '') }
    } catch (error) {
      if (this.connection === draft) this.connectionResult = { ok: false, text: problem(error) }
    } finally {
      this.testingConnection = false
      this.refresh()
    }
  }

  get credentialsOpen(): boolean {
    const { username, hasToken } = this.core.s
    return this.editingCredentials || !username || hasToken !== true
  }

  resetView(): void {
    this.core.mcp.resetView()
    this.page = 'home'
    this.editingCredentials = false
    this.confirmingLogout = false
    if (!this.connectionBusy) this.resetConnection()
  }

  open(page: SettingsPage): void {
    this.resetView()
    this.page = page
    this.refresh()
    if (page === 'agent') {
      if (!this.agent) void this.loadAgent()
      if (!this.core.mcp.loading) void this.core.mcp.load()
    }
    if (page === 'orca' && !this.orca) void this.loadOrca()
  }

  editCredentials(): void {
    if (this.connectionBusy) return
    this.editingCredentials = !this.editingCredentials
    this.resetConnection()
    this.confirmingLogout = false
    this.refresh()
  }

  confirmLogout(confirming: boolean): void {
    if (this.connectionBusy || !this.credentialsOpen) return
    this.confirmingLogout = confirming
    this.refresh()
  }

  async reconnect(): Promise<void> {
    const { username, hasToken } = this.core.s
    if (!username || !hasToken || this.connectionBusy) return
    this.core.update(s => { s.settingsBusy = true })
    try {
      await this.core.session.reconnect()
    } catch (error) {
      this.core.ui.toast(problem(error), 'error')
    } finally {
      this.core.update(s => { s.settingsBusy = false })
    }
  }

  /** Orca side: identity workspace, folder candidates and the CLI path. */
  orca: OrcaSettings | null = null
  orcaBusy = false
  orcaError = ''
  /** The path box's draft; saving it overrides the environment and the app bundle. */
  binInput = ''
  /** Result of the last `orca status --json` test. */
  testResult: { ok: boolean; command: string; output: string } | null = null
  testBusy = false
  /** 设置页的「系统通知」开关；null 表示尚未读到，按开处理。 */
  systemNotifications: boolean | null = null
  notifyBusy = false

  /** 给 agent 用: backend, server URL, agent name and host, read from the worker. */
  agent: AgentSetupInfo | null = null
  agentBusy = false
  agentError = ''
  private agentEpoch = 0

  resetAccount() {
    this.resetView()
    this.agentEpoch++
    this.agent = null
    this.agentBusy = false
    this.agentError = ''
    this.detailsEpoch++
    this.details = null
    this.detailsBusy = false
  }

  /** Reads the configuration an agent CLI would use; never carries the token. */
  async loadAgent(): Promise<void> {
    if (this.agentBusy) return
    const epoch = ++this.agentEpoch
    this.agentBusy = true
    this.refresh()
    try {
      const agent = await this.core.request<AgentSetupInfo>('agent.info')
      if (epoch !== this.agentEpoch) return
      this.agent = agent
      this.agentError = ''
    } catch (error) {
      if (epoch === this.agentEpoch) this.agentError = problem(error)
    } finally {
      if (epoch === this.agentEpoch) {
        this.agentBusy = false
        this.refresh()
      }
    }
  }

  details: boolean | null = null
  detailsBusy = false
  private detailsEpoch = 0

  async statusDetails(enabled?: boolean): Promise<void> {
    const owner = this.core.s.username
    const epoch = ++this.detailsEpoch
    if (!owner) return
    this.detailsBusy = true
    this.refresh()
    try {
      if (enabled !== undefined) await this.core.request('card.setStatusSettings', { details: enabled })
      const settings = await this.core.request<{ details: boolean }>('card.statusSettings')
      if (this.core.s.username === owner && epoch === this.detailsEpoch) this.details = settings.details
    } catch (error) {
      if (epoch === this.detailsEpoch) this.core.ui.toast(problem(error), 'error')
    } finally {
      if (epoch === this.detailsEpoch) this.detailsBusy = false
      this.refresh()
    }
  }

  constructor(private readonly core: DeskState) { this.connection = this.initialConnection() }

  /** Reads the identity workspace and where the `orca` CLI was found. */
  async loadOrca(): Promise<void> {
    if (this.orcaBusy) return
    this.orcaBusy = true
    this.refresh()
    try {
      const settings = await this.core.request<OrcaSettings>('orca.settings', undefined, 20_000)
      this.orca = settings
      this.systemNotifications = settings.notifications !== false
      this.binInput = settings.cli.bin
      this.orcaError = ''
    } catch (error) {
      this.orcaError = problem(error)
    } finally {
      this.orcaBusy = false
      this.refresh()
    }
  }

  async saveWorkspace(selector: string): Promise<void> {
    if (!selector || this.orca?.identity?.selector === selector) return
    try {
      await this.core.request('orca.saveSettings', { workspace: selector })
      this.core.ui.toast(t('身份终端工作区已切换'))
    } catch (error) {
      this.core.ui.toast(problem(error), 'error')
    }
    await this.loadOrca()
  }

  /** Turns desktop notifications on or off; the unread badge keeps working either way. */
  async setSystemNotifications(enabled: boolean): Promise<void> {
    if (this.notifyBusy) return
    this.notifyBusy = true
    this.refresh()
    try {
      await this.core.request('orca.saveSettings', { notifications: enabled })
      this.systemNotifications = enabled
      this.core.ui.toast(enabled ? t('系统通知已开启') : t('系统通知已关闭'))
    } catch (error) {
      this.core.ui.toast(problem(error), 'error')
    } finally {
      this.notifyBusy = false
      this.refresh()
    }
  }

  async saveBin(): Promise<void> {
    const bin = this.binInput.trim()
    if (!bin) {
      this.core.ui.toast(t('请填写 orca 的完整路径'), 'error')
      return
    }
    try {
      await this.core.request('orca.saveSettings', { bin })
      this.core.ui.toast(t('orca 路径已保存'))
    } catch (error) {
      this.core.ui.toast(problem(error), 'error')
    }
    await this.loadOrca()
  }

  /** Runs `orca status --json` and shows its ok or the CLI's own error text. */
  async testCli(): Promise<void> {
    if (this.testBusy) return
    this.testBusy = true
    this.testResult = null
    this.refresh()
    try {
      this.testResult = await this.core.request('orca.testCli', undefined, 30_000)
    } catch (error) {
      this.testResult = { ok: false, command: 'orca status --json', output: problem(error) }
    } finally {
      this.testBusy = false
      this.refresh()
    }
  }

  private refresh(): void {
    this.core.update(() => {})
  }

  async logout(): Promise<void> {
    if (!this.confirmingLogout || this.connectionBusy) return
    this.confirmingLogout = false
    this.core.update(s => { s.settingsBusy = true; s.settingsError = '' })
    try {
      await this.core.request('session.logout')
      this.connection.secret = ''
      this.connection.inviteCode = ''
      this.core.update(s => { s.settingsSaved = false })
      await this.core.session.load()
    } catch (error) {
      this.core.update(s => { s.settingsError = problem(error) })
    } finally {
      this.core.update(s => { s.settingsBusy = false })
    }
  }

  async saveSettings(): Promise<void> {
    if (!this.canSubmitConnection) return
    const draft = this.connection
    const username = draft.username.trim()
    const url = httpEndpoint(draft.url)
    if (!url) return
    this.core.update((s) => {
      s.settingsBusy = true
      s.settingsError = ''
      s.settingsSaved = false
    })
    try {
      const input: SessionLoginInput = { url, username, password: draft.secret }
      if (draft.mode === 'register') {
        const registration: SessionRegisterInput = { ...input, inviteCode: draft.inviteCode.trim() }
        await this.core.request('session.register', registration, 60_000)
      } else {
        await this.core.request('session.login', input, 60_000)
      }
      await this.core.session.load()
      this.resetConnection()
      if (this.core.s.tab === 'settings' && this.page === 'home') this.editingCredentials = true
      this.core.update((s) => {
        s.settingsSaved = true
      })
      this.core.ui.toast(t('凭证已保存，正在连接'))
    } catch (error) {
      this.core.update((s) => { s.settingsError = problem(error) })
    } finally {
      this.core.update((s) => { s.settingsBusy = false })
    }
  }
}
